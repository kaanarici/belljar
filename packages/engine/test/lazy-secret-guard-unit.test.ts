// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import { getGuardedControlBridge, QuietBrowserControl } from "../src/control.ts";
import { SecretVault } from "../src/egress.ts";
import { BROWSER_WORKER_AUTO_ATTACH, REQUEST_HOOK_PATTERNS } from "../src/target-policy.ts";

type Sent = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
type AttachOptions = Parameters<typeof QuietBrowserControl.attach>[0];

const SID = "sess-A";
const SECRET_OPTIONS = { allowedOrigins: ["https://login.example.org"] };
const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A real QuietBrowserControl over a scripted CDP transport (no Chrome); `hold` delays a method's replies. */
async function fakeControl(
  options: { vault?: SecretVault; readOnly?: boolean; stripResourceTypes?: Array<"image" | "font"> } = {},
) {
  const sent: Sent[] = [];
  const holding = new Set<string>();
  const held: Array<() => void> = [];
  let deliver: ((raw: string) => void) | undefined;
  const reply = (msg: Sent): Record<string, unknown> => {
    switch (msg.method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: `frame-${msg.sessionId}` } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 7 };
      case "Runtime.evaluate":
        return { result: { value: 42 } };
      default:
        return {};
    }
  };
  const transport: CdpTransport = {
    send(raw: string) {
      const msg = JSON.parse(raw) as Sent;
      sent.push(msg);
      const respond = () => deliver?.(JSON.stringify({ id: msg.id, result: reply(msg) }));
      if (holding.has(msg.method)) held.push(respond);
      else queueMicrotask(respond);
    },
    onMessage(handler) {
      deliver = handler;
    },
    onClose() {},
    close() {},
  };
  const control = await QuietBrowserControl.attach({
    leaseId: "lease-lazy-secret",
    principalId: "p",
    generation: 1,
    capability: "full",
    role: "owner",
    deadlineMs: Date.now() + 60_000,
    cdp: new QuietCdpClient(transport),
    sessionId: SID,
    broker: { getReceipts: () => [], hasUpstreamProxy: false } as unknown as AttachOptions["broker"],
    egressPolicy: {
      allowPublicInternet: true,
      followOffsiteRedirects: true,
      ...(options.readOnly ? { readOnly: true } : {}),
      ...(options.stripResourceTypes ? { stripResourceTypes: options.stripResourceTypes } : {}),
    },
    readiness: { engineVersion: "test" } as AttachOptions["readiness"],
    assertActive: () => {},
    ...(options.vault ? { secretVault: options.vault } : {}),
  });
  const bridge = getGuardedControlBridge(control);
  if (!bridge) throw new Error("no bridge");
  const of = (method: string) => sent.filter((m) => m.method === method);
  return {
    control,
    bridge,
    sent,
    of,
    hold: (method: string) => holding.add(method),
    release: async () => {
      holding.clear();
      for (const respond of held.splice(0)) respond();
      await flush();
    },
    emit: (method: string, params: Record<string, unknown>, sessionId?: string) =>
      deliver?.(JSON.stringify({ method, params, sessionId })),
    requestStageEnables: () =>
      of("Fetch.enable").filter((m) =>
        REQUEST_HOOK_PATTERNS.every((p) => JSON.stringify(m.params?.patterns).includes(p.urlPattern)),
      ),
    socketRules: () => of("Network.emulateNetworkConditionsByRule"),
    browserWorkerAttach: () =>
      of("Target.setAutoAttach").filter(
        (m) =>
          m.sessionId === undefined &&
          JSON.stringify(m.params) === JSON.stringify(BROWSER_WORKER_AUTO_ATTACH),
      ),
  };
}

const vaultWithSecret = () => {
  const vault = new SecretVault();
  vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
  return vault;
};

describe("SecretVault.onRegister", () => {
  test("fires after each register, isolates listener errors, and unsubscribes idempotently", () => {
    const vault = new SecretVault();
    const seen: number[] = [];
    vault.onRegister(() => {
      throw new Error("listener boom");
    });
    const off = vault.onRegister(() => seen.push(vault.size));
    vault.register("A", "value-aaaaaa", SECRET_OPTIONS);
    expect(seen).toEqual([1]);
    off();
    off();
    vault.register("B", "value-bbbbbb", SECRET_OPTIONS);
    expect(seen).toEqual([1]);
    expect(vault.size).toBe(2);
  });
});

describe("empty vault stays off the request path", () => {
  test("attach arms no request-stage Fetch, socket rules, or browser worker auto-attach", async () => {
    const t = await fakeControl({ vault: new SecretVault() });
    expect(t.of("Fetch.enable")).toHaveLength(0);
    expect(t.socketRules()).toHaveLength(0);
    expect(t.browserWorkerAttach()).toHaveLength(0);
    await t.bridge.dispatchGuardedCdp("Network.disable");
    expect(t.of("Network.disable").map((m) => m.sessionId)).toEqual([SID]);
  });
});

describe("pre-populated vault arms at attach", () => {
  test("request-stage Fetch, socket rules, and worker auto-attach; Network.disable is held back", async () => {
    const t = await fakeControl({ vault: vaultWithSecret() });
    expect(t.requestStageEnables().map((m) => m.sessionId)).toEqual([SID]);
    expect(t.socketRules().map((m) => m.sessionId)).toEqual([SID]);
    expect(t.browserWorkerAttach()).toHaveLength(1);
    await t.bridge.dispatchGuardedCdp("Network.disable");
    expect(t.of("Network.disable")).toHaveLength(0);
  });
});

