// SPDX-License-Identifier: Apache-2.0
// Pages are watched for secrets only once there is one, and then nothing leaves or reaches a page before they are.
import { describe, expect, test } from "bun:test";
import { ignored } from "@belljar/contracts";
import { withPatience } from "../src/cdp.ts";
import { SecretVault } from "../src/egress.ts";
import { FakeChrome, tick, until } from "./fake-chrome.ts";

const SCOPE = { allowedOrigins: ["https://login.example.org"] };
const register = (vault: SecretVault, name = "PASSWORD", value = "hunter2-secret") =>
  vault.register(name, value, SCOPE);
const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

async function lease({
  vault = new SecretVault(),
  answers = {},
  ...policy
}: {
  vault?: SecretVault;
  answers?: ConstructorParameters<typeof FakeChrome>[0];
  readOnly?: boolean;
  stripResourceTypes?: ["image"];
} = {}) {
  /** What there is besides the first tab, by target id, and what was closed. */
  const others = new Set<string>();
  const closed: string[] = [];
  const tab = (targetId: string) => ({
    ...{ targetId, type: "page", url: "", title: "", browserContextId: "ctx" },
  });
  const attached = (sessionId: string, targetInfo: object, waitingForDebugger: boolean) =>
    chrome.say("Target.attachedToTarget", { sessionId, targetInfo, waitingForDebugger });
  const chrome: FakeChrome = new FakeChrome({
    // It attaches to every tab there is when it is told to hold new ones.
    "Target.setAutoAttach": ({ sessionId }) => {
      if (!sessionId) attached("again", tab("A"), false);
      return {};
    },
    "Target.getTargets": () => ({ targetInfos: ["A", ...others].map(tab) }),
    "Target.getTargetInfo": ({ params, sessionId }) => {
      const targetId = params.targetId ?? sessionId?.replace("sess-", "");
      if (closed.includes(targetId)) throw new Error("No target");
      return { targetInfo: tab(targetId) };
    },
    "Target.closeTarget": ({ params }) => {
      others.delete(params.targetId);
      closed.push(params.targetId);
      return {};
    },
    ...answers,
  });
  chrome.page = () => 42;
  const control = await chrome.control({
    secretVault: vault,
    egressPolicy: { allowPublicInternet: true, followOffsiteRedirects: true, ...policy },
  });
  await tick();
  const every = (method: string) => chrome.of(method).map(({ sessionId }) => sessionId);
  return {
    ...{ chrome, control, vault, closed },
    /** Whom Chrome was asked to pause every request for. Undefined is the whole browser. */
    paused: () =>
      chrome
        .of("Fetch.enable")
        .filter(({ params }) => JSON.stringify(params).includes('"http://*"'))
        .map(({ sessionId }) => sessionId),
    withoutSockets: () => every("Network.emulateNetworkConditionsByRule"),
    running: () => every("Runtime.runIfWaitingForDebugger"),
    reasons: () => control.networkReceipts().map(({ blockedReason }) => blockedReason),
    attached,
    async frame(sessionId: string, targetId: string) {
      const targetInfo = { type: "iframe", targetId, url: "" };
      chrome.say("Target.attachedToTarget", { sessionId, targetInfo }, "sess-A");
      await settle();
    },
    /** A worker or a tab that starts, and waits. Its session is `sess-<id>`. */
    async start(type: string, id: string, { url = `https://${id}.test/`, openerId = "A" } = {}) {
      if (type === "page") others.add(id);
      attached(`sess-${id}`, { ...tab(id), type, url, ...(type === "page" ? { openerId } : {}) }, true);
      await settle();
    },
    /** Ends one. Chrome says no more about it. */
    async end(sessionId: string) {
      others.delete(sessionId.replace("sess-", ""));
      chrome.say("Target.detachedFromTarget", { sessionId });
      await settle();
    },
    async verdict(requestId: string, frameId: string, url = "https://1.1.1.1/", headers = {}) {
      const request = { url, method: "POST", headers, postData: "p=hunter2-secret" };
      chrome.say("Fetch.requestPaused", { requestId, frameId, resourceType: "XHR", request });
      await settle();
      return chrome.asked.find(({ params }) => params.requestId === requestId)?.method;
    },
  };
}

