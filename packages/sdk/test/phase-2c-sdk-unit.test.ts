// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for Phase 2C SDK: public exports, sticky fingerprints, engineLabel, handleChallenge.
import { describe, expect, test } from "bun:test";
import type * as Contracts from "@belljar/contracts";
import {
  attachInternalReadyToken,
  createEmptyResourceByteMap,
  HTTP_V1_ROUTES,
  hashScopedToken,
} from "@belljar/contracts";
import { EncryptedProfileStore, generateProfileMasterKey, MemoryProfileStorage } from "@belljar/runtime";
import {
  ActionRefusalError,
  BrowserSession,
  type ChallengeEvent,
  type ChallengeSolver,
  createBrowser,
  type EngineSlotConfig,
  type EngineSlotInfo,
  type HandleChallengeOptions,
  type HandleChallengeResult,
  redactChallengeUrl,
  type StickyProfileFingerprint,
} from "../src/index.ts";
import { RemoteBrowserControl } from "../src/remote-control.ts";
import type { SessionOpsFacade } from "../src/session-ops.ts";

function fakeControl(leaseId = "lease-1"): Contracts.BrowserControl {
  return {
    leaseId,
    generation: 1,
    capability: "full",
    role: "owner",
    navigate: async (url) => ({
      url,
      finalUrl: url,
      navMs: 1,
      receipt: {
        actionId: "a1",
        leaseId,
        generation: 1,
        verb: "goto",
        startedAtMs: 1,
        durationMs: 1,
        outcome: "ok",
      },
    }),
    evaluateIsolated: async <T = unknown>() =>
      ({
        origin: "https://example.org",
        url: "https://example.org/",
        cookie: "",
        localStorage: { login: "x" },
        sessionStorage: {},
      }) as T,
    waitForSelector: async () => true,
    queryText: async () => null,
    screenshot: async () => new Uint8Array([1, 2, 3]),
    networkReceipts: () => [],
    bytesByResourceType: () => createEmptyResourceByteMap(),
    flightTrace: () => ({
      leaseId,
      generation: 1,
      principalId: "p1",
      startedAtMs: 1,
      actions: [],
      network: [],
      bytesByResourceType: createEmptyResourceByteMap(),
      terminalOutcome: "ok",
    }),
    close: async () => {},
  };
}

function fakeProvider(capturedSpecs: Contracts.SessionSpec[]) {
  const token = "tok-local-test-123456";
  const tokenHash = hashScopedToken(token);
  const provider: Contracts.LeaseProvider = {
    acquire: async (spec, requestId, deadlineMs) => {
      capturedSpecs.push(spec);
      return {
        ok: true,
        leaseId: `lease-${capturedSpecs.length}`,
        requestId,
        principalId: spec.principalId,
        generation: 1,
        state: "allocated",
        acquiredAtMs: Date.now(),
        deadlineMs,
      };
    },
    ready: async (pending) => {
      const lease = attachInternalReadyToken(
        {
          leaseId: pending.leaseId,
          requestId: pending.requestId,
          principalId: pending.principalId,
          generation: 1,
          state: "ready",
          acquiredAtMs: pending.acquiredAtMs,
          readyAtMs: Date.now(),
          deadlineMs: pending.deadlineMs,
          controlTokenHash: tokenHash,
        },
        token,
      );
      return {
        lease,
        receipt: {
          leaseId: pending.leaseId,
          generation: 1,
          bootMode: "cold_spawn",
          isolationClass: "process_single_use",
          engineVersion: "Chrome/136.0.7103.49",
          engineDigest: `sha256:${"a".repeat(64)}`,
          reboundAtMs: Date.now(),
          phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
        },
        controlToken: {
          tokenId: "grant-1",
          leaseId: pending.leaseId,
          generation: 1,
          principalId: pending.principalId,
          role: "owner",
          capability: "full",
          token,
          tokenHash,
          issuedAtMs: Date.now(),
          expiresAtMs: pending.deadlineMs,
        },
      };
    },
    openControl: async (lease) => fakeControl(lease.leaseId),
    end: async (leaseId, generation, reason) => ({
      leaseId,
      generation,
      reason,
      outcome: "ok",
      revokedAtMs: Date.now(),
      reapedAtMs: Date.now(),
      idempotentReplay: false,
    }),
  };
  return provider;
}

