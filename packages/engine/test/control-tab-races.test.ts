// SPDX-License-Identifier: Apache-2.0
import { describe, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { FakeChrome, tick, until } from "./fake-chrome.ts";

const URL_A = "https://93.184.215.14/a";
const LOCAL_URL = "http://localhost:8080/a";

/** A lease with the tabs A (in front), B and C. */
async function threeTabs(refused: readonly string[] = []) {
  const chrome = new FakeChrome({
    "Target.getTargets": {
      targetInfos: ["A", "B", "C"].map((targetId) => ({
        ...{ targetId, type: "page", url: "", title: "", browserContextId: "ctx" },
      })),
    },
    "Target.getTargetInfo": ({ params, sessionId = "" }) => {
      const targetId = params.targetId ?? sessionId.replace("sess-", "");
      if (!["A", "B", "C"].includes(targetId)) throw new Error(`No target ${targetId}`);
      return { targetInfo: { targetId, type: "page", url: "", title: "", browserContextId: "ctx" } };
    },
    "Target.attachToTarget": ({ params }) => ({ sessionId: `sess-${params.targetId}` }),
    "Target.activateTarget": ({ params }) => {
      if (refused.includes(params.targetId)) throw new Error(`No target ${params.targetId}`);
      return {};
    },
    "Page.navigate": ({ sessionId }) => ({ frameId: `nav-frame-${sessionId}` }),
  });
  chrome.page = () => "https://93.184.215.14/a";
  const control = await chrome.control({
    egressPolicy: {
      ...{ allowPublicInternet: true, followOffsiteRedirects: true },
      allowLoopbackOrigins: ["http://localhost:8080"],
    },
  });
  const changes: string[] = [];
  control.targets.onSwitch(() => changes.push(control.sessionId));
  return {
    chrome,
    control,
    changes,
    inFront: async () => (await control.listTabs()).find((tab) => tab.active)?.targetId,
    activations: () => chrome.of("Target.activateTarget").map(({ params }) => params.targetId),
    /** The session the next navigation goes to. */
    async navigatedSession() {
      await control.navigate(URL_A, { waitUntil: "commit" });
      return chrome.of("Page.navigate").at(-1)?.sessionId;
    },
    document: (sessionId: string, status: number) =>
      chrome.request(`r-${sessionId}-${status}`, URL_A, { type: "Document", status, sessionId }).all(),
  };
}

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "switched",
    (error: Error) => error.message,
  );

