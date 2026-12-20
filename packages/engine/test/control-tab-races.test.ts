// SPDX-License-Identifier: Apache-2.0
import { describe, expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import { type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import { getGuardedControlBridge, QuietBrowserControl } from "../src/control.ts";

type Sent = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
type Reply = Record<string, unknown> | Promise<Record<string, unknown>>;

const URL_A = "https://93.184.215.14/a";
const LOCAL_URL = "http://localhost:8080/a";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const sessionOf = (targetId: string) => `sess-${targetId}`;
const targetOf = (sessionId: string) => sessionId.replace(/^sess-/, "");

/** A real QuietBrowserControl over a scripted CDP transport (no Chrome); `hold` delays chosen replies. */
async function fakeTabs() {
  const sent: Sent[] = [];
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  /** `method:targetId` pairs Chrome rejects; targets outside A/B/C never exist. */
  const failing = new Set<string>();
  let deliver: ((raw: string) => void) | undefined;
  const reply = (msg: Sent): Reply => {
    const sid = msg.sessionId;
    switch (msg.method) {
      case "Target.getTargetInfo": {
        const targetId = (msg.params?.targetId as string | undefined) ?? targetOf(sid ?? "");
        return {
          targetInfo: { targetId, type: "page", url: "about:blank", title: "", browserContextId: "ctx" },
        };
      }
      case "Target.getTargets":
        return {
          targetInfos: ["A", "B", "C"].map((t) => ({
            targetId: t,
            type: "page",
            url: "",
            title: "",
            browserContextId: "ctx",
          })),
        };
      case "Target.attachToTarget":
        return { sessionId: sessionOf(msg.params?.targetId as string) };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: `frame-${sid}` } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 7 };
      case "Runtime.evaluate":
        return String(msg.params?.expression).includes("navigator.userAgent")
          ? { result: { value: { userAgent: UA, locale: "en-US", timeZone: "UTC" } } }
          : { result: { value: `https://${sid}.test/` } };
      case "Page.navigate":
        return { frameId: `nav-frame-${sid}` };
      default:
        return {};
    }
  };
  const transport: CdpTransport = {
    send(raw: string) {
      const msg = JSON.parse(raw) as Sent;
      sent.push(msg);
      const targetId = msg.params?.targetId as string | undefined;
      const missing =
        msg.method === "Target.getTargetInfo" && targetId && !["A", "B", "C"].includes(targetId);
      const respond = () =>
        missing || failing.has(`${msg.method}:${targetId}`)
          ? deliver?.(
              JSON.stringify({ id: msg.id, error: { code: -32000, message: `No target ${targetId}` } }),
            )
          : Promise.resolve(reply(msg)).then((result) => deliver?.(JSON.stringify({ id: msg.id, result })));
      if (!holding.has(msg.method)) {
        queueMicrotask(respond);
        return;
      }
      const queue = held.get(msg.method) ?? [];
      queue.push(respond);
      held.set(msg.method, queue);
    },
    onMessage(handler) {
      deliver = handler;
    },
    onClose() {},
    close() {},
  };
  const control = await QuietBrowserControl.attach({
    leaseId: "lease-races",
    principalId: "p",
    generation: 1,
    capability: "full",
    role: "owner",
    deadlineMs: Date.now() + 60_000,
    cdp: new QuietCdpClient(transport),
    sessionId: sessionOf("A"),
    preEnabled: true,
    broker: { getReceipts: () => [], hasUpstreamProxy: false } as unknown as Parameters<
      typeof QuietBrowserControl.attach
    >[0]["broker"],
    egressPolicy: {
      allowPublicInternet: true,
      followOffsiteRedirects: true,
      allowLoopbackOrigins: ["http://localhost:8080"],
    },
    readiness: { engineVersion: "test" } as Parameters<typeof QuietBrowserControl.attach>[0]["readiness"],
    assertActive: () => {},
  });
  const bridge = getGuardedControlBridge(control);
  if (!bridge) throw new Error("no bridge");
  const tabChanges: string[] = [];
  bridge.onActiveTabChange((previous) => tabChanges.push(`${previous}->${bridge.sessionId}`));
  return {
    control,
    bridge,
    sent,
    tabChanges,
    hold: (method: string) => holding.add(method),
    fail: (method: string, targetId: string) => failing.add(`${method}:${targetId}`),
    /** The session the next `navigate` dispatches `Page.navigate` on. */
    navigatedSession: async () => {
      await control.navigate(URL_A, { waitUntil: "commit" });
      return sent.filter((m) => m.method === "Page.navigate").at(-1)?.sessionId;
    },
    /** Targets of every `Target.activateTarget` sent, in wire order. */
    activations: () =>
      sent.filter((m) => m.method === "Target.activateTarget").map((m) => m.params?.targetId),
    /** Delivers one held reply for `method`: the oldest, or with `last` the newest. */
    release: async (method: string, last = false) => {
      const queue = held.get(method);
      (last ? queue?.pop() : queue?.shift())?.();
      await flush();
    },
    waitHeld: async (method: string, count = 1) => {
      for (let i = 0; i < 100 && (held.get(method)?.length ?? 0) < count; i++) await flush();
      expect(held.get(method)?.length ?? 0).toBe(count);
    },
    emit: (method: string, params: Record<string, unknown>, sessionId?: string) =>
      deliver?.(JSON.stringify({ method, params, sessionId })),
    document: (sessionId: string, status: number, frameId?: string) =>
      deliver?.(
        JSON.stringify({
          method: "Network.responseReceived",
          sessionId,
          params: {
            requestId: `r-${sessionId}-${status}`,
            type: "Document",
            frameId,
            response: { status, headers: { "x-tab": sessionId } },
          },
        }),
      ),
  };
}

