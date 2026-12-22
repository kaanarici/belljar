// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import { getGuardedControlBridge, QuietBrowserControl } from "../src/control.ts";
import { SecretVault } from "../src/egress.ts";
import { BROWSER_AUTO_ATTACH, REQUEST_HOOK_PATTERNS } from "../src/target-policy.ts";

type Sent = { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
type AttachOptions = Parameters<typeof QuietBrowserControl.attach>[0];

const SID = "sess-A";
const SECRET_OPTIONS = { allowedOrigins: ["https://login.example.org"] };
const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A real QuietBrowserControl over a scripted CDP transport (no Chrome); `hold` delays a method's replies. */
async function fakeControl(
  options: {
    vault?: SecretVault;
    readOnly?: boolean;
    stripResourceTypes?: Array<"image" | "font">;
    followOffsiteRedirects?: boolean;
  } = {},
) {
  const sent: Sent[] = [];
  const holding = new Set<string>();
  const ignored = new Set<string | undefined>();
  const failing = new Set<string>();
  const held: Array<() => void> = [];
  let deliver: ((raw: string) => void) | undefined;
  /** Workers Chrome lists, by target id. */
  const workers = new Map<string, string>();
  /** Tabs a page opened, by target id, with their address. */
  const popups = new Map<string, string>();
  let openerGone = false;
  const closed = new Set<string>();
  const reply = (msg: Sent): Record<string, unknown> | undefined => {
    switch (msg.method) {
      case "Target.getTargets": {
        const list = [...workers].map(([targetId, type]) => ({
          targetId,
          type,
          url: `https://${targetId}.test/`,
        }));
        const tabs = [...popups].map(([targetId, url]) => ({
          targetId,
          type: "page",
          url,
          ...(openerGone ? {} : { openerId: "main" }),
        }));
        const targets = [
          ...list,
          ...tabs,
          { targetId: "main", type: "page", url: "https://login.example.org/" },
        ];
        return { targetInfos: targets.map((target) => ({ ...target, browserContextId: "context" })) };
      }
      case "Target.getTargetInfo": {
        const targetId = String(msg.params?.targetId ?? "main");
        if (closed.has(targetId)) return undefined;
        return { targetInfo: { targetId, type: "page", url: "", title: "", browserContextId: "context" } };
      }
      case "Target.closeTarget":
        closed.add(String(msg.params?.targetId));
        popups.delete(String(msg.params?.targetId));
        return {};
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
      const respond = () => {
        const result = failing.has(`${msg.method} ${msg.sessionId}`) ? undefined : reply(msg);
        const answer = result ? { result } : { error: { code: -32_000, message: "refused" } };
        deliver?.(JSON.stringify({ id: msg.id, ...answer }));
      };
      if (ignored.has(msg.sessionId)) return;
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
      followOffsiteRedirects: options.followOffsiteRedirects ?? true,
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
    workers,
    popups,
    openerLeft: () => {
      openerGone = true;
    },
    of,
    hold: (method: string) => holding.add(method),
    ignore: (sessionId: string) => ignored.add(sessionId),
    fail: (method: string, sessionId: string) => failing.add(`${method} ${sessionId}`),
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
        (m) => m.sessionId === undefined && JSON.stringify(m.params) === JSON.stringify(BROWSER_AUTO_ATTACH),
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
    // The browser's first: what follows renews each tab's connections, which then have both.
    expect(t.requestStageEnables().map((m) => m.sessionId)).toEqual([undefined, SID, "child-1"]);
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
    expect(t.requestStageEnables().map((m) => m.sessionId)).toEqual([undefined, SID]);
    expect(t.browserWorkerAttach()).toHaveLength(1);
    expect(t.socketRules()).toHaveLength(2);
  });

  test("a request hook set first keeps one copy of the request-stage patterns", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    await t.control.setRequestHook(async () => ({ kind: "continue" as const }));
    vault.register("A", "value-aaaaaa", SECRET_OPTIONS);
    await flush();
    const onPage = t.of("Fetch.enable").filter((m) => m.sessionId === SID);
    const patterns = onPage.at(-1)?.params?.patterns as Array<{ urlPattern?: string }>;
    expect(patterns.filter((p) => p.urlPattern === "https://*")).toHaveLength(1);
  });
});

