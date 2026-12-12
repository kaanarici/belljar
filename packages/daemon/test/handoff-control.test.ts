import { expect, test } from "bun:test";
import type { CdpGateway } from "@belljar/bridge";
import type { BrowserControl, OpRequest } from "@belljar/contracts";
import { RuntimeSession } from "@belljar/runtime";
import { DaemonAuthStore, type StoredGrantRecord } from "../src/auth.ts";
import { DaemonJournal } from "../src/journal.ts";
import { guardOwnerGateway, LeaseAccess } from "../src/lease-access.ts";
import { LeaseCreator } from "../src/lease-create.ts";
import { type DaemonHostBackend, LeaseContext } from "../src/lease-model.ts";
import { LeaseOpLane } from "../src/ops.ts";

function fixture() {
  let navigations = 0;
  const control = {
    leaseId: "test",
    generation: 1,
    role: "owner",
    capability: "full",
    async navigate(url: string) {
      navigations++;
      return { finalUrl: url, receipt: { outcome: "success" } };
    },
  } as unknown as BrowserControl;
  const runtime = new RuntimeSession(control);
  const lane = new LeaseOpLane();
  const dispatch = (request: OpRequest) =>
    lane.dispatch({
      runtime,
      request,
      generation: 1,
      grantId: "test",
      capability: "full",
      assertAuthorized() {},
    });
  return { runtime, dispatch, navigations: () => navigations };
}

test("owner frames hold the input gate and paused sockets cannot send or attach", async () => {
  const { runtime } = fixture();
  const calls: string[] = [];
  const socket = { send() {}, close: () => calls.push("close") };
  const gateway = {
    attachSocket: () => ({ ok: true }),
    detachSocket: () => calls.push("detach"),
    async handleMessage() {
      calls.push("send");
    },
  } as unknown as CdpGateway;
  guardOwnerGateway(gateway, runtime);
  expect(gateway.attachSocket(socket).ok).toBe(true);
  const pending = gateway.handleMessage(socket, "first");
  await expect(runtime.handoff().pause()).rejects.toMatchObject({ reason: "controller_busy" });
  await pending;
  await runtime.handoff().pause();
  expect(gateway.attachSocket(socket).ok).toBe(false);
  await gateway.handleMessage(socket, "second");
  expect(calls).toEqual(["send", "detach", "close"]);
});

test("pause blocks owner grant issuance and cached owner endpoints, not observers", async () => {
  const { runtime } = fixture();
  const managed = {
    principalId: "principal",
    state: { kind: "active" },
    acquired: { deadlineMs: Infinity },
    readySettled: true,
    readyLease: {},
    control: {},
    runtime,
    capabilityCeiling: "full",
    attachedSessionGrantId: "session",
    cdpGateways: new Map([
      ["cdp_owner", { role: "owner" }],
      ["cdp_observer", { role: "observer" }],
    ]),
  };
  const grant = (scope: string) =>
    ({
      scope,
      grantId: scope,
      principalId: "principal",
      generation: 1,
      capability: "full",
    }) as StoredGrantRecord;
  const access = new LeaseAccess(
    {
      leases: new Map([["test", managed]]),
      generationOf: () => 1,
      auth: { verifyGrant: (scope: string) => ({ ok: true, grant: grant(scope) }) },
    } as unknown as LeaseContext,
    undefined,
  );
  await runtime.handoff().pause();
  const busy = { status: 409, reason: "action_refused:controller_busy" };
  await expect(access.getOrCreateCdpGateway("test", "cdp_owner")).rejects.toMatchObject(busy);
  await expect(
    access.handleControl({
      leaseId: "test",
      generation: 1,
      grant: grant("session"),
      publicOrigin: "http://localhost",
      request: { op: "issue", scope: "cdp_owner" },
    }),
  ).rejects.toMatchObject(busy);
  expect((await access.getOrCreateCdpGateway("test", "cdp_observer")).gateway.role).toBe("observer");
  await runtime.handoff().resume();
  expect((await access.getOrCreateCdpGateway("test", "cdp_owner")).gateway.role).toBe("owner");
});