describe("Phase 2C SDK public exports & sticky profile fingerprints", () => {
  test("exports Phase 2C types and helpers from @belljar/sdk root", () => {
    const cfg: EngineSlotConfig = { label: "custom-1" };
    const info: EngineSlotInfo = {
      kind: "custom_chromium",
      productName: "Chromium",
      version: "136.0.0.0",
      major: 136,
      digest: `sha256:${"a".repeat(64)}`,
      label: cfg.label,
    };
    const solver: ChallengeSolver = { name: "ok", solve: async () => ({ status: "solved" }) };
    const opts: HandleChallengeOptions = { solver };
    const dummyRes: HandleChallengeResult | undefined = undefined;
    const dummyFp: StickyProfileFingerprint | undefined = undefined;
    expect(info.label).toBe("custom-1");
    expect(opts.solver?.name).toBe("ok");
    expect(dummyRes).toBeUndefined();
    expect(dummyFp).toBeUndefined();
    expect(redactChallengeUrl("https://a.test/p?secret=1")).toBe("https://a.test/p");
  });

  test("saves fingerprint, preserves it across enablePdfViewer: false, honors stealth: false and explicit overrides", async () => {
    const store = new EncryptedProfileStore({
      storage: new MemoryProfileStorage(),
      activeKeyId: "k1",
      keys: { k1: generateProfileMasterKey() },
    });
    const specs: Contracts.SessionSpec[] = [];
    const browser = createBrowser({ provider: fakeProvider(specs) });

    // Session 1: explicit persona + humanize -> saved with sticky fingerprint
    const s1 = await browser.open({
      principalId: "acct-1",
      allow: ["https://example.org"],
      persona: {
        preset: "macos-desktop",
        locale: "de-DE",
        timeZone: "Europe/Berlin",
        viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
        hardwareConcurrency: 10,
      },
      humanize: { speed: 1.5, seed: 42 },
    });
    await s1.saveProfile(store, { profileId: "p1", allowedOrigins: ["https://example.org"] });
    const loaded = store.load({ principalId: "acct-1", profileId: "p1" });
    expect(loaded?.data.fingerprint?.version).toBe(1);
    expect(loaded?.data.fingerprint?.engineMajor).toBe(136);
    expect(loaded?.data.fingerprint?.renderProfile.viewport).toEqual({
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
    });
    await s1.close();

    // Session 2: reopen with profile + enablePdfViewer: false (MUST NOT clobber saved 1440x900 de-DE!)
    const s2 = await browser.open({
      principalId: "acct-1",
      allow: ["https://example.org"],
      profile: { store, profileId: "p1", required: true },
      enablePdfViewer: false,
    });
    expect(specs[1]?.renderProfile.viewport).toEqual({ width: 1440, height: 900, deviceScaleFactor: 2 });
    expect(specs[1]?.renderProfile.locale).toBe("de-DE");
    expect(specs[1]?.renderProfile.timeZone).toBe("Europe/Berlin");
    expect(specs[1]?.renderProfile.hardwareConcurrency).toBe(10);
    expect(specs[1]?.renderProfile.enablePdfViewer).toBe(false);
    expect(specs[1]?.humanize).toEqual({ speed: 1.5, seed: 42 });
    expect(s2.humanize).toEqual({ speed: 1.5, seed: 42 });
    await s2.close();

    // Session 3: stealth: false opts out of sticky fingerprint
    const s3 = await browser.open({
      principalId: "acct-1",
      allow: ["https://example.org"],
      profile: { store, profileId: "p1", required: true },
      stealth: false,
    });
    expect(specs[2]?.renderProfile.locale).toBe("en-US");
    expect(specs[2]?.renderProfile.timeZone).toBeUndefined();
    expect(specs[2]?.humanize).toBeUndefined();
    await s3.close();

    // Session 4: explicit persona overrides sticky fingerprint, and includeFingerprint: false omits it
    const s4 = await browser.open({
      principalId: "acct-1",
      allow: ["https://example.org"],
      profile: { store, profileId: "p1", required: true },
      persona: {
        preset: "linux-desktop",
        locale: "en-US",
        timeZone: "America/New_York",
        viewport: { width: 1280, height: 800 },
        hardwareConcurrency: 4,
      },
    });
    expect(specs[3]?.renderProfile.locale).toBe("en-US");
    expect(specs[3]?.renderProfile.timeZone).toBe("America/New_York");
    expect(specs[3]?.renderProfile.viewport?.width).toBe(1280);
    expect(specs[3]?.renderProfile.hardwareConcurrency).toBe(4);

    await s4.saveProfile(store, {
      profileId: "p-no-fp",
      allowedOrigins: ["https://example.org"],
      includeFingerprint: false,
    });
    const noFp = store.load({ principalId: "acct-1", profileId: "p-no-fp" });
    expect(noFp?.data.fingerprint).toBeUndefined();
    await s4.close();
    await browser.close();
  });
});