describe("a shared or service worker's first request", () => {
  const start = (type: string, targetId: string, url = "blob:https://login.example.org/1") => ({
    sessionId: `${targetId}-session`,
    waitingForDebugger: true,
    targetInfo: { type, targetId, url, browserContextId: "context" },
  });
  const request = (requestId: string, frameId: string, url: string) => ({
    requestId,
    frameId,
    resourceType: "XHR",
    request: { url, method: "POST", headers: {}, postData: "p=hunter2-secret" },
  });
  type Control = Awaited<ReturnType<typeof fakeControl>>;
  const onBrowser = (t: Control) => t.of("Fetch.enable").filter((m) => m.sessionId === undefined);
  const running = (t: Control) => t.of("Runtime.runIfWaitingForDebugger").map((m) => m.sessionId);
  const answers = (t: Control, requestId: string) =>
    t.sent.filter((m) => m.params?.requestId === requestId).map((m) => [m.method, m.sessionId]);

  for (const mode of ["secret", "read-only", "request hook"]) {
    test(`${mode}: Fetch is on for the whole browser before a worker can start, and holds every request before one runs`, async () => {
      const t = await fakeControl(
        mode === "secret" ? { vault: vaultWithSecret() } : mode === "read-only" ? { readOnly: true } : {},
      );
      if (mode === "request hook") await t.control.setRequestHook(async () => ({ kind: "block" as const }));
      expect(onBrowser(t).map((m) => JSON.stringify(m.params?.patterns))).toEqual([
        expect.stringContaining('"https://*"'),
      ]);
      const [enabled] = onBrowser(t);
      const [attached] = t.browserWorkerAttach();
      expect(t.sent.indexOf(enabled as Sent)).toBeLessThan(t.sent.indexOf(attached as Sent));

      t.hold("Fetch.enable");
      t.emit("Target.attachedToTarget", start("shared_worker", "worker"));
      await flush();
      expect(JSON.stringify(onBrowser(t).at(-1)?.params?.patterns)).toContain('"https://*"');
      expect(running(t)).toEqual([]);
      await t.release();
      expect(running(t)).toEqual(["worker-session"]);
      // Its own session is never relied on.
      expect(t.of("Fetch.enable").some((m) => m.sessionId === "worker-session")).toBe(false);

      t.emit("Fetch.requestPaused", request("first", "worker", "https://1.1.1.1/first"));
      await flush();
      expect(answers(t, "first")).toEqual([["Fetch.failRequest", undefined]]);
      // It may still be paused when its worker has ended.
      t.emit("Target.detachedFromTarget", { sessionId: "worker-session" });
      t.emit("Fetch.requestPaused", request("last", "worker", "https://1.1.1.1/last"));
      await flush();
      expect(answers(t, "last")).toEqual([["Fetch.failRequest", undefined]]);
    });
  }

  for (const late of ["secret", "request hook"])
    test(`a late ${late} is confirmed only once every worker from before it is gone, and says so`, async () => {
      const vault = new SecretVault();
      const t = await fakeControl({ vault });
      const guard = () => {
        if (late === "request hook")
          return t.control.setRequestHook(async () => ({ kind: "continue" as const }));
        vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
        return t.control.ensureSecretGuardsArmed();
      };
      t.workers.set("running", "shared_worker").set("service", "service_worker");
      t.emit("Target.attachedToTarget", start("shared_worker", "running"), SID);
      await flush();
      expect(running(t)).toEqual(["running-session"]);

      t.hold("Fetch.enable");
      let confirmed = false;
      const confirming = guard().then(() => {
        confirmed = true;
      });
      // Chrome reports this one before it says that Fetch is on, so it may have begun first.
      t.workers.set("starting", "shared_worker");
      t.emit("Target.attachedToTarget", start("shared_worker", "starting"), SID);
      await t.release();
      await flush();
      const closed = () => t.of("Target.closeTarget").map((m) => m.params?.targetId);
      expect(closed()).toEqual(["running", "service", "starting"]);
      expect(running(t)).toEqual(["running-session"]);
      expect(confirmed).toBe(false);
      t.workers.clear();
      await confirming;
      expect(t.control.networkReceipts().map((receipt) => [receipt.blockedReason, receipt.host])).toEqual([
        ["shared_worker_closed", "running.test"],
        ["service_worker_closed", "service.test"],
        ["shared_worker_closed", "starting.test"],
      ]);

      // One that starts from now on is safe, and later guards leave it alone.
      t.workers.set("later", "shared_worker");
      t.emit("Target.attachedToTarget", start("shared_worker", "later"), SID);
      await flush();
      expect(running(t)).toEqual(["running-session", "later-session"]);
      vault.register("SECOND", "correct-horse", SECRET_OPTIONS);
      await t.control.ensureSecretGuardsArmed();
      expect(closed()).toHaveLength(3);
    });

  test("a guard is not confirmed while a worker from before it will not close", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    t.workers.set("stubborn", "shared_worker");
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    await expect(t.control.ensureSecretGuardsArmed()).rejects.toThrow(/could not be closed/);
  }, 10_000);

  test("a frame or worker that ends before it answers does not hold the guard up", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    const frame = { type: "iframe", targetId: "brief", url: "" };
    t.emit("Target.attachedToTarget", { sessionId: "brief-session", targetInfo: frame }, SID);
    await flush();
    // Chrome never answers what it was sent before it ended.
    t.ignore("brief-session");
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    const confirmed = t.control.ensureSecretGuardsArmed().then(() => "confirmed");
    await flush();
    t.emit("Target.detachedFromTarget", { sessionId: "brief-session" });
    expect(await Promise.race([confirmed, Bun.sleep(1_000).then(() => "still waiting")])).toBe("confirmed");
  });

  test("closing the control ends the pause: workers are closed, what they had paused fails, and Fetch goes off", async () => {
    const t = await fakeControl({});
    await t.control.setRequestHook(() => new Promise(() => {}));
    t.emit("Target.attachedToTarget", start("shared_worker", "worker"));
    await flush();
    t.emit("Fetch.requestPaused", request("undecided", "worker", "https://1.1.1.1/first"));
    await flush();
    const before = t.sent.length;
    await t.control.close();
    expect(
      t.sent.slice(before).map((m) => [m.method, m.sessionId, m.params?.targetId ?? m.params?.requestId]),
    ).toEqual([
      ["Target.closeTarget", undefined, "worker"],
      ["Fetch.failRequest", undefined, "undecided"],
      ["Fetch.disable", undefined, undefined],
    ]);
  });

  test("a new service worker's script is refused, so registering it fails; one that ran before may start again", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    const script = "https://login.example.org/sw.js";
    t.emit("Target.attachedToTarget", start("service_worker", "old", script), SID);
    await flush();
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    await flush();
    // A new one answers this only once its script has loaded, so it must not be waited for.
    t.hold("Network.enable");
    t.emit("Target.attachedToTarget", start("service_worker", "new", `${script}?2`), SID);
    t.emit("Target.attachedToTarget", start("service_worker", "again", script), SID);
    await flush();
    expect(running(t)).toEqual(["old-session", "new-session"]);
    t.emit("Fetch.requestPaused", request("script", "new", `${script}?2`));
    await flush();
    expect(answers(t, "script")).toEqual([["Fetch.failRequest", undefined]]);
    expect(t.control.networkReceipts().map((r) => r.blockedReason)).toEqual(["service_worker_refused"]);
    // The socket rules hold before one that needs no script runs.
    await t.release();
    expect(running(t)).toEqual(["old-session", "new-session", "again-session"]);
    const rules = t.socketRules().findIndex((m) => m.sessionId === "again-session");
    expect(rules).toBeGreaterThanOrEqual(0);
  });

  test("a session that guards no requests leaves the browser's own session alone", async () => {
    const t = await fakeControl({ vault: new SecretVault(), stripResourceTypes: ["image"] });
    t.emit("Target.attachedToTarget", start("shared_worker", "worker"), SID);
    await flush();
    expect(onBrowser(t)).toEqual([]);
    expect(running(t)).toEqual(["worker-session"]);
  });
});