describe("ControlState fences tab state by session and epoch", () => {
  test("delayed CDP events from a background tab never touch the active tab", async () => {
    const t = await fakeTabs();
    t.document("sess-A", 200);
    expect(t.control.getLastMainDocumentStatus()).toBe(200);

    await t.control.switchTab("B");
    expect(t.bridge.sessionId).toBe("sess-B");
    expect(t.control.getLastMainDocumentStatus()).toBeUndefined();

    // Late events for the tab that is no longer active.
    t.document("sess-A", 503);
    t.emit("Page.frameNavigated", { frame: { id: "late-frame-A" } }, "sess-A");
    expect(t.control.getLastMainDocumentStatus()).toBeUndefined();
    expect(t.control.getLastMainDocumentHeaders()).toBeUndefined();

    t.document("sess-B", 201);
    expect(t.control.getLastMainDocumentStatus()).toBe(201);
    expect(t.control.getLastMainDocumentHeaders()).toEqual({ "x-tab": "sess-B" });

    // Evaluation in B resolves B's own main frame, not the late frame id from A.
    await t.control.queryText("title");
    const worlds = t.sent.filter((m) => m.method === "Page.createIsolatedWorld" && m.sessionId === "sess-B");
    expect(worlds.map((m) => m.params?.frameId)).toEqual(["frame-sess-B"]);
    await t.control.close();
  });

  test("a navigation overtaken by a tab switch reports that and leaves the new tab's state alone", async () => {
    const t = await fakeTabs();
    t.hold("Page.navigate");
    const nav = t.control.navigate(URL_A);
    await t.waitHeld("Page.navigate");
    await t.control.switchTab("B");
    t.document("sess-B", 202);
    await t.release("Page.navigate");
    t.emit("Page.loadEventFired", {}, "sess-A");
    const result = await nav;

    expect(result.receipt.outcome).toBe("action_unknown_after_dispatch");
    expect(result.receipt.detail).toBe("tab_switched_during_navigation");
    expect(t.sent.find((m) => m.method === "Page.navigate")?.sessionId).toBe("sess-A");
    expect(t.control.getLastMainDocumentStatus()).toBe(202);
    // The navigation's frame id belongs to A and must not become B's main frame.
    await t.control.queryText("title");
    const frames = t.sent
      .filter((m) => m.method === "Page.createIsolatedWorld")
      .map((m) => m.params?.frameId);
    expect(frames).not.toContain("nav-frame-sess-A");
    await t.control.close();
  });

  test("cancelling a navigation during a tab switch stops only the navigated tab", async () => {
    const t = await fakeTabs();
    const abort = new AbortController();
    t.hold("Page.navigate");
    const nav = t.control.navigate(URL_A, { signal: abort.signal });
    await t.waitHeld("Page.navigate");
    t.hold("Target.attachToTarget");
    const switching = t.control.switchTab("B");
    await t.waitHeld("Target.attachToTarget");
    abort.abort();
    const result = await nav;
    await t.release("Target.attachToTarget");
    await switching;

    expect(result.receipt.detail).toStartWith("navigation_aborted");
    expect(t.sent.filter((m) => m.method === "Page.stopLoading").map((m) => m.sessionId)).toEqual(["sess-A"]);
    expect(t.bridge.sessionId).toBe("sess-B");
    expect(t.tabChanges).toEqual(["sess-A->sess-B"]);
    await t.control.close();
  });

  test("overlapping switches settle on the one started last", async () => {
    const t = await fakeTabs();
    t.hold("Target.attachToTarget");
    const toB = t.control.switchTab("B");
    await t.waitHeld("Target.attachToTarget");
    const toC = t.control.switchTab("C");
    await t.waitHeld("Target.attachToTarget", 2);
    await t.release("Target.attachToTarget", true); // C attaches first...
    await toC;
    await t.release("Target.attachToTarget"); // ...then B's stale attach completes.
    const bInfo = await toB;

    expect(t.bridge.sessionId).toBe("sess-C");
    expect(bInfo.active).toBe(false);
    expect((await t.control.listTabs()).find((tab) => tab.active)?.targetId).toBe("C");
    // Chrome's focus agrees with ours: the stale switch to B never sends its activation.
    expect(t.activations()).toEqual(["C"]);
    await t.control.close();
  });

  test("a newer switch waits for the in-flight activation and then ends on its own tab", async () => {
    const t = await fakeTabs();
    t.hold("Target.activateTarget");
    const toB = t.control.switchTab("B");
    await t.waitHeld("Target.activateTarget");
    const toC = t.control.switchTab("C");
    await flush();
    await flush();
    // C is queued behind B's unsettled activation and has not reached Chrome yet.
    expect(t.activations()).toEqual(["B"]);
    await t.release("Target.activateTarget");
    await t.waitHeld("Target.activateTarget");
    await t.release("Target.activateTarget");
    await Promise.all([toB, toC]);

    expect(t.activations()).toEqual(["B", "C"]);
    expect(t.tabChanges).toEqual(["sess-A->sess-B", "sess-B->sess-C"]);
    expect(t.bridge.sessionId).toBe("sess-C");
    expect((await t.control.listTabs()).find((tab) => tab.active)?.targetId).toBe("C");
    expect(await t.navigatedSession()).toBe("sess-C");
    await t.control.close();
  });

  test("an acked activation commits even when a newer switch's activation is then rejected", async () => {
    const t = await fakeTabs();
    t.hold("Target.activateTarget");
    t.fail("Target.activateTarget", "C");
    const toB = t.control.switchTab("B");
    await t.waitHeld("Target.activateTarget");
    const toC = t.control.switchTab("C").then(
      () => "switched",
      (error: Error) => error.message,
    );
    await flush();
    await t.release("Target.activateTarget");
    await t.waitHeld("Target.activateTarget");
    await t.release("Target.activateTarget");

    expect((await toB).active).toBe(true);
    expect(await toC).toMatch(/No target C/);
    expect(t.activations()).toEqual(["B", "C"]);
    // Chrome acked B and refused C, so B is where Chrome's focus and ours both stay.
    expect((await t.control.listTabs()).find((tab) => tab.active)?.targetId).toBe("B");
    expect(t.bridge.sessionId).toBe("sess-B");
    expect(t.tabChanges).toEqual(["sess-A->sess-B"]);
    expect(await t.navigatedSession()).toBe("sess-B");
    await t.control.close();
  });

  test("a failed switch before its activation cannot strand an activation Chrome already acked", async () => {
    const t = await fakeTabs();
    t.hold("Target.activateTarget");
    const toB = t.control.switchTab("B");
    await t.waitHeld("Target.activateTarget");
    const missing = await t.control
      .switchTab("nonexistent")
      .catch((error: { reason?: string }) => error.reason);
    expect(missing).toBe("tab_not_found");
    await t.release("Target.activateTarget");

    expect((await toB).active).toBe(true);
    expect(t.activations()).toEqual(["B"]);
    expect((await t.control.listTabs()).find((tab) => tab.active)?.targetId).toBe("B");
    expect(t.bridge.sessionId).toBe("sess-B");
    expect(await t.navigatedSession()).toBe("sess-B");
    await t.control.close();
  });

  for (const [name, detach, reject, expected] of [
    ["rejected and detached", true, true, /No target B/],
    ["rejected while attached", false, true, /No target B/],
    ["acked after detach", true, false, /detached before activation/],
  ] as const) {
    test(`a switch whose activation is ${name} leaves the previous tab active`, async () => {
      const t = await fakeTabs();
      t.hold("Target.activateTarget");
      if (reject) t.fail("Target.activateTarget", "B");
      const toB = t.control.switchTab("B").then(
        () => "switched",
        (error: Error) => error.message,
      );
      await t.waitHeld("Target.activateTarget");
      if (detach) t.emit("Target.detachedFromTarget", { sessionId: "sess-B", targetId: "B" });
      await t.release("Target.activateTarget");

      expect(await toB).toMatch(expected);
      expect((await t.control.listTabs()).find((tab) => tab.active)?.targetId).toBe("A");
      expect(t.bridge.sessionId).toBe("sess-A");
      expect(t.tabChanges).toEqual([]);
      expect(await t.navigatedSession()).toBe("sess-A");
      await t.control.close();
    });
  }

  test("switching tabs during async URL validation never navigates the new tab", async () => {
    const t = await fakeTabs();
    let resolveLookup: (v: Array<{ address: string; family: number }>) => void = () => {};
    const lookup = spyOn(dns, "lookup").mockImplementation((() => {
      return new Promise((resolve) => {
        resolveLookup = resolve;
      });
    }) as unknown as typeof dns.lookup);
    try {
      const nav = t.control.navigate(LOCAL_URL);
      for (let i = 0; i < 100 && lookup.mock.calls.length === 0; i++) await flush();
      expect(lookup.mock.calls.length).toBe(1);
      await t.control.switchTab("B");
      resolveLookup([{ address: "127.0.0.1", family: 4 }]);
      const result = await nav;

      expect(result.receipt.outcome).not.toBe("ok");
      expect(result.receipt.detail).toBe("tab_switched_before_dispatch");
      expect(t.sent.filter((m) => m.method === "Page.navigate")).toEqual([]);
      expect(t.bridge.sessionId).toBe("sess-B");
    } finally {
      lookup.mockRestore();
    }
    await t.control.close();
  });

  test("close() during async URL validation dispatches no navigation", async () => {
    const t = await fakeTabs();
    let resolveLookup: (v: Array<{ address: string; family: number }>) => void = () => {};
    const lookup = spyOn(dns, "lookup").mockImplementation((() => {
      return new Promise((resolve) => {
        resolveLookup = resolve;
      });
    }) as unknown as typeof dns.lookup);
    try {
      const nav = t.control.navigate(LOCAL_URL);
      for (let i = 0; i < 100 && lookup.mock.calls.length === 0; i++) await flush();
      await t.control.close();
      resolveLookup([{ address: "127.0.0.1", family: 4 }]);
      const result = await nav;

      expect(result.receipt.outcome).not.toBe("ok");
      expect(result.receipt.detail).toBe("control_closed_before_dispatch");
      expect(t.sent.filter((m) => m.method === "Page.navigate")).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  test("close() during switchTab() never activates the new tab", async () => {
    const t = await fakeTabs();
    await t.bridge.screencast.addFrameListener(() => {});
    t.hold("Target.attachToTarget");
    t.hold("Page.stopScreencast");
    const switching = t.control.switchTab("B").then(
      () => "switched",
      (error: Error) => error.message,
    );
    await t.waitHeld("Target.attachToTarget");
    // close() is now in progress, waiting on the screencast stop, when the switch's attach lands.
    const closing = t.control.close();
    await t.waitHeld("Page.stopScreencast");
    await t.release("Target.attachToTarget");
    expect(await switching).toMatch(/closed/);
    expect(t.bridge.sessionId).toBe("sess-A");
    expect(t.tabChanges).toEqual([]);
    expect(t.activations()).toEqual([]);

    await t.release("Page.stopScreencast");
    await closing;
    expect(t.control.isClosed).toBe(true);
  });
});