describe("a session without secrets", () => {
  test("pauses nothing, and may stop Chrome's reports", async () => {
    const { chrome, control, withoutSockets, start, running } = await lease();
    await start("shared_worker", "worker");
    expect(running()).toEqual(["sess-worker"]);
    expect([chrome.of("Fetch.enable"), withoutSockets()]).toEqual([[], []]);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
  });

  test("still leaves out the resource types nobody wants", async () => {
    const { chrome, withoutSockets } = await lease({ stripResourceTypes: ["image"] });
    expect(chrome.of("Fetch.enable").map(({ sessionId }) => sessionId)).toEqual([undefined]);
    expect(withoutSockets()).toEqual([]);
  });
});

for (const [name, options] of [
  ["a secret from the start", () => ({ vault: withSecret() })],
  ["read-only access and no secret", () => ({ readOnly: true })],
] as const)
  test(`${name}: every request pauses, no socket opens, and the reports stay on`, async () => {
    const { chrome, control, paused, withoutSockets } = await lease(options());
    expect(paused()).toEqual([undefined]);
    expect(withoutSockets()).toEqual(["sess-A"]);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable")).toEqual([]);
  });
function withSecret() {
  const vault = new SecretVault();
  register(vault);
  return vault;
}

describe("a secret that comes later", () => {
  test("no command and no code reaches a page before every page and frame is watched", async () => {
    const { chrome, control, vault, paused, withoutSockets, frame } = await lease();
    await frame("child-1", "frame-1");
    await control.send("Network.disable");
    chrome.hold("Fetch.enable");

    register(vault);
    const reloading = control.send("Page.reload");
    const evaluating = control.evaluateIsolated<number>("40 + 2");
    const inFrame = control.evaluateIsolated<number>("40 + 2", 1);
    await settle();
    expect(paused()).toEqual([undefined]);
    expect(chrome.of("Page.reload")).toEqual([]);
    expect(chrome.of("Runtime.evaluate")).toEqual([]);

    await chrome.releaseAll("Fetch.enable");
    await reloading;
    expect(await evaluating).toBe(42);
    expect(await inFrame).toBe(42);
    // Both made new connections, which follow the browser's pause.
    for (const sessionId of ["sess-A", "child-1"]) {
      const own = chrome.asked.filter((asked) => asked.sessionId === sessionId).map(({ method }) => method);
      const renewed = own.indexOf("Fetch.enable");
      expect(own.slice(renewed, renewed + 2)).toEqual(["Fetch.enable", "Fetch.disable"]);
    }
    // Chrome reports requests again, and sockets are refused.
    expect(chrome.of("Network.enable").length).toBeGreaterThan(1);
    expect(withoutSockets()).toEqual(["sess-A", "child-1"]);
  });

  test("a page that could not be told is told again before the next command, and until then gets none", async () => {
    let isBroken = true;
    const answers = {
      "Fetch.enable": () => {
        if (isBroken) throw new Error("not now");
        return {};
      },
    };
    const { chrome, control, vault } = await lease({ answers });
    register(vault);
    await expect(control.send("Page.reload")).rejects.toThrow("not now");
    expect(chrome.of("Page.reload")).toEqual([]);
    isBroken = false;
    await control.send("Page.reload");
    expect(chrome.of("Page.reload")).toHaveLength(1);
  });

  test("another secret changes which sockets may open, and nothing else is sent twice", async () => {
    const { vault, paused, withoutSockets } = await lease();
    register(vault, "A", "value-aaaaaa");
    await tick();
    vault.register("B", "value-bbbbbb", { allowedOrigins: ["https://other.example.org"] });
    await tick();
    expect(paused()).toHaveLength(1);
    expect(withoutSockets()).toHaveLength(2);
  });

  test("a hook and a secret together pause each request once", async () => {
    const { chrome, control, vault } = await lease();
    await control.setRequestHook(async () => ({ kind: "continue" }));
    register(vault);
    await tick();
    const onBrowser = chrome.of("Fetch.enable").filter(({ sessionId }) => sessionId === undefined);
    const { patterns } = onBrowser.at(-1)?.params ?? {};
    expect(JSON.stringify(patterns).match(/"https:\/\/\*"/g)).toHaveLength(1);
  });

  test("sockets are refused again after the reports were off in between", async () => {
    const { chrome, control, vault, withoutSockets } = await lease();
    register(vault);
    await control.guarded();
    vault.delete("PASSWORD");
    await control.targets.tell(control.targets.active);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable")).toHaveLength(1);
    register(vault);
    await control.guarded();
    expect(withoutSockets().length).toBeGreaterThan(1);
    const rules = chrome.of("Network.emulateNetworkConditionsByRule").at(-1)?.params.matchedNetworkConditions;
    expect(rules.length).toBeGreaterThan(0);
  });

  test("a frame that cannot be told stays paused", async () => {
    const answers = {
      "Network.emulateNetworkConditionsByRule": ({ sessionId }: { sessionId?: string }) => {
        if (sessionId === "child-1") throw new Error("no");
        return {};
      },
    };
    const { frame, running } = await lease({ vault: withSecret(), answers });
    await frame("child-1", "frame-1");
    await frame("child-2", "frame-2");
    expect(running()).toEqual(["child-2"]);
  });

  test("a frame that ends before it answers does not hold the others up", async () => {
    const { chrome, control, vault, frame, end } = await lease();
    await frame("child-1", "frame-1");
    // Chrome never answers what it was sent before it ended.
    chrome.answers["Fetch.disable"] = ({ sessionId }) =>
      sessionId === "child-1" ? new Promise<object>(() => {}) : {};
    register(vault);
    const watched = control.guarded().then(() => "watched");
    await settle();
    await end("child-1");
    expect(await Promise.race([watched, Bun.sleep(1_000).then(() => "still waiting")])).toBe("watched");
  });

  // Chrome answers a tab only once its navigation has ended, and renews only what has arrived.
  test("a page that was on its way when the pause began has new connections too before the secret counts", async () => {
    const { chrome, control, vault } = await lease();
    chrome.hold("Runtime.evaluate");
    register(vault);
    const guarding = control.guarded();
    await chrome.heldBack("Runtime.evaluate");
    const before = chrome.of("Fetch.disable").length;
    await chrome.releaseAll("Runtime.evaluate");
    await guarding;
    expect(chrome.of("Fetch.disable").length).toBe(before + 1);
  });

  for (const [stuck, sessionId] of Object.entries({ page: "sess-A", frame: "child-1" }))
    test(`does not count while a ${stuck} is stuck, and goto still leads away from it`, async () => {
      const { chrome, control, vault, frame } = await lease();
      await frame("child-1", "frame-1");
      const { promise: ended, resolve: end } = Promise.withResolvers<void>();
      chrome.answers["Runtime.evaluate"] = async (asked) => {
        if (asked.sessionId === sessionId) await ended;
        return {};
      };
      chrome.answers["Runtime.terminateExecution"] = (asked) => {
        if (asked.sessionId === sessionId) end();
        return {};
      };
      await withPatience(40, async () => {
        register(vault);
        await expect(control.guarded()).rejects.toThrow("not responding");
        control.navigate("https://1.1.1.1/").catch(ignored("test: goto"));
        await until(() => chrome.of("Page.navigate").length > 0, "Page.navigate");
      });
      await control.close();
    });

  test("holds though the tab in front has closed itself", async () => {
    const answers = {
      "Fetch.disable": () => {
        throw new Error("Session with given id not found");
      },
    };
    const { control, vault, end } = await lease({ answers });
    await end("sess-A");
    register(vault);
    await control.guarded();
  });

  test("a closed session sends nothing more", async () => {
    const { chrome, control, vault } = await lease();
    await control.close();
    const before = chrome.asked.length;
    register(vault);
    await tick();
    expect(chrome.asked.length).toBe(before);
  });
});

