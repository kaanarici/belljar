// SPDX-License-Identifier: Apache-2.0
// Real-Chrome E2E for Phase 2C: sticky encrypted-profile fingerprints, custom engine slot routing,
// and pluggable ChallengeSolver + typed lifecycle events + human-handoff fallback (local & remote).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { ChromeBinaryProbeError, inspectChromeBinary } from "@belljar/engine";
import { createFleetRouterServer } from "@belljar/fleet";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { type BrowserSession, type ChallengeEvent, type ChallengeSolver, createBrowser } from "@belljar/sdk";

const KEY_A = "belljar_sk_p2c_e2e_tenant_a_0123456789";
const CAP_KEY = "belljar_cap_p2c_e2e_0123456789012345";
const SVC_TOKEN = "belljar_svc_p2c_e2e_01234567890123456";
const KEYRING = { activeKid: "p2c-k1", keys: { "p2c-k1": "phase-2c-e2e-route-signing-secret-material" } };

interface BrowserFingerprintReadout {
  language: string;
  timeZone: string;
  hardwareConcurrency: number;
  screenWidth: number;
  innerWidth: number;
  cookie: string;
}

const FINGERPRINT_EXPR = `() => ({
  language: navigator.language,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  hardwareConcurrency: navigator.hardwareConcurrency,
  screenWidth: screen.width,
  innerWidth: window.innerWidth,
  cookie: document.cookie,
})`;

async function evalPage<T>(session: BrowserSession, fn: string): Promise<T> {
  const receipt = await session.act({ op: "eval", fn });
  expect(receipt.ok).toBe(true);
  return receipt.value as T;
}