test("pause requires no document, blocks input before the first human event, and resumes once", async () => {
  const { runtime, navigations } = fixture();
  const handoff = runtime.handoff();
  expect(await handoff.pause()).toEqual({ state: "paused_for_human" });
  await handoff.pause();
  expect(handoff.events()).toHaveLength(1);
  await expect(runtime.goto("about:blank")).rejects.toMatchObject({ reason: "controller_busy" });
  await expect(runtime.openTab()).rejects.toMatchObject({ reason: "controller_busy" });
  await expect(runtime.act({ op: "click", target: "@e1" }, { throwOnRefusal: true })).rejects.toMatchObject({
    reason: "controller_busy",
  });
  expect(navigations()).toBe(0);
  await handoff.resume();
  await expect(handoff.resume()).rejects.toThrow();
  await runtime.goto("about:blank");
  expect(navigations()).toBe(1);
});

test("daemon enforces the same pause across calls and never returns storage in a pause reply", async () => {
  const { dispatch, navigations } = fixture();
  const pause = await dispatch({ op: "handoffPause", args: { reason: "manual" } });
  expect(pause.value).toEqual({ state: "paused_for_human" });
  expect(pause.meta.handoffState).toBe("paused_for_human");
  const step = { op: "click", target: "@e1" } as const;
  const refused = { ok: false, effect: "refused", evidence: { reason: "controller_busy" } };
  expect((await dispatch({ op: "act", args: { step } })).value).toMatchObject(refused);
  expect((await dispatch({ op: "run", args: { steps: [step] } })).value).toMatchObject({
    ...refused,
    steps: [],
  });
  await expect(dispatch({ op: "goto", args: { url: "about:blank" } })).rejects.toMatchObject({ status: 409 });
  expect(navigations()).toBe(0);
  await expect(dispatch({ op: "controlEvaluateIsolated", args: { expression: "1" } })).rejects.toMatchObject({
    status: 409,
  });
  const resume = await dispatch({ op: "handoffResume", args: {} });
  expect(resume.meta.handoffState).toBe("active");
  await dispatch({ op: "goto", args: { url: "about:blank" } });
  expect(navigations()).toBe(1);
});

test("handoff cannot split a navigation, and a failed restore stays paused", async () => {
  const { runtime } = fixture();
  const handoff = runtime.handoff();
  const navigation = runtime.goto("about:blank");
  await expect(handoff.pause()).rejects.toMatchObject({ reason: "controller_busy" });
  await navigation;
  await handoff.pause();
  await expect(
    handoff.resume({
      origin: "null",
      url: "about:blank",
      exportedAtMs: 1,
      cookies: [],
      localStorage: {},
      sessionStorage: {},
    }),
  ).rejects.toThrow();
  expect(handoff.state).toBe("paused_for_human");
  await handoff.resume();
  expect(handoff.state).toBe("active");
});