describe("shared and service workers", () => {
  test("one waits until its sockets are refused, and what it sends pauses, also after it has ended", async () => {
    const { chrome, start, end, running, verdict } = await lease({ vault: withSecret() });
    chrome.hold("Network.emulateNetworkConditionsByRule");
    await start("shared_worker", "worker");
    expect(running()).toEqual([]);
    await chrome.releaseAll("Network.emulateNetworkConditionsByRule");
    await settle();
    expect(running()).toEqual(["sess-worker"]);
    expect(await verdict("first", "worker")).toBe("Fetch.failRequest");
    await end("sess-worker");
    expect(await verdict("last", "worker")).toBe("Fetch.failRequest");
  });

  for (const late of ["secret", "request hook"])
    test(`a late ${late} counts only once every worker from before it is gone, and the receipts say so`, async () => {
      const { chrome, control, vault, start, closed, reasons } = await lease();
      await start("shared_worker", "running");
      await start("service_worker", "service");
      await start("service_worker", "chromes", { url: "chrome-extension://abc/worker.js" });
      chrome.hold("Fetch.enable");
      chrome.hold("Target.closeTarget");
      let isGuarded = false;
      if (late === "secret") register(vault);
      const guarding = (
        late === "secret" ? control.guarded() : control.setRequestHook(async () => ({ kind: "continue" }))
      ).then(() => {
        isGuarded = true;
      });
      await settle();
      // Chrome reports this one before it says that it pauses requests, so it may have begun first.
      await start("shared_worker", "starting");
      await chrome.releaseAll("Fetch.enable");
      await settle();
      expect(isGuarded).toBe(false);
      await chrome.releaseAll("Target.closeTarget");
      await guarding;
      expect(closed).toEqual(["running", "service", "starting"]);
      expect(reasons()).toEqual(["shared_worker_closed", "service_worker_closed", "shared_worker_closed"]);

      // One that starts from now on is safe, and later guards leave it alone.
      await start("shared_worker", "later");
      register(vault, "SECOND", "correct-horse");
      await control.guarded();
      expect(closed).toHaveLength(3);
    });

  test("a secret does not count while a worker from before it will not close", async () => {
    const { control, vault, start } = await lease({ answers: { "Target.closeTarget": {} } });
    await start("shared_worker", "stubborn");
    register(vault);
    await expect(control.guarded()).rejects.toThrow("did not close");
  }, 10_000);

  test("a new service worker's script is refused, so registering it fails; one that ran before may start again", async () => {
    const { chrome, control, vault, start, running, reasons, verdict, withoutSockets } = await lease();
    const script = "https://login.example.org/sw.js";
    await start("service_worker", "old", { url: script });
    register(vault);
    await control.guarded();
    // A new one answers this only once its script has loaded, so nobody may wait for it.
    chrome.hold("Network.enable");
    await start("service_worker", "new", { url: `${script}?2` });
    await start("service_worker", "again", { url: script });
    expect(running()).toEqual(["sess-old", "sess-new"]);
    // Chrome may say this together with the worker's start.
    const asWorker = { "Service-Worker": "script" };
    expect(await verdict("script", "new", `${script}?2`, asWorker)).toBe("Fetch.failRequest");
    expect(reasons()).toEqual(["service_worker_closed", "service_worker_refused"]);
    await chrome.releaseAll("Network.enable");
    await settle();
    expect(running()).toEqual(["sess-old", "sess-new", "sess-again"]);
    expect(withoutSockets()).toContain("sess-again");
  });
});

