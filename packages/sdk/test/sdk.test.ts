import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlAuthError } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/engine";
import {
  createBrowser,
  DEFAULT_SESSION_TTL_MS,
  EgressRefusedError,
  EncryptedProfileStore,
  generateProfileMasterKey,
  generateReceiptSigningKeyPair,
  ProfileVersionConflictError,
  ReceiptCleanCertificationError,
  replayApiEndpoint,
  verifyReceipt,
} from "../src/index.ts";

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("@belljar/sdk end-to-end", () => {
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/api/big") {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=COOKIE-SECRET-123" });
        res.end(JSON.stringify({ rows: Array.from({ length: 1_000 }, (_, i) => `row-${i}`) }));
        return;
      }
      if (req.url === "/pixel.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PIXEL_PNG);
        return;
      }
      if (req.url === "/net") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Net Test</title></head><body>
            <nav aria-label="Toolbar"><ul><li><button id="load" type="button">Load secrets</button></li></ul></nav>
            <img src="/pixel.png" alt="pixel" />
            <div id="out">idle</div>
            <script>
              document.querySelector("#load").addEventListener("click", async () => {
                const r = await fetch("/api/big", { headers: { authorization: "Bearer sk-live-TOKEN-456" } });
                const data = await r.json();
                document.querySelector("#out").textContent = "loaded " + data.rows.length;
              });
            </script>
          </body></html>`);
        return;
      }
      if (req.url === "/api/items") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [{ id: 1, title: "Belljar Runtime" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><head><title>SDK Test</title></head><body>
          <input id="q" placeholder="Search" />
          <button id="go" type="button">Load</button>
          <div id="out">empty</div>
          <script>
            document.querySelector("#go").addEventListener("click", async () => {
              const r = await fetch("/api/items");
              const data = await r.json();
              document.querySelector("#out").textContent =
                document.querySelector("#q").value + ":" + data.items[0].title;
            });
          </script>
        </body></html>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as net.AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("createBrowser -> open -> snapshot -> run -> exportApiSpec -> HTTP replay -> zero leaked PIDs", async () => {
    const browser = createBrowser({ warmPoolSize: 1, maxConcurrent: 2 });
    let reapedPid: number | undefined;
    try {
      await browser.warmup(1);
      const session = await browser.open({
        principalId: "sdk-test-user",
        egressPolicy: { allowLoopbackOrigins: [origin] },
      });
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });
        const snap = await session.snapshot();
        expect(snap.interactiveCount).toBe(2);
        const inputRef = Object.values(snap.nodes).find((n) => n.role === "textbox")?.ref;
        const btnRef = Object.values(snap.nodes).find((n) => n.role === "button")?.ref;
        expect(inputRef).toBeDefined();
        expect(btnRef).toBeDefined();

        const batch = await session.run([
          { op: "fill", target: inputRef!, value: "hello" },
          { op: "click", target: btnRef! },
          { op: "waitFor", text: "Belljar Runtime", timeoutMs: 3_000 },
          { op: "extract", selector: "#out" },
        ]);
        expect(batch.outcome).toBe("ok");
        expect(batch.extracted?.step_3).toBe("hello:Belljar Runtime");

        const spec = await session.exportApiSpec();
        const ep = spec.endpoints.find((e) => e.urlTemplate.endsWith("/api/items"));
        expect(ep).toBeDefined();

        const replay = await replayApiEndpoint<{ items: Array<{ id: number; title: string }> }>(ep!, {
          egressPolicy: { allowLoopbackOrigins: [origin] },
        });
        expect(replay.ok).toBe(true);
        expect(replay.body.items[0]?.title).toBe("Belljar Runtime");
      } finally {
        const ret = await session.close();
        reapedPid = ret.reapedPid;
      }
    } finally {
      await browser.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
    if (reapedPid) expect(isProcessAlive(reapedPid)).toBe(false);
    expect(browser.liveTrackedPids).toEqual([]);
  });

  test("hardens batch action_failed outcome, revoked token handoff fencing, abrupt recording cleanup, and HTTPS cross-origin redirect blocking", async () => {
    const browser = createBrowser({ warmPoolSize: 1, maxConcurrent: 2 });
    try {
      await browser.warmup(1);

      // 1. Batch step failure reports top-level outcome: "action_failed" (never "ok")
      const session = await browser.open({
        principalId: "sdk-hardening-1",
        egressPolicy: { allowLoopbackOrigins: [origin] },
      });
      let tempRecDir: string | null = null;
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });
        const failedBatch = await session.run([{ op: "click", target: "#nonexistent-btn", timeoutMs: 80 }]);
        expect(failedBatch.outcome).toBe("action_failed");
        expect(failedBatch.steps[0]?.ok).toBe(false);
        expect(failedBatch.steps[0]?.outcome).toBe("action_failed");

        // 2. Start screencast recording, then abruptly retire via provider.end() -> temp dir MUST be cleaned!
        await session.startRecording({ maxFrames: 4 });
        tempRecDir = session.recordingDirectory;
        expect(tempRecDir && existsSync(tempRecDir)).toBe(true);

        // 3. Revoking owner token on an active lease immediately blocks handoff importState (Network.setCookies)!
        const ownerCdp = await session.openCdpEndpoint({ role: "owner", ttlMs: 10_000 });
        const ownerTokenId = ownerCdp.tokenId;
        await ownerCdp.close();
        const revoked = browser.provider.revokeControlToken?.(session.lease.leaseId, ownerTokenId);
        expect(revoked).toBe(true);
        await expect(
          session.handoff().importState({
            origin,
            url: `${origin}/`,
            exportedAtMs: Date.now(),
            cookies: [{ name: "c", value: "v", domain: "127.0.0.1", path: "/" }],
            localStorage: {},
            sessionStorage: {},
          }),
        ).rejects.toThrow();

        // Abrupt end() without calling session.close() MUST clean temp recording dir
        await browser.provider.end(session.lease.leaseId, session.lease.generation, "client_ended");
        expect(tempRecDir && !existsSync(tempRecDir)).toBe(true);
      } finally {
        await session.close().catch(() => {});
      }

      // 4. HTTPS cross-origin 302 redirect between two allowlisted HTTPS origins is blocked when followOffsiteRedirects:false
      const certDir = mkdtempSync(join(tmpdir(), "belljar-sdk-tls-"));
      let httpsA: https.Server | undefined;
      let httpsB: https.Server | undefined;
      let bHitCount = 0;
      try {
        const keyPath = join(certDir, "key.pem");
        const certPath = join(certDir, "cert.pem");
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "2",
            "-nodes",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
          ],
          { stdio: "pipe", timeout: 10_000 },
        );
        const key = readFileSync(keyPath, "utf8");
        const cert = readFileSync(certPath, "utf8");
        const pin = createHash("sha256")
          .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
          .digest("base64");

        httpsB = https.createServer({ key, cert }, (_req, res) => {
          bHitCount += 1;
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html><body>origin-b-reached</body></html>");
        });
        httpsB.listen(0, "127.0.0.1");
        await once(httpsB, "listening");
        const originB = `https://127.0.0.1:${(httpsB.address() as net.AddressInfo).port}`;

        httpsA = https.createServer({ key, cert }, (_req, res) => {
          res.writeHead(302, { location: `${originB}/secret` });
          res.end();
        });
        httpsA.listen(0, "127.0.0.1");
        await once(httpsA, "listening");
        const originA = `https://127.0.0.1:${(httpsA.address() as net.AddressInfo).port}`;

        const tlsSession = await browser.open({
          principalId: "sdk-https-redirect",
          renderProfile: {
            mode: "headless-new",
            viewport: { width: 1280, height: 720 },
            locale: "en-US",
          },
          egressPolicy: {
            allowLoopbackOrigins: [originA, originB],
            spkiPins: [pin],
            followOffsiteRedirects: false,
          },
        });
        try {
          const nav = await tlsSession.goto(`${originA}/start`, {
            waitUntil: "load",
            timeoutMs: 5_000,
            throwOnRefusal: false,
          });
          expect(nav.receipt.outcome).toBe("egress_refused");
          expect(nav.receipt.detail).toContain("offsite_redirect_blocked");
          expect(bHitCount).toBe(0);
        } finally {
          await tlsSession.close();
        }
      } finally {
        if (httpsA) await new Promise<void>((resolve) => httpsA!.close(() => resolve()));
        if (httpsB) await new Promise<void>((resolve) => httpsB!.close(() => resolve()));
        rmSync(certDir, { recursive: true, force: true });
      }

      // 5. BelljarBrowser.open() cleans up if setup fails (e.g. observer role cannot open full capability)
      await expect(
        browser.open({
          principalId: "sdk-open-fail",
          ttlMs: -10,
        }),
      ).rejects.toThrow();
      expect(ControlAuthError).toBeDefined();
    } finally {
      await browser.close();
    }
    expect(browser.liveTrackedPids).toEqual([]);
  });

  test("unfinished 200 backing XHR/fetch call waits for loadingFinished and never certifies clean", async () => {
    const openResponses = new Set<http.ServerResponse>();
    const streamServer = http.createServer((req, res) => {
      if (req.url === "/api/stalled-200") {
        openResponses.add(res);
        res.on("close", () => openResponses.delete(res));
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"partial":');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><body>
          <div id="status">loading</div>
          <script>
            fetch("/api/stalled-200").catch(() => {});
          </script>
        </body></html>`);
    });
    streamServer.listen(0, "127.0.0.1");
    await once(streamServer, "listening");
    const streamOrigin = `http://127.0.0.1:${(streamServer.address() as net.AddressInfo).port}`;

    const keys = generateReceiptSigningKeyPair();
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({
        principalId: "sdk-p1d-unfinished",
        egressPolicy: { allowLoopbackOrigins: [streamOrigin] },
      });

      const nav = await session.goto(`${streamOrigin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");

      // Give the browser a moment to receive 200 headers for /api/stalled-200 while body stays unfinished.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // requireClean:true MUST wait for settleTimeoutMs (not stop on 200 headers) and refuse clean certification.
      const t0 = Date.now();
      await expect(
        session.issueSignedReceipt({
          records: [{ id: "1", ok: true }],
          privateKeyPem: keys.privateKeyPem,
          requireClean: true,
          settleTimeoutMs: 200,
        }),
      ).rejects.toThrow(ReceiptCleanCertificationError);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(170);

      // requireClean:false MUST mark the receipt source_partial + certifiedClean:false with backing_api_incomplete_response.
      const honestReceipt = await session.issueSignedReceipt({
        records: [{ id: "1", ok: true }],
        privateKeyPem: keys.privateKeyPem,
        requireClean: false,
        settleTimeoutMs: 120,
      });
      expect(honestReceipt.payload.outcome).toBe("source_partial");
      expect(honestReceipt.payload.certifiedClean).toBe(false);
      expect(
        honestReceipt.payload.backingFailures.some(
          (f) => f.url.includes("/api/stalled-200") && f.reason === "backing_api_incomplete_response",
        ),
      ).toBe(true);
      expect(verifyReceipt(honestReceipt, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });

      await session.close("completed");
    } finally {
      for (const r of openResponses) r.destroy();
      await browser.close();
      await new Promise<void>((resolve) => streamServer.close(() => resolve()));
    }
    expect(browser.liveTrackedPids).toEqual([]);
  });

  test("encrypted tenant profile save/restore across two leases + openCdpEndpoint + openLiveView lifecycle", async () => {
    const store = new EncryptedProfileStore({ keyId: "sdk-k1", masterKey: generateProfileMasterKey() });
    const browser = createBrowser({ warmPoolSize: 1, maxConcurrent: 2 });
    try {
      await browser.warmup(1);

      // Lease 1: set cookie + localStorage, save encrypted profile v1, test CAS conflict
      const s1 = await browser.open({
        principalId: "sdk-prof-tenant-a",
        egressPolicy: { allowLoopbackOrigins: [origin] },
      });
      try {
        await s1.goto(`${origin}/`, { waitUntil: "load" });
        await s1.run([
          {
            op: "eval",
            fn: `() => {
              document.cookie = "sdk_auth=cookie_secret_77; path=/";
              localStorage.setItem("sdk_key", "ls_secret_88");
            }`,
          },
        ]);
        const meta1 = await s1.saveProfile(store, {
          profileId: "sdk-profile-1",
          allowedOrigins: [origin],
          expectedVersion: 0,
          ttlMs: 60_000,
        });
        expect(meta1.version).toBe(1);
        expect(s1.profileVersion).toBe(1);
        const enc = store.getEncryptedRecord("sdk-prof-tenant-a", "sdk-profile-1");
        expect(JSON.stringify(enc)).not.toContain("cookie_secret_77");
        expect(JSON.stringify(enc)).not.toContain("ls_secret_88");

        await expect(
          s1.saveProfile(store, {
            profileId: "sdk-profile-1",
            allowedOrigins: [origin],
            expectedVersion: 0,
          }),
        ).rejects.toThrow(ProfileVersionConflictError);
      } finally {
        await s1.close();
      }

      // Profile ids are per-principal: another tenant sees no profile under the same id
      await expect(
        browser.open({
          principalId: "sdk-prof-tenant-b",
          egressPolicy: { allowLoopbackOrigins: [origin] },
          profile: { store, profileId: "sdk-profile-1", allowedOrigins: [origin], required: true },
        }),
      ).rejects.toThrow(/not found for principal/);

      // Lease 2: fresh Chrome process restores cookie + localStorage before page script runs
      const s2 = await browser.open({
        principalId: "sdk-prof-tenant-a",
        egressPolicy: { allowLoopbackOrigins: [origin] },
        profile: { store, profileId: "sdk-profile-1", allowedOrigins: [origin] },
      });
      try {
        expect(s2.profileVersion).toBe(1);
        await s2.goto(`${origin}/`, { waitUntil: "load" });
        const restored = await s2.run([
          {
            op: "eval",
            fn: `() => ({ cookie: document.cookie, ls: localStorage.getItem("sdk_key") })`,
          },
        ]);
        const vals = restored.steps[0]?.value as { cookie: string; ls: string };
        expect(vals.cookie).toContain("sdk_auth=cookie_secret_77");
        expect(vals.ls).toBe("ls_secret_88");

        const bridge = await s2.openCdpEndpoint({ role: "owner" });
        const verRes = await fetch(`${bridge.httpUrl}/json/version`, {
          headers: { authorization: `Bearer ${bridge.token}` },
        });
        expect(verRes.status).toBe(200);

        const live = await s2.openLiveView({ ttlMs: 10_000 });
        expect((await fetch(live.frameUrl)).status).toBe(401);
        expect(
          (await fetch(live.frameUrl, { headers: { authorization: `Bearer ${live.token}` } })).status,
        ).toBe(200);

        await s2.close();
        expect(bridge.isClosed).toBe(true);
        expect(live.isClosed).toBe(true);
      } finally {
        await s2.close().catch(() => {});
      }
    } finally {
      await browser.close();
    }
    expect(browser.liveTrackedPids).toEqual([]);
  }, 15_000);

  test("goto refusal keeps the structured reason for URLs containing parentheses", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    await using session = await browser.open({ allow: ["https://allowed.test"] });
    for (const [url, reason] of [
      ["https://blocked.test/wiki/Foo_(bar)", "origin_not_allowed"],
      ["http://169.254.169.254/wiki/Foo_(bar)", "ssrf_private_ip_blocked"],
    ] as const) {
      const err = await session.goto(url).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EgressRefusedError);
      expect((err as EgressRefusedError).reason).toBe(reason);
      const nav = await session.goto(url, { throwOnRefusal: false });
      expect(nav.receipt.refusalReason).toBe(reason);
    }
  });

  test("supports allow shorthand, allow:['*'] with SSRF protection, teachable EgressRefusedError, 5-min default TTL, snap.find + node target, and Symbol.asyncDispose", async () => {
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });

    {
      await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });

      await expect(
        browser.open({
          profile: { store, profileId: "needs-principal" },
        }),
      ).rejects.toThrow(/principalId/);

      {
        await using denySession = await browser.open();
        expect(denySession.lease.deadlineMs - denySession.lease.acquiredAtMs).toBeGreaterThanOrEqual(
          DEFAULT_SESSION_TTL_MS - 1_000,
        );
        let caught: unknown;
        try {
          await denySession.goto("https://example.com");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(EgressRefusedError);
        const egressErr = caught as EgressRefusedError;
        expect(egressErr.reason).toBe("origin_not_allowed");
        expect(egressErr.message).toContain('open({ allow: ["https://example.com"] })');
        expect(egressErr.message).toContain('allow: ["*"]');
      }

      {
        await using publicSession = await browser.open({ allow: ["*"] });
        let ssrfErr: unknown;
        try {
          await publicSession.goto("http://169.254.169.254/latest/meta-data/");
        } catch (err) {
          ssrfErr = err;
        }
        expect(ssrfErr).toBeInstanceOf(EgressRefusedError);
        expect((ssrfErr as EgressRefusedError).reason).toBe("ssrf_private_ip_blocked");
      }

      {
        await using session = await browser.open({ allow: [origin] });
        const nav = await session.goto(`${origin}/`, { waitUntil: "load" });
        expect(nav.url).toBe(`${origin}/`);
        const snap = await session.snapshot({ diff: false });
        const goBtn = snap.find({ role: "button", name: /load/i });
        expect(goBtn).toBeDefined();
        expect(snap.findAll({ role: "button" }).length).toBeGreaterThanOrEqual(1);

        const batch = await session.run([{ op: "click", target: goBtn! }]);
        expect(batch.ok).toBe(true);
        expect(batch.url).toBe(`${origin}/`);

        // Fragment #token= viewerUrl flow: emits #token= (never ?token=), scrubs URL via replaceState,
        // initializes countdown/profile-save/reason/URL from authenticated /status, and syncs humanInteractionSeq without double-counting
        const handoff = await session.openHandoffEndpoint({
          reason: "interactive_challenge",
          includeViewerUrl: true,
          ttlMs: 15_000,
        });
        try {
          expect(handoff.url).not.toContain(handoff.token);
          expect(handoff.viewerUrl).toBeDefined();
          expect(handoff.viewerUrl).toContain("#token=");
          expect(handoff.viewerUrl).not.toContain("?token=");

          const handoffOrigin = new URL(handoff.url).origin;
          await using viewerSession = await browser.open({ allow: [handoffOrigin] });
          await viewerSession.goto(handoff.viewerUrl!, { waitUntil: "load" });

          const readUiState = async () => {
            const uiState = await viewerSession.act({
              op: "eval",
              fn: `(() => ({
                href: location.href,
                hash: location.hash,
                reason: document.getElementById("reason-chip")?.textContent || "",
                urlDisplay: document.getElementById("url-display")?.textContent || "",
                ttlText: document.getElementById("ttl-chip")?.textContent || "",
                saveWrapHidden: Boolean(document.getElementById("save-profile-wrap")?.hidden),
              }))()`,
            });
            return uiState.value as {
              href: string;
              hash: string;
              reason: string;
              urlDisplay: string;
              ttlText: string;
              saveWrapHidden: boolean;
            };
          };

          let val = await readUiState();
          const pollDeadline = Date.now() + 3_000;
          while ((!val.reason || !val.urlDisplay || !val.ttlText) && Date.now() < pollDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            val = await readUiState();
          }
          expect(val.hash).toBe("");
          expect(val.href).not.toContain(handoff.token);
          expect(val.reason).toBe("interactive_challenge");
          expect(val.urlDisplay).toContain(origin);
          expect(val.ttlText).toMatch(/^\d+s left$/);
          expect(val.saveWrapHidden).toBe(true);

          // 1 human input + resume MUST keep session.humanInteractionSeq === 1 (matching handoff.humanInteractionSeq === 1, NOT 2!)
          const authHeaders = {
            authorization: `Bearer ${handoff.token}`,
            "content-type": "application/json",
          };
          const inputRes = await fetch(handoff.inputUrl, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ type: "move", x: 100, y: 100 }),
          });
          expect(inputRes.status).toBe(200);
          expect(handoff.humanInteractionSeq).toBe(1);
          expect(session.humanInteractionSeq).toBe(1);

          const resumeRes = await fetch(handoff.resumeUrl, {
            method: "POST",
            headers: authHeaders,
            body: "{}",
          });
          expect(resumeRes.status).toBe(200);
          await handoff.waitForResolution();
          expect(handoff.humanInteractionSeq).toBe(1);
          expect(session.humanInteractionSeq).toBe(1);
        } finally {
          await handoff.close();
        }

        // Subsequent handoff with 1 human input + cancel MUST advance to 2 without double-counting
        const handoff2 = await session.openHandoffEndpoint({
          reason: "manual",
          ttlMs: 15_000,
        });
        try {
          const authHeaders2 = {
            authorization: `Bearer ${handoff2.token}`,
            "content-type": "application/json",
          };
          const inputRes2 = await fetch(handoff2.inputUrl, {
            method: "POST",
            headers: authHeaders2,
            body: JSON.stringify({ type: "move", x: 50, y: 50 }),
          });
          expect(inputRes2.status).toBe(200);
          expect(handoff2.humanInteractionSeq).toBe(1);
          expect(session.humanInteractionSeq).toBe(2);

          const cancelRes2 = await fetch(handoff2.cancelUrl, {
            method: "POST",
            headers: authHeaders2,
            body: "{}",
          });
          expect(cancelRes2.status).toBe(200);
          await handoff2.waitForResolution();
          expect(handoff2.humanInteractionSeq).toBe(1);
          expect(session.humanInteractionSeq).toBe(2);
        } finally {
          await handoff2.close();
        }
      }
    }
  }, 15_000);

  test("searchSnapshot returns a clickable @eN ref and network inspection stays lazy, capped, and redacted", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    await using session = await browser.open({ egressPolicy: { allowLoopbackOrigins: [origin] } });
    await session.goto(`${origin}/net`, { waitUntil: "load" });

    const found = await session.searchSnapshot("load secrets", { contextLines: 0 });
    expect(found.snapshotId).toBe(session.latestSnapshotId);
    expect(found.matchedLines).toBe(1);
    expect(found.totalLines).toBeGreaterThan(found.matchedLines);
    const lines = found.matchText.split("\n");
    expect(lines[0]).toStartWith("page ");
    expect(lines.some((line) => line.trimStart().startsWith("navigation"))).toBe(true);
    const ref = found.matchText.match(/button (@e\d+) "Load secrets"/)?.[1];
    expect(ref).toBeDefined();

    const reused = await session.searchSnapshot(/LOAD SECRETS/i, {
      snapshot: await session.snapshot({ diff: false }),
    });
    expect(reused.snapshotId).toBe(session.latestSnapshotId);
    expect(reused.matchText).toContain(`button ${ref} "Load secrets"`);

    const click = await session.act({ op: "click", target: ref ?? "" });
    expect(click.ok).toBe(true);
    const wait = await session.run([{ op: "waitFor", text: "loaded 1000", timeoutMs: 3_000 }]);
    expect(wait.outcome).toBe("ok");
    await session.exportApiSpec();

    const [api] = session.listNetworkRequests({ urlPattern: "/api/big" });
    expect(api).toMatchObject({ method: "GET", status: 200, allowed: true, hasResponseBody: true });
    if (!api) throw new Error("api request missing");
    expect(
      session.listNetworkRequests({ urlPattern: /\/api\/big$/, statusMin: 200, statusMax: 299 }),
    ).toHaveLength(1);
    expect(session.listNetworkRequests({ urlPattern: "/api/big", onlyFailed: true })).toHaveLength(0);
    expect(session.listNetworkRequests({ limit: 1 })).toHaveLength(1);

    expect(session.inspectNetworkRequest(api.id, "summary")).toEqual({
      requestId: api.id,
      part: "summary",
      data: api,
    });
    const reqHeaders = session.inspectNetworkRequest(api.id, "request_headers");
    expect(reqHeaders?.part).toBe("request_headers");
    const resHeaders = session.inspectNetworkRequest(api.id, "response_headers");
    expect(resHeaders?.part).toBe("response_headers");
    const headerDump = JSON.stringify([reqHeaders, resHeaders]);
    expect(headerDump).not.toContain("sk-live-TOKEN-456");
    expect(headerDump).not.toContain("COOKIE-SECRET-123");

    const capped = session.inspectNetworkRequest(api.id, "response_body", { maxBodyChars: 100 });
    if (capped?.part !== "response_body") throw new Error("expected response_body detail");
    expect(capped.data).toHaveLength(100);
    expect(capped.truncated).toBe(true);
    expect(capped.contentType).toContain("application/json");
    const full = session.inspectNetworkRequest(api.id, "response_body");
    if (full?.part !== "response_body" || full.data === null) throw new Error("expected full body");
    expect(full.truncated).toBeUndefined();
    expect(JSON.parse(full.data).rows).toHaveLength(1_000);

    const pixel = session.listNetworkRequests({ urlPattern: "/pixel.png" })[0];
    expect(pixel).toMatchObject({ resourceType: "image", hasResponseBody: false });
    if (!pixel) throw new Error("pixel request missing");
    expect(session.inspectNetworkRequest(pixel.id, "response_body")).toEqual({
      requestId: pixel.id,
      part: "response_body",
      data: null,
      note: "Response body not captured (non-API or binary resource).",
    });
    const doc = session.listNetworkRequests({ resourceType: "document", urlPattern: "/net" })[0];
    expect(doc?.hasResponseBody).toBe(false);
    expect(session.inspectNetworkRequest("no-such-request", "summary")).toBeNull();
  }, 20_000);
});