test("daemon LeaseCreator aligns remote stealth persona geo with configured defaultUpstreamProxy", async () => {
  let acquiredRenderProfile: { timeZone?: string; locale?: string } | undefined;
  const backend = {
    provider: {
      async acquire(spec: { renderProfile?: { timeZone?: string; locale?: string }; deadlineMs?: number }) {
        acquiredRenderProfile = spec.renderProfile;
        return {
          ok: true,
          leaseId: "lease-geo",
          requestId: "req-geo",
          principalId: "p1",
          generation: 1,
          state: "pending",
          acquiredAtMs: Date.now(),
          deadlineMs: spec.deadlineMs ?? Date.now() + 60_000,
        };
      },
      async ready() {
        return { ok: false, outcome: "engine_crash", reason: "stop_early" };
      },
      async end() {
        return { ok: true, leaseId: "lease-geo", generation: 1, reason: "client_ended", outcome: "ok" };
      },
    },
    capacity: () => ({
      nodeId: "n1",
      bootId: "b1",
      sampledAtMs: Date.now(),
      state: "accepting",
      engineDigest: "sha256:test",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: 0,
      maxActiveSlots: 4,
      freeMemoryMiB: 8000,
      freeCores: 4,
      coldCost: { memoryMiB: 1000, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 500, cores: 0.25 },
    }),
    status: () => undefined,
  } as unknown as DaemonHostBackend;

  const auth = new DaemonAuthStore({
    apiKeys: [{ keyId: "k1", key: "secret", principalId: "p1", capabilityCeiling: "full" }],
  });
  const actor = auth.authenticateApiKey("secret");
  if (!actor) throw new Error("expected valid api key");
  const journal = new DaemonJournal({ bootId: "b1" });
  const ctx = new LeaseContext(backend, auth, journal, "b1");
  const creator = new LeaseCreator(ctx, undefined, undefined, {
    url: "http://127.0.0.1:9999",
    tier: "residential",
    label: "residential-de-1",
  });
  await creator.createLease({
    actor,
    idempotencyKey: "geo-idem-1",
    body: { ttlMs: 60_000, stealth: true },
    waitMs: 10,
  });
  expect(acquiredRenderProfile?.timeZone).toBe("Europe/Berlin");
  expect(acquiredRenderProfile?.locale).toBe("de-DE");
  journal.close();
});

test("daemon LeaseCreator rechecks hostClosedCheck after proxy geo probe so shutdown never touches closed journal", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { DaemonAuthStore } = await import("../src/auth.ts");
  const { DaemonJournal } = await import("../src/journal.ts");
  const { LeaseCreator } = await import("../src/lease-create.ts");
  const { LeaseContext } = await import("../src/lease-model.ts");

  let releaseProbe: (() => void) | undefined;
  let probeStarted: (() => void) | undefined;
  const probeStartedPromise = new Promise<void>((resolve) => {
    probeStarted = resolve;
  });
  const proxyServer = createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on("connect", (_req, socket) => {
    probeStarted?.();
    releaseProbe = () => {
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    };
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  const addr = proxyServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const backend = {
    acquire: async () => {
      throw new Error("should not reach acquire after shutdown");
    },
    capacity: () => ({
      nodeId: "n1",
      bootId: "b1",
      state: "accepting",
      engineDigest: "d1",
      isolation: "microvm_single_use",
      renderModes: ["headless-new"],
      activeLeases: 0,
      maxActiveLeases: 4,
      warmAvailable: 0,
      availableMemoryMiB: 4000,
      availableCores: 4,
      coldCost: { memoryMiB: 1000, cores: 0.5 },
      warmPromotionCost: { memoryMiB: 500, cores: 0.25 },
    }),
    status: () => undefined,
  } as unknown as DaemonHostBackend;

  const auth = new DaemonAuthStore({
    apiKeys: [{ keyId: "k1", key: "secret", principalId: "p1", capabilityCeiling: "full" }],
  });
  const actor = auth.authenticateApiKey("secret");
  if (!actor) throw new Error("expected valid api key");
  const journal = new DaemonJournal({ bootId: "b1" });
  const ctx = new LeaseContext(backend, auth, journal, "b1");
  const creator = new LeaseCreator(ctx, undefined, undefined, {
    url: `http://127.0.0.1:${port}`,
    tier: "residential",
    probeGeo: true,
    probeTimeoutMs: 5_000,
  });

  try {
    const pending = creator.createLease({
      actor,
      idempotencyKey: "geo-shutdown-1",
      body: { ttlMs: 60_000, stealth: true },
      waitMs: 10,
    });
    await probeStartedPromise;
    // Simulate daemon shutdown closing the journal while the geo probe is in flight.
    ctx.journalClosed = true;
    journal.close();
    releaseProbe?.();
    await expect(pending).rejects.toMatchObject({
      status: 503,
      code: "service_unavailable",
      reason: "host_closed",
    });
  } finally {
    proxyServer.close();
  }
});