describe("Phase 2C SDK remote engineLabel", () => {
  test("validates engineLabel locally before any fetch and forwards valid label in POST /v1/leases", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === HTTP_V1_ROUTES.leases && init?.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json(
          { error: { code: "capacity_refused", reason: "fake_stop", requestId: "r1" } },
          { status: 503 },
        );
      }
      return Response.json({ error: { code: "not_found", requestId: "r1" } }, { status: 404 });
    }) as typeof globalThis.fetch;

    const browser = createBrowser({
      endpoint: "http://127.0.0.1:41234",
      apiKey: "belljar_sk_phase2c_unit_test_0123456789",
      fetch: fakeFetch,
    });

    await expect(browser.open({ allow: ["https://example.org"], engineLabel: "bad label!" })).rejects.toThrow(
      "engineLabel",
    );
    expect(sentBodies).toHaveLength(0);

    await expect(
      browser.open({ allow: ["https://example.org"], engineLabel: "patched-chromium-136" }),
    ).rejects.toThrow();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.engineLabel).toBe("patched-chromium-136");
    await browser.close();
  });
});

describe("Phase 2C SDK session.handleChallenge()", () => {
  test("runs adapter solve, rejects concurrent calls, and exercises real withHumanControl pause/resume", async () => {
    const detections: Contracts.HandoffDetection[] = [
      {
        needed: true,
        kind: "hcaptcha",
        reason: "interactive_challenge",
        url: "https://shop.example/verify?secret=abc",
      },
      { needed: false, url: "https://shop.example/verify?secret=abc" },
      {
        needed: true,
        kind: "recaptcha",
        reason: "interactive_challenge",
        url: "https://shop.example/checkout?sid=xyz",
      },
      { needed: false, url: "https://shop.example/checkout?sid=xyz" },
    ];
    let idx = 0;
    const handoffCalls: string[] = [];
    const events: ChallengeEvent[] = [];
    const runtime = {
      isRemote: false,
      downloadDirectory: null,
      recordingDirectory: null,
      humanInteractionSeq: 0,
      latestSnapshotId: 1,
      isNetworkDomainEnabled: false,
      detectHandoff: async () => detections[idx++] ?? { needed: false, url: "https://shop.example/" },
      snapshot: async () => ({
        snapshotId: 1,
        url: "https://shop.example/",
        title: "Verify",
        tree: "",
        nodes: {},
        nodeCount: 0,
        interactiveCount: 0,
        diffMode: "full" as const,
        estimatedTokens: 0,
        savedTokens: 0,
        webMcpTools: [],
        snapshotMs: 1,
        capturedAtMs: Date.now(),
      }),
      screenshot: async () => new Uint8Array([9]),
      liveFrame: async () => null,
      startLiveStream: () => () => {},
      dispatchHumanInput: async () => ({ ok: true }),
      handoff: () => ({
        state: "active" as const,
        events: () => [],
        detect: async () => ({ needed: false, url: "https://shop.example/" }),
        exportState: async () => ({
          origin: "https://shop.example",
          url: "https://shop.example/",
          exportedAtMs: Date.now(),
          cookies: [],
          localStorage: {},
          sessionStorage: {},
        }),
        importState: async () => {},
        pause: async () => {
          handoffCalls.push("pause");
          return { state: "paused_for_human" as const };
        },
        resume: async () => {
          handoffCalls.push("resume");
          return { state: "resumed" as const };
        },
        cancel: async () => {
          handoffCalls.push("cancel");
          return { state: "active" as const };
        },
      }),
      close: async () => {},
    } as unknown as SessionOpsFacade;

    const token = "tok-sess-challenge-1234";
    const tokenHash = hashScopedToken(token);
    const initialMeta: Contracts.SessionMetaDelta = {
      seq: 1,
      latestSnapshotId: 1,
      humanInteractionSeq: 0,
      handoffState: "active",
      networkEnabled: false,
    };
    const remoteControl = new RemoteBrowserControl({
      leaseId: "lease-ch-1",
      generation: 1,
      capability: "full",
      role: "owner",
      handle: "lease-ch-1",
      sessionGrant: {
        grantId: "g1",
        token,
        generation: 1,
        scope: "session",
        capability: "full",
        expiresAtMs: Date.now() + 60_000,
      },
      initialMeta,
      provider: {
        dispatchRemoteOp: async () => ({
          value: {} as never,
          meta: initialMeta,
        }),
        issueControlGrant: async () => ({
          grant: {
            grantId: "lv-1",
            token: "lv-tok-1",
            generation: 1,
            scope: "live_view",
            capability: "interact",
            expiresAtMs: Date.now() + 60_000,
          },
          endpoint: {
            scope: "live_view",
            mode: "interactive",
            url: "http://127.0.0.1:41234/v1/leases/lease-ch-1/live",
            livePath: "/v1/leases/lease-ch-1/live",
            streamPath: "/v1/leases/lease-ch-1/live/stream",
            framePath: "/v1/leases/lease-ch-1/live/frame",
            inputPath: "/v1/leases/lease-ch-1/live/input",
          },
        }),
        revokeControlGrant: async () => {},
      },
    });
    const session = new BrowserSession({
      lease: attachInternalReadyToken(
        {
          leaseId: "lease-ch-1",
          requestId: "req-1",
          principalId: "p1",
          generation: 1,
          state: "ready",
          acquiredAtMs: 1,
          readyAtMs: 1,
          deadlineMs: Date.now() + 60_000,
          controlTokenHash: tokenHash,
        },
        token,
      ),
      readiness: {
        leaseId: "lease-ch-1",
        generation: 1,
        bootMode: "cold_spawn",
        isolationClass: "process_single_use",
        engineVersion: "136.0.7103.49",
        engineDigest: `sha256:${"b".repeat(64)}`,
        reboundAtMs: 1,
        phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
      },
      controlToken: {
        tokenId: "g1",
        leaseId: "lease-ch-1",
        generation: 1,
        principalId: "p1",
        role: "owner",
        capability: "full",
        token,
        tokenHash,
        issuedAtMs: 1,
        expiresAtMs: Date.now() + 60_000,
      },
      control: remoteControl,
      runtime,
      provider: fakeProvider([]),
      challengeSolver: {
        name: "default-adapter",
        solve: async () => {
          await new Promise((r) => setTimeout(r, 20));
          return { status: "solved", detail: "cleared" };
        },
      },
      onChallengeEvent: (ev) => events.push(ev),
      lineage: { egressPolicy: {}, fork: async () => [] },
      onClosed: () => {},
    });

    // Concurrent handleChallenge() call fails closed with controller_busy
    const first = session.handleChallenge();
    await expect(session.handleChallenge()).rejects.toBeInstanceOf(ActionRefusalError);
    const solved = await first;
    expect(solved.outcome).toBe("solved_by_adapter");
    expect(solved.resolved).toBe(true);

    // Real session.withHumanControl (un-stubbed!) acquires baton, pauses handoff, opens live view, resumes!
    const human = await session.handleChallenge({
      solver: { name: "fb-adapter", solve: async () => ({ status: "fallback_to_human" }) },
      onHumanHandoff: async (_det, view) => {
        expect(view.url).toContain("http://127.0.0.1:");
        // While human holds the baton, concurrent handleChallenge is refused with controller_busy
        await expect(session.handleChallenge()).rejects.toBeInstanceOf(ActionRefusalError);
        return "resume";
      },
    });
    expect(human.outcome).toBe("resolved_by_human");
    expect(handoffCalls).toEqual(["pause", "pause", "resume"]);
    expect(session.challengeEvents().length).toBe(events.length);
    expect(events.map((e) => e.stage)).toEqual([
      "challenge.detected",
      "challenge.solving_started",
      "challenge.solved",
      "challenge.detected",
      "challenge.solving_started",
      "challenge.failed",
      "challenge.handoff_required",
      "challenge.solved",
    ]);
  });
});