describe("a tab that a page opens", () => {
  for (const [name, options] of [
    ["a secret", () => ({ vault: withSecret() })],
    ["read-only access", () => ({ readOnly: true })],
  ] as const) {
    test(`with ${name} it runs only once its sockets, frames and workers are held, whatever else is unanswered`, async () => {
      for (const rule of ["Target.setAutoAttach", "Network.emulateNetworkConditionsByRule"]) {
        const { chrome, start, running, verdict } = await lease(options());
        // Chrome answers these only when the tab runs.
        for (const method of ["Page.enable", "Network.enable", rule]) chrome.hold(method);
        await start("page", "popup");
        expect([rule, running()]).toEqual([rule, []]);
        await chrome.releaseAll(rule);
        await settle();
        expect([rule, running()]).toEqual([rule, ["sess-popup"]]);
        expect(await verdict("first", "popup")).toBe("Fetch.failRequest");
      }
    });

    test(`with ${name} one that does not take the rules is closed, and the receipt says so`, async () => {
      const answers = {
        "Network.emulateNetworkConditionsByRule": ({ sessionId }: { sessionId?: string }) => {
          if (sessionId === "sess-popup") throw new Error("no");
          return {};
        },
      };
      const { start, running, closed, reasons } = await lease({ ...options(), answers });
      await start("page", "popup");
      expect([running(), closed, reasons()]).toEqual([[], ["popup"], ["new_tab_closed"]]);
    });
  }

  test("one that closes itself first is no failure", async () => {
    const { chrome, control, start, end, closed, reasons } = await lease({ vault: withSecret() });
    chrome.hold("Network.emulateNetworkConditionsByRule");
    await start("page", "popup");
    await end("sess-popup");
    expect([closed, reasons()]).toEqual([[], []]);
    await control.guarded();
  });

  test("one that is gone as soon as it is there does not hold up what comes after it", async () => {
    const { chrome, control, vault, attached, closed, reasons } = await lease();
    const popup = { targetId: "brief", type: "page", url: "", browserContextId: "ctx", openerId: "A" };
    // In one breath: nobody has had a turn in between.
    attached("sess-brief", popup, true);
    chrome.say("Target.detachedFromTarget", { sessionId: "sess-brief" });
    chrome.answers["Network.emulateNetworkConditionsByRule"] = ({ sessionId }) => {
      if (sessionId === "sess-brief") throw new Error("Session with given id not found.");
      return {};
    };
    await settle();
    register(vault);
    await control.guarded();
    expect([closed, reasons()]).toEqual([[], []]);
  });

  test("no session starts where Chrome does not hold it", async () => {
    const answers = {
      "Target.setAutoAttach": () => {
        throw new Error("not in this Chrome");
      },
    };
    await expect(lease({ vault: withSecret(), answers })).rejects.toThrow("not in this Chrome");
  });

  test("a tab is not taken on twice, but a driver keeps the session it asked for", async () => {
    const { chrome, start, attached } = await lease({ vault: withSecret() });
    await start("page", "popup");
    for (const targetId of ["A", "popup"])
      attached("drivers", { targetId, type: "page", url: "", browserContextId: "ctx" }, false);
    await settle();
    expect(chrome.of("Target.detachFromTarget").map(({ params }) => params.sessionId)).toEqual(["again"]);
    expect(chrome.asked.filter(({ sessionId }) => /again|drivers/.test(sessionId ?? ""))).toEqual([]);
  });

  test("one from before a secret is watched like any other tab", async () => {
    const { chrome, control, vault, start, running, withoutSockets, closed } = await lease();
    await start("page", "popup");
    expect(running()).toEqual(["sess-popup"]);
    const frame = { id: "popup", url: "https://login.example.org/popup" };
    chrome.say("Page.frameNavigated", { frame }, "sess-popup");
    register(vault);
    await control.guarded();
    expect(withoutSockets()).toEqual(["sess-A", "sess-popup"]);
    expect(closed).toEqual([]);
  });

  // It sends over copies of the opener's connections, and those are still the old ones.
  test("a late secret closes a blank one that opened before its opener had new connections", async () => {
    const { chrome, control, vault, start, closed, reasons } = await lease();
    chrome.hold("Fetch.disable");
    register(vault);
    const guarding = control.guarded();
    await chrome.heldBack("Fetch.disable");
    await start("page", "between");
    await chrome.releaseAll("Fetch.disable");
    await guarding;
    expect([closed, reasons()]).toEqual([["between"], ["new_tab_closed"]]);
  });

  // The page that opened it stands still meanwhile, and Chrome would never let it go on.
  test("a late secret closes one that Chrome still holds only after letting it run", async () => {
    const { chrome, control, vault, start, closed, running } = await lease();
    chrome.hold("Target.setAutoAttach");
    await start("page", "popup");
    register(vault);
    const guarding = control.guarded();
    await settle();
    expect([running(), closed]).toEqual([[], []]);
    await chrome.releaseAll("Target.setAutoAttach");
    await guarding;
    expect([running(), closed]).toEqual([["sess-popup"], ["popup"]]);
  });

  test("a late secret closes one that has loaded no page of its own, whatever its address says", async () => {
    const { chrome, control, vault, start, closed, reasons } = await lease();
    const loads = (id: string, url: string) =>
      chrome.say("Page.frameNavigated", { frame: { id, url } }, `sess-${id}`);
    for (const id of ["blank", "loaded", "returned"]) {
      await start("page", id);
      loads(id, "about:blank");
    }
    loads("loaded", "https://login.example.org/loaded");
    loads("returned", "https://login.example.org/returned");
    loads("returned", "about:blank");
    // Written with history.replaceState, which is no load.
    chrome.say("Page.navigatedWithinDocument", { frameId: "blank", url: "https://a.test/" }, "sess-blank");
    register(vault);
    await control.guarded();
    expect([closed, reasons()]).toEqual([["blank"], ["new_tab_closed"]]);
    // What opens from now on follows the browser's pause from the start.
    await start("page", "later");
    register(vault, "SECOND", "correct-horse");
    await control.guarded();
    expect(closed).toHaveLength(1);
  });
});

test("whoever listens to a vault hears of every secret until they stop", () => {
  const vault = new SecretVault();
  const seen: number[] = [];
  const off = vault.onRegister(() => seen.push(vault.size));
  register(vault, "A", "value-aaaaaa");
  off();
  off();
  register(vault, "B", "value-bbbbbb");
  expect(seen).toEqual([1]);
});