describe("late vault.register() arms the live control", () => {
  test("arms every session and holds guarded CDP and evaluateIsolated until Fetch.enable resolves", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    t.emit(
      "Target.attachedToTarget",
      { sessionId: "child-1", targetInfo: { type: "iframe", targetId: "frame-1", url: "" } },
      SID,
    );
    await flush();
    await t.bridge.dispatchGuardedCdp("Network.disable");
    const enablesBefore = t.of("Network.enable").length;
    t.hold("Fetch.enable");

    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    const reload = t.bridge.dispatchGuardedCdp("Page.reload");
    const evaluated = t.control.evaluateIsolated<number>("40 + 2");
    await flush();
    expect(t.requestStageEnables().map((m) => m.sessionId)).toEqual([SID, "child-1"]);
    expect(t.of("Page.reload")).toHaveLength(0);
    expect(t.of("Runtime.evaluate")).toHaveLength(0);

    await t.release();
    await reload;
    expect(await evaluated).toBe(42);
    const index = (method: string) => t.sent.findIndex((m) => m.method === method);
    const lastFetchEnable = t.sent.findLastIndex((m) => m.method === "Fetch.enable");
    expect(index("Page.reload")).toBeGreaterThan(lastFetchEnable);
    expect(index("Runtime.evaluate")).toBeGreaterThan(lastFetchEnable);
    expect(t.of("Network.enable").length).toBeGreaterThan(enablesBefore);
    expect(t.socketRules().map((m) => m.sessionId)).toEqual([SID, "child-1"]);
    expect(t.browserWorkerAttach()).toHaveLength(1);

    await t.bridge.dispatchGuardedCdp("Network.disable");
    expect(t.of("Network.disable")).toHaveLength(1);
  });

  test("a second secret refreshes socket rules without re-enabling Fetch", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    vault.register("A", "value-aaaaaa", SECRET_OPTIONS);
    await flush();
    vault.register("B", "value-bbbbbb", { allowedOrigins: ["https://other.example.org"] });
    await flush();
    expect(t.requestStageEnables()).toHaveLength(1);
    expect(t.browserWorkerAttach()).toHaveLength(1);
    expect(t.socketRules()).toHaveLength(2);
  });

  test("a request hook set first keeps one copy of the request-stage patterns", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    await t.control.setRequestHook(async () => ({ kind: "continue" as const }));
    vault.register("A", "value-aaaaaa", SECRET_OPTIONS);
    await flush();
    const patterns = t.of("Fetch.enable").at(-1)?.params?.patterns as Array<{ urlPattern?: string }>;
    expect(patterns.filter((p) => p.urlPattern === "https://*")).toHaveLength(1);
  });
});

describe("close() unsubscribes from the vault", () => {
  test("a register after close sends nothing and does not throw", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    await t.control.close();
    const before = t.sent.length;
    expect(() => vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS)).not.toThrow();
    await flush();
    expect(t.sent.length).toBe(before);
  });
});

describe("readOnly with an empty vault", () => {
  test("still arms request-stage Fetch, socket rules, and worker auto-attach", async () => {
    const t = await fakeControl({ vault: new SecretVault(), readOnly: true });
    expect(t.requestStageEnables().map((m) => m.sessionId)).toEqual([SID]);
    expect(t.socketRules().map((m) => m.sessionId)).toEqual([SID]);
    expect(t.browserWorkerAttach()).toHaveLength(1);
    await t.bridge.dispatchGuardedCdp("Network.disable");
    expect(t.of("Network.disable")).toHaveLength(0);
  });
});

describe("hostile review regressions (P1/P2)", () => {
  test("evaluateIsolatedInFrame waits for late secret guard arming before evaluating", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    t.emit(
      "Target.attachedToTarget",
      { sessionId: "child-1", targetInfo: { type: "iframe", targetId: "frame-1", url: "" } },
      SID,
    );
    await flush();
    t.hold("Fetch.enable");
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    const inFrame = t.control.evaluateIsolatedInFrame<number>(1, "40 + 2");
    await flush();
    expect(t.of("Runtime.evaluate")).toHaveLength(0);
    await t.release();
    expect(await inFrame).toBe(42);
    const evalIdx = t.sent.findIndex((m) => m.method === "Runtime.evaluate");
    const lastFetch = t.sent.findLastIndex((m) => m.method === "Fetch.enable");
    expect(evalIdx).toBeGreaterThan(lastFetch);
  });

  test("empty vault still forwards stripResourceTypes Fetch patterns to child iframes", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault, stripResourceTypes: ["image"] });
    t.emit(
      "Target.attachedToTarget",
      { sessionId: "child-strip", targetInfo: { type: "iframe", targetId: "frame-strip", url: "" } },
      SID,
    );
    await flush();
    const childEnables = t.of("Fetch.enable").filter((m) => m.sessionId === "child-strip");
    expect(childEnables).toHaveLength(1);
    expect(t.socketRules()).toHaveLength(0);
  });

  test("Network.disable clears cached socketRules so re-registered secret re-sends rules", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    vault.register("S", "secret-123456", SECRET_OPTIONS);
    await flush();
    expect(t.socketRules()).toHaveLength(1);
    vault.delete("S");
    await t.bridge.dispatchGuardedCdp("Network.disable");
    expect(t.of("Network.disable")).toHaveLength(1);
    vault.register("S", "secret-123456", SECRET_OPTIONS);
    await flush();
    expect(t.socketRules()).toHaveLength(2);
  });
});