describe("tabs that change while something is going on", () => {
  test("each tab keeps the status of its own document, and page code runs in the frame of the one in front", async () => {
    const { chrome, control, document } = await threeTabs();
    document("sess-A", 200);
    expect(control.documentStatus).toBe(200);
    await control.switchTab("B");
    expect(control.documentStatus).toBeUndefined();

    document("sess-A", 503);
    chrome.say("Page.frameNavigated", { frame: { id: "late-frame-A", url: URL_A } }, "sess-A");
    expect(control.documentStatus).toBeUndefined();
    document("sess-B", 201);
    expect(control.documentStatus).toBe(201);

    await control.queryText("title");
    const worlds = chrome.of("Page.createIsolatedWorld").filter(({ sessionId }) => sessionId === "sess-B");
    expect(worlds.map(({ params }) => params.frameId)).toEqual(["frame-sess-B"]);
    await control.close();
  });

  test("a navigation finishes on the tab it started on when another tab comes to the front", async () => {
    const { chrome, control, document } = await threeTabs();
    chrome.hold("Page.navigate");
    const going = control.navigate(URL_A);
    await chrome.heldBack("Page.navigate");
    await control.switchTab("B");
    document("sess-B", 202);
    document("sess-A", 200);
    await chrome.releaseAll("Page.navigate");
    chrome.say("Page.loadEventFired", {}, "sess-A");
    const { receipt, status } = await going;

    expect(receipt.outcome).toBe("ok");
    expect(status).toBe(200);
    expect(chrome.of("Page.navigate").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
    expect(control.documentStatus).toBe(202);
    await control.queryText("title");
    const worlds = chrome.of("Page.createIsolatedWorld").filter(({ sessionId }) => sessionId === "sess-B");
    expect(worlds.map(({ params }) => params.frameId)).toEqual(["frame-sess-B"]);
    await control.close();
  });

  test("a tab that comes to the front while an address is checked is not navigated", async () => {
    const { chrome, control } = await threeTabs();
    const answer = Promise.withResolvers<{ address: string; family: number }[]>();
    const lookup = spyOn(dns, "lookup").mockImplementation((() => answer.promise) as never);
    try {
      const going = control.navigate(LOCAL_URL, { waitUntil: "commit" });
      while (!lookup.mock.calls.length) await tick();
      await control.switchTab("B");
      answer.resolve([{ address: "127.0.0.1", family: 4 }]);
      await going;
      expect(chrome.of("Page.navigate").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
      expect(control.sessionId).toBe("sess-B");
    } finally {
      lookup.mockRestore();
    }
    await control.close();
  });

  test("a navigation that is called off stops its own tab only", async () => {
    const { chrome, control, changes } = await threeTabs();
    const abort = new AbortController();
    chrome.hold("Page.navigate");
    const going = control.navigate(URL_A, { signal: abort.signal });
    await chrome.heldBack("Page.navigate");
    chrome.hold("Target.attachToTarget");
    const switching = control.switchTab("B");
    await chrome.heldBack("Target.attachToTarget");
    abort.abort();
    const { receipt } = await going;
    await chrome.releaseAll("Target.attachToTarget");
    await switching;

    expect(receipt.outcome).toBe("action_unknown_after_dispatch");
    expect(receipt.detail).toStartWith("navigation_aborted");
    expect(chrome.of("Page.stopLoading").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
    expect(changes).toEqual(["sess-B"]);
    await control.close();
  });

  test("of two switches at once the last one asked for wins, whichever is ready first", async () => {
    const { chrome, control, activations, inFront } = await threeTabs();
    chrome.hold("Target.attachToTarget");
    const toB = control.switchTab("B");
    await chrome.heldBack("Target.attachToTarget");
    const toC = control.switchTab("C");
    await chrome.heldBack("Target.attachToTarget", 2);
    await chrome.release("Target.attachToTarget", true);
    await toC;
    await chrome.release("Target.attachToTarget");
    expect((await toB).active).toBe(false);
    expect(control.sessionId).toBe("sess-C");
    expect(await inFront()).toBe("C");
    // Chrome's focus agrees: B was never brought to the front.
    expect(activations()).toEqual(["C"]);
    await control.close();
  });

  test("a switch waits for the one Chrome is busy with", async () => {
    const { chrome, control, activations, changes, inFront, navigatedSession } = await threeTabs();
    chrome.hold("Target.activateTarget");
    const toB = control.switchTab("B");
    await chrome.heldBack("Target.activateTarget");
    const toC = control.switchTab("C");
    await tick();
    await tick();
    expect(activations()).toEqual(["B"]);
    await chrome.releaseAll("Target.activateTarget");
    await Promise.all([toB, toC]);
    expect(activations()).toEqual(["B", "C"]);
    expect(changes).toEqual(["sess-B", "sess-C"]);
    expect(await inFront()).toBe("C");
    expect(await navigatedSession()).toBe("sess-C");
    await control.close();
  });

  test("a tab Chrome brought to the front stays there when the next switch is refused", async () => {
    const { chrome, control, changes, inFront, navigatedSession } = await threeTabs(["C"]);
    chrome.hold("Target.activateTarget");
    const toB = control.switchTab("B");
    await chrome.heldBack("Target.activateTarget");
    const toC = outcome(control.switchTab("C"));
    const missing = outcome(control.switchTab("nonexistent"));
    expect(await missing).toContain("no tab nonexistent");
    await chrome.releaseAll("Target.activateTarget");
    expect((await toB).active).toBe(true);
    await toC;
    expect(changes).toEqual(["sess-B"]);
    expect(await inFront()).toBe("B");
    expect(await navigatedSession()).toBe("sess-B");
    await control.close();
  });

  for (const [name, isDetached, refused, expected] of [
    ["refused and its tab is gone", true, ["B"], /No target B/],
    ["refused", false, ["B"], /No target B/],
    ["accepted after its tab was gone", true, [], /detached before activation/],
  ] as const)
    test(`a switch that is ${name} leaves the tab before it in front`, async () => {
      const { chrome, control, changes, inFront, navigatedSession } = await threeTabs(refused);
      chrome.hold("Target.activateTarget");
      const toB = outcome(control.switchTab("B"));
      await chrome.heldBack("Target.activateTarget");
      if (isDetached) chrome.say("Target.detachedFromTarget", { sessionId: "sess-B", targetId: "B" });
      await chrome.releaseAll("Target.activateTarget");
      expect(await toB).toMatch(expected);
      expect(await inFront()).toBe("A");
      expect(changes).toEqual([]);
      expect(await navigatedSession()).toBe("sess-A");
      await control.close();
    });

  test("nothing is navigated or brought to the front once the session closed", async () => {
    const { chrome, control, changes, activations } = await threeTabs();
    const answer = Promise.withResolvers<{ address: string; family: number }[]>();
    const lookup = spyOn(dns, "lookup").mockImplementation((() => answer.promise) as never);
    chrome.hold("Target.attachToTarget");
    try {
      const going = control.navigate(LOCAL_URL);
      while (!lookup.mock.calls.length) await tick();
      const switching = outcome(control.switchTab("B"));
      await chrome.heldBack("Target.attachToTarget");
      await control.close();
      answer.resolve([{ address: "127.0.0.1", family: 4 }]);
      await chrome.releaseAll("Target.attachToTarget");
      expect((await going).receipt.detail).toBe("control_closed_before_dispatch");
      expect(await switching).toMatch(/closed/);
    } finally {
      lookup.mockRestore();
    }
    expect(chrome.of("Page.navigate")).toEqual([]);
    expect(activations()).toEqual([]);
    expect(changes).toEqual([]);
    expect(control.isClosed).toBe(true);
  });

  test("the frames of a tab in the back are not those of the one in front", async () => {
    const { chrome, control } = await threeTabs();
    const targetInfo = { targetId: "ad", type: "iframe", url: "https://ads.test/", title: "" };
    chrome.say("Target.attachedToTarget", { sessionId: "sess-ad", targetInfo }, "sess-A");
    await tick();
    const shown = async () => (await control.targets.listFrames()).map((frame) => frame.url);
    expect(await shown()).toEqual(["https://ads.test/"]);
    await control.switchTab("B");
    expect(await shown()).toEqual([]);
    await control.switchTab("A");
    expect(await shown()).toEqual(["https://ads.test/"]);
  });

  test("a page that asks whether to leave is left, and every other question is answered no", async () => {
    const { chrome, control } = await threeTabs();
    for (const [i, type] of ["beforeunload", "confirm"].entries()) {
      chrome.say("Page.javascriptDialogOpening", { type, message: "Sure?", url: URL_A }, "sess-A");
      await until(() => control.dialogs.answered.total === i + 1, "an answer");
    }
    const answers = chrome.of("Page.handleJavaScriptDialog").map(({ params }) => params.accept);
    expect(answers).toEqual([true, false]);
  });

  test("what a page does after an answer has a later time than the answer, however fast it all goes", async () => {
    const { chrome, control } = await threeTabs();
    const goesOn: number[] = [];
    chrome.answers["Page.handleJavaScriptDialog"] = () => {
      goesOn.push(Date.now());
      return {};
    };
    for (let i = 1; i <= 20; i++) {
      chrome.say("Page.javascriptDialogOpening", { type: "alert", message: "Saved", url: URL_A }, "sess-A");
      await until(() => control.dialogs.answered.total === i, "an answer");
    }
    const told = control.dialogs.answered.toArray().map(({ timestampMs }) => timestampMs);
    expect(told.filter((at, i) => at >= (goesOn[i] ?? 0))).toEqual([]);
  });
});