describe("a tab that a page opens", () => {
  type Control = Awaited<ReturnType<typeof fakeControl>>;
  const tab = (targetId: string, waitingForDebugger = true) => ({
    sessionId: `${targetId}-session`,
    waitingForDebugger,
    targetInfo: { type: "page", targetId, url: "", openerId: "main", browserContextId: "context" },
  });
  const sentTo = (t: Control, sessionId: string) =>
    t.sent.filter((m) => m.sessionId === sessionId).map((m) => m.method);
  const running = (t: Control) => sentTo(t, "popup-session").includes("Runtime.runIfWaitingForDebugger");
  const guarded = async (mode: string) => {
    const t = await fakeControl(
      mode === "secret" ? { vault: vaultWithSecret() } : mode === "read-only" ? { readOnly: true } : {},
    );
    if (mode === "request hook") await t.control.setRequestHook(async () => ({ kind: "block" as const }));
    return t;
  };

  for (const mode of ["secret", "read-only", "request hook"]) {
    test(`${mode}: it runs only once its pauses, sockets, frames and workers are held, whatever else is unanswered`, async () => {
      const t = await guarded(mode);
      // Chrome answers these only when the tab runs.
      for (const method of ["Page.enable", "Network.enable", "Network.setBypassServiceWorker"])
        t.hold(method);
      const rules = ["Fetch.enable", "Target.setAutoAttach"];
      if (mode !== "request hook") rules.push("Network.emulateNetworkConditionsByRule");
      for (const last of rules) {
        const fresh = await guarded(mode);
        fresh.hold(last);
        fresh.emit("Target.attachedToTarget", tab("popup"));
        await flush();
        expect([last, sentTo(fresh, "popup-session").includes(last), running(fresh)]).toEqual([
          last,
          true,
          false,
        ]);
        await fresh.release();
        expect([last, running(fresh)]).toEqual([last, true]);
      }
      t.emit("Target.attachedToTarget", tab("popup"));
      await flush();
      expect(running(t)).toBe(true);
      expect(sentTo(t, "popup-session").at(-1)).toBe("Runtime.runIfWaitingForDebugger");

      t.emit(
        "Fetch.requestPaused",
        {
          requestId: "first",
          resourceType: "XHR",
          request: { url: "https://1.1.1.1/", method: "POST", headers: {}, postData: "p=hunter2-secret" },
        },
        "popup-session",
      );
      await flush();
      expect(
        t.sent.filter((m) => m.params?.requestId === "first").map((m) => [m.method, m.sessionId]),
      ).toEqual([["Fetch.failRequest", "popup-session"]]);
    });

    test(`${mode}: one that cannot be put under the rules is closed, and the receipt says so`, async () => {
      for (const rule of ["Fetch.enable", "Target.setAutoAttach"]) {
        const t = await guarded(mode);
        t.fail(rule, "popup-session");
        t.emit("Target.attachedToTarget", tab("popup"));
        await flush(10);
        expect([rule, running(t)]).toEqual([rule, false]);
        expect(t.of("Target.closeTarget").map((m) => m.params?.targetId)).toEqual(["popup"]);
        expect(t.control.networkReceipts().map((r) => r.blockedReason)).toEqual(["new_tab_closed"]);
      }
    });
  }

  test("one that closes itself first is no failure", async () => {
    const t = await guarded("secret");
    t.ignore("popup-session");
    t.emit("Target.attachedToTarget", tab("popup"));
    await flush();
    t.emit("Target.detachedFromTarget", { sessionId: "popup-session" });
    await flush();
    expect(t.of("Target.closeTarget")).toEqual([]);
    expect(t.control.networkReceipts()).toEqual([]);
    await t.control.ensureSecretGuardsArmed();
  });

  test("the lease's own tab is not taken on twice, and another lease's is let go", async () => {
    const t = await guarded("secret");
    const own = { ...tab("main", false), sessionId: "again" };
    const foreign = tab("elsewhere");
    t.emit("Target.attachedToTarget", own);
    t.emit("Target.attachedToTarget", {
      ...foreign,
      targetInfo: { ...foreign.targetInfo, browserContextId: "other" },
    });
    await flush();
    expect(t.of("Target.detachFromTarget").map((m) => m.params?.sessionId)).toEqual([
      "again",
      "elsewhere-session",
    ]);
    expect(sentTo(t, "again")).toEqual([]);
    expect(sentTo(t, "elsewhere-session")).toEqual(["Runtime.runIfWaitingForDebugger"]);
  });

  test("without a guard it gets its look and is let go; a guard added later covers it", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault, stripResourceTypes: ["image"] });
    t.emit("Target.attachedToTarget", tab("popup"));
    await flush();
    expect(running(t)).toBe(true);
    expect(sentTo(t, "popup-session")).not.toContain("Network.emulateNetworkConditionsByRule");
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    await t.control.ensureSecretGuardsArmed();
    expect(t.requestStageEnables().map((m) => m.sessionId)).toContain("popup-session");
    expect(t.socketRules().map((m) => m.sessionId)).toContain("popup-session");
  });

  test("a late guard closes a popup that has loaded no page of its own, whatever its address says, and no other", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault, stripResourceTypes: ["image"] });
    const navigated = (id: string, url: string) =>
      t.emit("Page.frameNavigated", { frame: { id, url } }, `${id}-session`);
    // The first has written its own address with history.replaceState, which Chrome does not report as a load.
    for (const id of ["disguised", "blank", "loaded", "returned"]) {
      t.popups.set(id, id === "blank" ? "about:blank" : `https://login.example.org/${id}`);
      t.emit("Target.attachedToTarget", tab(id));
      await flush();
      navigated(id, "about:blank");
    }
    navigated("loaded", "https://login.example.org/loaded");
    navigated("returned", "https://login.example.org/returned");
    navigated("returned", "about:blank");
    // Chrome no longer says who opened them once that page is gone.
    t.openerLeft();
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    await t.control.ensureSecretGuardsArmed();
    const closed = () => t.of("Target.closeTarget").map((m) => m.params?.targetId);
    expect(closed()).toEqual(["disguised", "blank"]);
    expect(t.control.networkReceipts().map((r) => r.blockedReason)).toEqual([
      "new_tab_closed",
      "new_tab_closed",
    ]);
    // One that opens from now on sends through a connection under the browser's rules.
    t.popups.set("later", "about:blank");
    t.emit("Target.attachedToTarget", tab("later"));
    await flush();
    vault.register("SECOND", "correct-horse", SECRET_OPTIONS);
    await t.control.ensureSecretGuardsArmed();
    expect(closed()).toHaveLength(2);
  });

  test("a late guard holds though the active tab has closed itself", async () => {
    const vault = new SecretVault();
    const t = await fakeControl({ vault });
    t.fail("Fetch.enable", SID);
    t.emit("Target.detachedFromTarget", { sessionId: SID });
    vault.register("PASSWORD", "hunter2-secret", SECRET_OPTIONS);
    await t.control.ensureSecretGuardsArmed();
  });

  test("a filter decides once on a dedicated worker's request, to which Chrome gives no id", async () => {
    const t = await fakeControl({});
    const asked: string[] = [];
    await t.control.setRequestHook(async (request) => {
      asked.push(new URL(request.url).pathname);
      return request.url.endsWith("/marked")
        ? { kind: "setHeaders", headers: { "x-mark": "1" } }
        : { kind: "continue" };
    });
    let n = 0;
    const paused = async (
      path: string,
      sessionId?: string,
      body = "a",
      headers: Record<string, string> = {},
    ) => {
      const request = {
        url: `https://1.1.1.1${path}`,
        method: "POST",
        headers,
        hasPostData: true,
        postData: body,
      };
      t.emit(
        "Fetch.requestPaused",
        { requestId: `r${n++}`, frameId: "main", resourceType: "XHR", request },
        sessionId,
      );
      await flush();
    };
    await paused("/work", SID);
    await paused("/work");
    expect(asked).toEqual(["/work"]);
    // One answer is for one request, and only for one that is the same in all that was known.
    await paused("/work");
    expect(asked).toEqual(["/work", "/work"]);
    await paused("/work", SID);
    await paused("/work", undefined, "b");
    await paused("/work", undefined, "a", { "x-d": "other" });
    expect(asked).toHaveLength(5);
    // It goes on as the filter changed it.
    asked.length = 0;
    await paused("/marked", SID, "a", { Accept: "*/*" });
    await paused("/marked", undefined, "a", { accept: "*/*", "X-Mark": "1" });
    expect(asked).toEqual(["/marked"]);
  });

  describe("an answer to a request without an id", () => {
    /** Counts what the filter is asked; `pause` is one request, on the tab when given its session. */
    const filtered = async (options: Parameters<typeof fakeControl>[0], headers?: Record<string, string>) => {
      const t = await fakeControl(options);
      const asked: string[] = [];
      await t.control.setRequestHook(async ({ resourceType }) => {
        asked.push(resourceType);
        return headers ? { kind: "setHeaders", headers } : { kind: "continue" };
      });
      let n = 0;
      const pause = async (sessionId?: string, change: Record<string, unknown> = {}, sent = {}) => {
        const request = { url: "https://1.1.1.1/", method: "POST", headers: sent, postData: "x" };
        const params = { requestId: `r${n++}`, frameId: "main", resourceType: "XHR", request, ...change };
        t.emit("Fetch.requestPaused", params, sessionId);
        await flush();
      };
      return { t, asked, pause };
    };

    test("is not for one of another type or another frame", async () => {
      const { asked, pause } = await filtered({});
      await pause(SID);
      await pause(undefined, { resourceType: "Ping" });
      await pause(undefined, { frameId: "another" });
      expect(asked).toHaveLength(3);
      await pause();
      expect(asked).toHaveLength(3);
    });

    test("goes when Chrome says that the request had ended", async () => {
      const { t, asked, pause } = await filtered({});
      t.fail("Fetch.continueRequest", SID);
      await pause(SID);
      await pause();
      expect(asked).toHaveLength(2);
    });

    test("is not used up by a response", async () => {
      const { t, asked, pause } = await filtered({ followOffsiteRedirects: false });
      for (let i = 0; i < 3; i++) await pause(SID);
      await pause();
      await pause(undefined, { requestId: "response", responseStatusCode: 200 });
      await pause();
      await pause(undefined, { requestId: "failure", responseErrorReason: "Failed" });
      await pause();
      expect(asked).toHaveLength(3);
      const answers = t.sent.filter((m) => m.params?.requestId === "response");
      expect(answers.map((m) => m.method)).toEqual(["Fetch.continueResponse"]);
    });

    test("holds for headers the filter set with spaces around them, which Chrome leaves out", async () => {
      const { t, asked, pause } = await filtered(
        {},
        { "x-mark": " a  b ", "x-tab": "\tc\t", "x-none": "  " },
      );
      await pause(SID);
      const sent = t.of("Fetch.continueRequest").at(-1)?.params?.headers as Array<{
        name: string;
        value: string;
      }>;
      const seen = Object.fromEntries(sent.map(({ name, value }) => [name, value]));
      expect(seen).toEqual({ "x-mark": "a  b", "x-tab": "c", "x-none": "" });
      await pause(undefined, {}, seen);
      expect(asked).toHaveLength(1);
    });
  });

  test("what a closing tab had not been allowed to send is checked on the browser's own session", async () => {
    const t = await fakeControl({});
    const decide: Array<(decision: { kind: "continue" }) => void> = [];
    await t.control.setRequestHook(async (request) => {
      if (request.url.endsWith("/refused")) return { kind: "block" };
      return new Promise((resolve) => {
        decide.push(resolve);
      });
    });
    const paused = (requestId: string, networkId: string, path: string, sessionId?: string) =>
      t.emit(
        "Fetch.requestPaused",
        {
          requestId,
          networkId,
          frameId: "main",
          resourceType: "XHR",
          request: { url: `https://1.1.1.1${path}`, method: "GET", headers: {} },
        },
        sessionId,
      );
    const answers = (requestId: string) =>
      t.sent.filter((m) => m.params?.requestId === requestId).map((m) => [m.method, m.sessionId]);
    // Still undecided when its tab closed: Chrome lets it go on to the browser's own session.
    paused("undecided", "n1", "/refused-later", SID);
    await flush();
    paused("after", "n1", "/refused");
    await flush();
    expect(answers("after")).toEqual([["Fetch.failRequest", undefined]]);
    // One that was allowed is not asked about again.
    paused("allowed", "n2", "/fine", SID);
    await flush();
    decide.at(-1)?.({ kind: "continue" });
    await flush();
    const asked = decide.length;
    paused("again", "n2", "/fine");
    await flush();
    expect([answers("allowed"), answers("again"), decide.length]).toEqual([
      [["Fetch.continueRequest", SID]],
      [["Fetch.continueRequest", undefined]],
      asked,
    ]);
    // A redirect repeats the id. Undecided when its tab closes, it is no more allowed than any other.
    paused("redirected", "n2", "/elsewhere", SID);
    await flush();
    paused("let go", "n2", "/refused");
    await flush();
    expect(answers("let go")).toEqual([["Fetch.failRequest", undefined]]);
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