async function deleteLeaseChecked(origin: string, handle: string, generation: number): Promise<void> {
  const res = await fetch(`${origin}${HTTP_V1_ROUTES.lease(handle)}?sync=1`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${KEY_A}`,
      "if-match": formatGenerationEtag(generation),
    },
  });
  expect([200, 204, 404, 410]).toContain(res.status);
}

describe("Phase 2C real-Chrome E2E: sticky fingerprints, custom engine slot, and ChallengeSolver", () => {
  let site: http.Server;
  let siteOrigin: string;
  let daemonCustom: ReturnType<typeof startDaemon>;
  let daemonStock: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let profileStore: EncryptedProfileStore;
  const chromeInfo = inspectChromeBinary();

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/app") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          ...(url.searchParams.get("set") === "1"
            ? { "set-cookie": "sticky_tok=p2c_ok; Path=/; SameSite=Lax" }
            : {}),
        });
        res.end("<!doctype html><html><body><main><h1>Sticky App</h1></main></body></html>");
        return;
      }
      if (url.pathname === "/synthetic-challenge") {
        // Local synthetic DOM fixture using challenge markers (never an external/real CAPTCHA).
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body>
          <div id="gate" class="cf-turnstile" data-sitekey="local-synthetic-key">
            <button id="clear-btn" style="position:fixed;inset:0;width:100vw;height:100vh" onclick="window.__clearSyntheticChallenge()">Verify</button>
          </div>
          <script>
            window.__clearSyntheticChallenge = function () {
              document.title = "App Ready";
              document.body.innerHTML = '<main><h1 id="ready">Unlocked Content</h1></main>';
              return true;
            };
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    siteOrigin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;

    profileStore = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });

    daemonCustom = startDaemon({
      nodeId: "node-p2c-custom",
      bootId: "boot-p2c-custom",
      hostname: "127.0.0.1",
      port: 0,
      apiKeys: [{ keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true }],
      routerServiceTokens: [
        { tokenId: "router", token: SVC_TOKEN, capabilityCeiling: "full", allowAnyLoopback: true },
      ],
      capacityReaderKeys: [CAP_KEY],
      profileStore,
      engineSlot: {
        executablePath: chromeInfo.executablePath,
        expectedDigest: chromeInfo.digest,
        label: "custom-gold",
        capabilities: { nativeCrossOsPersona: true },
      },
      localProviderOptions: { maxConcurrent: 4, warmPoolSize: 0 },
    });

    daemonStock = startDaemon({
      nodeId: "node-p2c-stock",
      bootId: "boot-p2c-stock",
      hostname: "127.0.0.1",
      port: 0,
      apiKeys: [{ keyId: "a", key: KEY_A, principalId: "tenant-a", allowAnyLoopback: true }],
      routerServiceTokens: [
        { tokenId: "router", token: SVC_TOKEN, capabilityCeiling: "full", allowAnyLoopback: true },
      ],
      capacityReaderKeys: [CAP_KEY],
      profileStore,
      localProviderOptions: { maxConcurrent: 4, warmPoolSize: 0 },
    });

    router = createFleetRouterServer({
      nodes: [
        { nodeId: "node-p2c-custom", origin: daemonCustom.origin, capacityKey: CAP_KEY },
        { nodeId: "node-p2c-stock", origin: daemonStock.origin, capacityKey: CAP_KEY },
      ],
      keyring: KEYRING,
      intentsDbPath: ":memory:",
      authTokens: [{ key: KEY_A, tenantId: "tenant-a", keyId: "a" }],
      nodeServiceToken: SVC_TOKEN,
      pollIntervalMs: 50,
    });
    await router.router.pool.pollAllNow();
  });

  afterAll(async () => {
    await router?.close();
    await daemonCustom?.close();
    await daemonStock?.close();
    await new Promise<void>((r) => site?.close(() => r()));
  });

  test("1. Sticky profile fingerprints persist across real Chrome sessions (Local SDK AND Remote Daemon)", async () => {
    const localStore = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    const browser = createBrowser({ maxConcurrent: 2, warmPoolSize: 0 });
    try {
      const s1 = await browser.open({
        principalId: "local-p1",
        allow: [siteOrigin],
        egressPolicy: { allowLoopbackOrigins: [siteOrigin] },
        stealth: { persona: { preset: "auto", geo: "DE", seed: "p2c-sticky-local" } },
      });
      await s1.goto(`${siteOrigin}/app?set=1`);
      const fp1 = await evalPage<BrowserFingerprintReadout>(s1, FINGERPRINT_EXPR);
      expect(fp1.language).toBe("de-DE");
      expect(fp1.timeZone).toBe("Europe/Berlin");
      expect(fp1.cookie).toContain("sticky_tok=p2c_ok");
      await s1.saveProfile(localStore, { profileId: "acct-1", allowedOrigins: [siteOrigin] });
      await s1.close();

      // Reopen with ONLY profile + enablePdfViewer: false (no stealth/persona/viewport/locale/tz args!)
      const s2 = await browser.open({
        principalId: "local-p1",
        allow: [siteOrigin],
        egressPolicy: { allowLoopbackOrigins: [siteOrigin] },
        profile: { store: localStore, profileId: "acct-1", required: true },
        enablePdfViewer: false,
      });
      await s2.goto(`${siteOrigin}/app`);
      const fp2 = await evalPage<BrowserFingerprintReadout>(s2, FINGERPRINT_EXPR);
      expect(fp2).toEqual(fp1);
      await s2.close();
    } finally {
      await browser.close();
    }

    // Remote Daemon Session 1 -> POST /profile/save -> Remote Daemon Session 2 (profileId only!)
    const create1 = await fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.leases}?waitMs=2000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY_A}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({
        ttlMs: 60_000,
        egress: { allowLoopbackOrigins: [siteOrigin] },
        stealth: { persona: { preset: "auto", geo: "JP", seed: "p2c-sticky-remote" } },
      }),
    });
    expect(create1.status).toBe(201);
    const reply1 = (await create1.json()) as CreateReply;
    const remoteBrowser = createBrowser({ endpoint: daemonCustom.origin, apiKey: KEY_A });
    let remoteFp1: BrowserFingerprintReadout;
    try {
      const rs1 = await remoteBrowser.attachSession(reply1.handle);
      await rs1.goto(`${siteOrigin}/app?set=1`);
      remoteFp1 = await evalPage<BrowserFingerprintReadout>(rs1, FINGERPRINT_EXPR);
      expect(remoteFp1.language).toBe("ja-JP");
      expect(remoteFp1.timeZone).toBe("Asia/Tokyo");
      expect(remoteFp1.cookie).toContain("sticky_tok=p2c_ok");

      const statusRes = await fetch(
        `${daemonCustom.origin}${HTTP_V1_ROUTES.lease(reply1.handle)}?waitMs=2000&include=owner`,
        { headers: { authorization: `Bearer ${KEY_A}` } },
      );
      expect(statusRes.status).toBe(200);
      const status1 = (await statusRes.json()) as LeaseStatus;
      expect(status1.owner?.token).toBeTruthy();
      const attachRes = await fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.lease(reply1.handle)}/control`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${status1.owner?.token ?? ""}`,
          "if-match": formatGenerationEtag(status1.generation),
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "attach", capability: "full" }),
      });
      expect(attachRes.status).toBe(200);
      const grant1 = ((await attachRes.json()) as ControlAttachReply).grant.token;
      const saveRes = await fetch(
        `${daemonCustom.origin}${HTTP_V1_ROUTES.lease(reply1.handle)}/profile/save`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${grant1}`, "content-type": "application/json" },
          body: JSON.stringify({ profileId: "remote-acct-1", allowedOrigins: [siteOrigin] }),
        },
      );
      expect(saveRes.status).toBe(200);
      await rs1.close();
    } finally {
      await deleteLeaseChecked(daemonCustom.origin, reply1.handle, (reply1.status as LeaseStatus).generation);
    }

    // Reopen remote lease with ONLY profileId (zero persona/stealth/renderProfile args!)
    const create2 = await fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.leases}?waitMs=2000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY_A}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({
        ttlMs: 60_000,
        egress: { allowLoopbackOrigins: [siteOrigin] },
        profileId: "remote-acct-1",
      }),
    });
    expect(create2.status).toBe(201);
    const reply2 = (await create2.json()) as CreateReply;
    try {
      const rs2 = await remoteBrowser.attachSession(reply2.handle);
      await rs2.goto(`${siteOrigin}/app`);
      const remoteFp2 = await evalPage<BrowserFingerprintReadout>(rs2, FINGERPRINT_EXPR);
      expect(remoteFp2).toEqual(remoteFp1);
      await rs2.close();
    } finally {
      await remoteBrowser.close();
      await deleteLeaseChecked(daemonCustom.origin, reply2.handle, (reply2.status as LeaseStatus).generation);
    }
  }, 60_000);

  test("2. Custom Chromium engine slot: digest pin fail-closed, /v1/capacity, nativeCrossOsPersona & FleetRouter routing", async () => {
    expect(() =>
      createBrowser({
        engine: {
          executablePath: chromeInfo.executablePath,
          expectedDigest: `sha256:${"0".repeat(64)}`,
          label: "bad-pin",
        },
      }),
    ).toThrow(ChromeBinaryProbeError);

    const localCustom = createBrowser({
      maxConcurrent: 1,
      warmPoolSize: 0,
      engine: {
        executablePath: chromeInfo.executablePath,
        expectedDigest: chromeInfo.digest,
        label: "local-gold",
        capabilities: { nativeCrossOsPersona: true },
      },
    });
    try {
      expect(localCustom.engineSlotInfo).toMatchObject({
        kind: "custom_chromium",
        label: "local-gold",
        digest: chromeInfo.digest,
        capabilities: { nativeCrossOsPersona: true },
      });
      await expect(localCustom.open({ allow: [], engineLabel: "other-slot" })).rejects.toThrow(
        "Engine label mismatch",
      );
    } finally {
      await localCustom.close();
    }

    const capRes = await fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.capacity}`, {
      headers: { authorization: `Bearer ${CAP_KEY}` },
    });
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toMatchObject({
      engine: {
        kind: "custom_chromium",
        label: "custom-gold",
        digest: chromeInfo.digest,
        capabilities: { nativeCrossOsPersona: true },
      },
    });
    const badDirect = await fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.leases}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${KEY_A}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({ ttlMs: 30_000, engineLabel: "wrong-label" }),
    });
    expect(badDirect.status).toBe(400);
    expect(await badDirect.json()).toMatchObject({ error: { reason: "engine_label_mismatch" } });

    // FleetRouter routes engineLabel="custom-gold" strictly to node-p2c-custom, honors nativeCrossOsPersona,
    // and returns exact 400 engine_label_mismatch for unknown labels.
    const fleetBrowser = createBrowser({ endpoint: router.origin, apiKey: KEY_A });
    try {
      const crossOsPreset = process.platform === "win32" ? "macos-desktop" : "windows-desktop";
      const s = await fleetBrowser.open({
        engineLabel: "custom-gold",
        persona: crossOsPreset,
        egressPolicy: { allowLoopbackOrigins: [siteOrigin] },
      });
      expect(s.persona?.coherence.workerPlatformCoherent).toBe(true);
      expect(s.persona?.coherence.warnings.some((w) => w.includes("Cross-OS persona"))).toBe(false);
      expect(s.renderProfile?.platform?.os).toBe(process.platform === "win32" ? "macos" : "windows");

      const [customCap, stockCap] = await Promise.all([
        fetch(`${daemonCustom.origin}${HTTP_V1_ROUTES.capacity}`, {
          headers: { authorization: `Bearer ${CAP_KEY}` },
        }).then((r) => r.json() as Promise<{ activeSlots: number }>),
        fetch(`${daemonStock.origin}${HTTP_V1_ROUTES.capacity}`, {
          headers: { authorization: `Bearer ${CAP_KEY}` },
        }).then((r) => r.json() as Promise<{ activeSlots: number }>),
      ]);
      expect(customCap.activeSlots).toBe(1);
      expect(stockCap.activeSlots).toBe(0);
      await s.goto(`${siteOrigin}/app`);
      expect(await evalPage<string>(s, "() => document.querySelector('h1')?.textContent ?? ''")).toBe(
        "Sticky App",
      );
      await s.close();

      const badFleet = await fetch(`${router.origin}${HTTP_V1_ROUTES.leases}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${KEY_A}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ ttlMs: 30_000, engineLabel: "does-not-exist" }),
      });
      expect(badFleet.status).toBe(400);
      expect(await badFleet.json()).toMatchObject({
        error: { code: "bad_request", reason: "engine_label_mismatch" },
      });
    } finally {
      await fleetBrowser.close();
    }
  }, 60_000);

  test("3. Pluggable ChallengeSolver + post-solve verification + typed events + live-view human handoff (Local & Remote Chrome)", async () => {
    const honestAdapter: ChallengeSolver = {
      name: "local-mock-solver",
      async solve(ctx) {
        const snap = await ctx.snapshot();
        expect(snap.url).toContain("/synthetic-challenge");
        expect(ctx.detection.url).not.toContain("never_leak_me");
        await ctx.evalIsolated("document.getElementById('clear-btn')?.click()");
        return { status: "solved", detail: "cleared local fixture" };
      },
    };

    // A. Local SDK session on real Chrome
    const localBrowser = createBrowser({ maxConcurrent: 1, warmPoolSize: 0 });
    try {
      const ls = await localBrowser.open({
        allow: [siteOrigin],
        egressPolicy: { allowLoopbackOrigins: [siteOrigin] },
      });
      await ls.goto(`${siteOrigin}/synthetic-challenge?secret_token=never_leak_me`);
      const localRes = await ls.handleChallenge({ solver: honestAdapter });
      expect(localRes.outcome).toBe("solved_by_adapter");
      expect(localRes.resolved).toBe(true);
      await ls.close();
    } finally {
      await localBrowser.close();
    }

    // B. Remote Daemon session: honest adapter + lying adapter -> live-view interactive human click handoff
    const remoteBrowser = createBrowser({ endpoint: daemonCustom.origin, apiKey: KEY_A });
    try {
      const s = await remoteBrowser.open({
        egressPolicy: { allowLoopbackOrigins: [siteOrigin] },
      });
      await s.goto(`${siteOrigin}/synthetic-challenge?secret_token=never_leak_me`);
      const observed: ChallengeEvent[] = [];
      const res = await s.handleChallenge({
        solver: honestAdapter,
        onEvent: (ev) => observed.push(ev),
      });
      expect(res.detected).toBe(true);
      expect(res.resolved).toBe(true);
      expect(res.outcome).toBe("solved_by_adapter");
      expect(res.solverName).toBe("local-mock-solver");
      expect(observed.map((e) => e.stage)).toEqual([
        "challenge.detected",
        "challenge.solving_started",
        "challenge.solved",
      ]);
      expect(
        observed.every((e) => !e.url.includes("never_leak_me") && e.url.endsWith("/synthetic-challenge")),
      ).toBe(true);
      expect(s.challengeEvents().length).toBe(3);

      // Reload synthetic fixture; lying adapter claims solved without clearing -> fails verification -> human click clears!
      await s.goto(`${siteOrigin}/synthetic-challenge?token=secret2`);
      const lyingAdapter: ChallengeSolver = {
        name: "lying-solver",
        async solve() {
          return { status: "solved", detail: "fake claim" };
        },
      };
      const fallbackEvents: ChallengeEvent[] = [];
      let liveViewSeen = "";
      const fallback = await s.handleChallenge({
        solver: lyingAdapter,
        onEvent: (ev) => fallbackEvents.push(ev),
        onHumanHandoff: async (_detection, view) => {
          liveViewSeen = view.url;
          const viewUrl = new URL(view.url);
          const viewToken =
            new URLSearchParams(viewUrl.hash.slice(1)).get("token") ??
            viewUrl.searchParams.get("token") ??
            "";
          expect(viewToken.length).toBeGreaterThan(0);
          const check = await fetch(`${viewUrl.origin}${viewUrl.pathname}`);
          expect(check.status).toBe(200);
          const inputUrl = `${viewUrl.origin}${viewUrl.pathname}/input`;
          const clickRes = await fetch(inputUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${viewToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ type: "click", x: 200, y: 200 }),
          });
          expect(clickRes.status).toBe(200);
          // Poll live-view frame or title via detection after returning; wait briefly until click takes effect.
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline) {
            const det = await s.detectHandoff();
            if (!det.needed) break;
            await new Promise((r) => setTimeout(r, 25));
          }
          return "resume";
        },
      });
      expect(liveViewSeen).toContain("/live");
      expect(fallback.detected).toBe(true);
      expect(fallback.resolved).toBe(true);
      expect(fallback.outcome).toBe("resolved_by_human");
      expect(fallbackEvents.map((e) => e.stage)).toEqual([
        "challenge.detected",
        "challenge.solving_started",
        "challenge.failed",
        "challenge.handoff_required",
        "challenge.solved",
      ]);
      expect(fallbackEvents[2]?.detail).toContain("challenge_persists");
      expect(fallbackEvents[4]?.detail).toBe("resolved_by_human");
      expect(await evalPage<string>(s, "() => document.querySelector('#ready')?.textContent ?? ''")).toBe(
        "Unlocked Content",
      );
      await s.close();
    } finally {
      await remoteBrowser.close();
    }
  }, 60_000);
});
