// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { dispatchHumanInput } from "../src/human-input.ts";
import {
  type ScreencastBridge,
  type ScreencastFrame,
  type ScreencastSink,
  ScreencastSubscriberLimitError,
  SharedScreencast,
} from "../src/screencast-hub.ts";

type Handler = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

function fakeBridge() {
  const calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const handlers = new Set<Handler>();
  const tabListeners = new Set<(previousSessionId: string) => void>();
  const replies: Record<string, () => Promise<Record<string, unknown>>> = {};
  let activeSessionId = "S1";
  const bridge: ScreencastBridge = {
    get sessionId() {
      return activeSessionId;
    },
    onActiveTabChange: (listener) => {
      tabListeners.add(listener);
      return () => tabListeners.delete(listener);
    },
    dispatchGuardedCdp: async <T extends Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      options?: { sessionId?: string },
    ) => {
      calls.push({
        method,
        ...(params ? { params } : {}),
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      });
      if (replies[method]) return (await replies[method]()) as T;
      return (method === "Page.captureScreenshot" ? { data: "snap" } : {}) as T;
    },
    subscribeGuardedEvents: (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  const count = (method: string) => calls.filter((c) => c.method === method).length;
  const emit = (data: string) => {
    for (const h of [...handlers]) h("Page.screencastFrame", { sessionId: 7, data, metadata: {} });
  };
  const switchTab = (nextSessionId: string) => {
    const previous = activeSessionId;
    activeSessionId = nextSessionId;
    for (const listener of [...tabListeners]) listener(previous);
  };
  return { bridge, calls, replies, count, emit, handlers, switchTab };
}

function recordingSink() {
  const chunks: string[] = [];
  let ended = false;
  const sink: ScreencastSink = {
    write: (chunk) => {
      chunks.push(chunk);
    },
    end: () => {
      ended = true;
    },
  };
  return { sink, chunks, ended: () => ended };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("SharedScreencast", () => {
  test("removal ends active and joining viewers before the next frame, without stopping peers", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
    const [active, joining, peer] = [recordingSink(), recordingSink(), recordingSink()] as const;
    try {
      await shared.addSink(peer.sink, 60_000, { tokenId: "peer" });
      await shared.addSink(active.sink, 60_000, { tokenId: "first" });
      fake.emit("before");
      const pending = shared.addSink(joining.sink, 60_000, { tokenId: "first" });
      const before = active.chunks.length;
      const checked: (string | undefined)[] = [];
      shared.removeViewersMatching((meta) => {
        checked.push(meta.tokenId);
        return meta.tokenId === "first";
      });
      expect(checked.sort()).toEqual(["first", "first", "peer"]);
      fake.emit("after");
      const endedBeforeJoin = active.ended();
      const joined = await pending;
      expect(endedBeforeJoin).toBe(true);
      expect(active.chunks).toHaveLength(before);
      expect(joined.isActive()).toBe(false);
      expect(joining.chunks).toEqual([]);
      expect(joining.ended()).toBe(true);
      expect(peer.chunks.at(-1)).toContain("after");
      expect(shared.activeViewers).toBe(1);
    } finally {
      await shared.close();
    }
  });

  test("a delayed initial screenshot cannot replace a live frame for existing or late viewers", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
    const capture = Promise.withResolvers<Record<string, unknown>>();
    fake.replies["Page.captureScreenshot"] = () => capture.promise;
    const viewer = recordingSink();
    const late = recordingSink();
    try {
      await shared.addSink(viewer.sink, 60_000);
      await flush();
      expect(fake.count("Page.captureScreenshot")).toBe(1);
      fake.emit("live");
      capture.resolve({ data: "stale" });
      await flush();
      await shared.addSink(late.sink, 60_000);
      expect(viewer.chunks).toHaveLength(1);
      expect(viewer.chunks[0]).toContain('"data":"live"');
      expect(late.chunks).toEqual(viewer.chunks);
      expect((await shared.frame())?.data).toBe("live");
    } finally {
      await shared.close();
    }
  });

  for (const order of ["one-shot read first", "viewer capture first"] as const)
    test(`a one-shot frame read cannot leave a joining viewer blank (${order})`, async () => {
      const fake = fakeBridge();
      const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
      const captures: Array<PromiseWithResolvers<Record<string, unknown>>> = [];
      fake.replies["Page.captureScreenshot"] = () => {
        const capture = Promise.withResolvers<Record<string, unknown>>();
        captures.push(capture);
        return capture.promise;
      };
      const viewer = recordingSink();
      try {
        await shared.addSink(viewer.sink, 60_000);
        await flush();
        const read = shared.frame();
        await flush();
        const [forViewer, forRead] = captures;
        if (!forViewer || !forRead) throw new Error("both captures should be in flight");
        const [first, second] = order === "one-shot read first" ? [forRead, forViewer] : [forViewer, forRead];
        first.resolve({ data: "first" });
        await flush();
        second.resolve({ data: "second" });
        await flush();
        expect((await read)?.data).toBe("first");
        expect(viewer.chunks).toHaveLength(1);
        expect(viewer.chunks[0]).toContain('"data":"first"');
      } finally {
        await shared.close();
      }
    });

  test("one underlying stream for many subscribers; only the last leaving stops it", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
    const viewer = recordingSink();
    const frames: ScreencastFrame[] = [];

    const [handle, detach] = await Promise.all([
      shared.addSink(viewer.sink, 60_000),
      shared.addFrameListener((frame) => frames.push(frame)),
    ]);
    expect(fake.count("Page.startScreencast")).toBe(1);
    expect(shared.streaming).toBe(true);
    expect(shared.activeViewers).toBe(1);
    expect(shared.activeSubscribers).toBe(2);

    const streamed = () => frames.map((f) => f.data).filter((d) => d !== "snap");
    fake.emit("f1");
    expect(streamed()).toEqual(["f1"]);

    detach();
    detach();
    await flush();
    expect(shared.activeSubscribers).toBe(1);
    expect(fake.count("Page.stopScreencast")).toBe(0);

    fake.emit("f2");
    expect(streamed()).toEqual(["f1"]);
    expect(viewer.chunks.some((c) => c.includes('"data":"f2"'))).toBe(true);
    expect(handle.isActive()).toBe(true);

    handle.remove();
    await flush();
    expect(viewer.ended()).toBe(true);
    expect(shared.activeSubscribers).toBe(0);
    expect(shared.streaming).toBe(false);
    expect(fake.count("Page.stopScreencast")).toBe(1);
    expect(fake.handlers.size).toBe(0);
    await shared.close();
    expect(fake.count("Page.stopScreencast")).toBe(1);
  });
});

describe("SharedScreencast lifecycle", () => {
  test("a restart waits for the previous stop before starting again", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
    const detachFirst = await shared.addFrameListener(() => {});
    let finishStop: () => void = () => {};
    fake.replies["Page.stopScreencast"] = () =>
      new Promise((resolve) => {
        finishStop = () => resolve({});
      });

    detachFirst();
    const reattached = shared.addFrameListener(() => {});
    await flush();
    expect(fake.count("Page.stopScreencast")).toBe(1);
    expect(fake.count("Page.startScreencast")).toBe(1);

    finishStop();
    const detachSecond = await reattached;
    const order = fake.calls.map((c) => c.method).filter((m) => m.endsWith("Screencast"));
    expect(order).toEqual(["Page.startScreencast", "Page.stopScreencast", "Page.startScreencast"]);
    expect(shared.activeSubscribers).toBe(1);

    delete fake.replies["Page.stopScreencast"];
    detachSecond();
    await shared.close();
    expect(fake.count("Page.stopScreencast")).toBe(2);
  });

  test("caps subscribers and refuses after close", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0, maxSubscribers: 1 });
    await shared.addFrameListener(() => {});
    await expect(shared.addFrameListener(() => {})).rejects.toBeInstanceOf(ScreencastSubscriberLimitError);
    await shared.close();
    expect(fake.count("Page.stopScreencast")).toBe(1);
    await expect(shared.addSink(recordingSink().sink, 1_000)).rejects.toThrow("screencast_closed");
  });

  test("tab switch while Page.startScreencast is in flight stops old tab and starts new tab", async () => {
    const fake = fakeBridge();
    const shared = new SharedScreencast(fake.bridge, { settleDelayMs: 0 });
    const firstStart = Promise.withResolvers<Record<string, unknown>>();
    let starts = 0;
    fake.replies["Page.startScreencast"] = () => {
      starts += 1;
      return starts === 1 ? firstStart.promise : Promise.resolve({});
    };

    const attached = shared.addFrameListener(() => {});
    await flush();
    expect(fake.calls.map((c) => [c.method, c.sessionId])).toEqual([
      ["Target.getTargetInfo", "S1"],
      ["Page.startScreencast", "S1"],
    ]);

    // Switch active tab from S1 -> S2 before S1's startScreencast resolves.
    fake.switchTab("S2");
    firstStart.resolve({});
    const detach = await attached;

    const screencastCalls = () =>
      fake.calls.filter((c) => c.method.endsWith("Screencast")).map((c) => [c.method, c.sessionId]);
    expect(screencastCalls()).toEqual([
      ["Page.startScreencast", "S1"],
      ["Page.stopScreencast", "S1"],
      ["Page.startScreencast", "S2"],
    ]);

    detach();
    await shared.close();
    expect(screencastCalls()).toEqual([
      ["Page.startScreencast", "S1"],
      ["Page.stopScreencast", "S1"],
      ["Page.startScreencast", "S2"],
      ["Page.stopScreencast", "S2"],
    ]);
  });
});

describe("dispatchHumanInput", () => {
  test("click stops mid-gesture when beforeEachStep vetoes", async () => {
    const fake = fakeBridge();
    let steps = 0;
    const result = await dispatchHumanInput(
      fake.bridge,
      { type: "click", x: 10, y: 20 },
      { beforeEachStep: () => ++steps <= 1 },
    );
    expect(result).toEqual({ dispatched: false });
    expect(fake.calls.map((c) => c.params?.type)).toEqual(["mouseMoved"]);
    expect(fake.calls[0]?.sessionId).toBe("S1");
  });

  test("full click sends move, press, release", async () => {
    const fake = fakeBridge();
    const result = await dispatchHumanInput(fake.bridge, { type: "click", x: 1, y: 2, button: "right" });
    expect(result).toEqual({ dispatched: true });
    expect(fake.calls.map((c) => [c.params?.type, c.params?.buttons])).toEqual([
      ["mouseMoved", 0],
      ["mousePressed", 2],
      ["mouseReleased", 0],
    ]);
  });

  test("scroll without coordinates targets the viewport centre", async () => {
    const fake = fakeBridge();
    await dispatchHumanInput(
      fake.bridge,
      { type: "scroll", deltaY: 120 },
      { viewportSize: () => ({ width: 801, height: 600 }) },
    );
    await dispatchHumanInput(fake.bridge, { type: "scroll", deltaY: -40 });
    expect(fake.calls.map((c) => [c.params?.x, c.params?.y, c.params?.deltaY])).toEqual([
      [401, 300, 120],
      [640, 360, -40],
    ]);
  });

  test("back reads history then navigates, and a veto after the lookup stops it", async () => {
    const fake = fakeBridge();
    fake.replies["Page.getNavigationHistory"] = async () => ({
      currentIndex: 1,
      entries: [{ id: 11 }, { id: 12 }],
    });
    expect(await dispatchHumanInput(fake.bridge, { type: "navigate", action: "back" })).toEqual({
      dispatched: true,
    });
    expect(fake.calls.map((c) => c.method)).toEqual([
      "Page.getNavigationHistory",
      "Page.navigateToHistoryEntry",
    ]);
    expect(fake.calls[1]?.params).toEqual({ entryId: 11 });

    fake.calls.length = 0;
    let steps = 0;
    const vetoed = await dispatchHumanInput(
      fake.bridge,
      { type: "navigate", action: "back" },
      { beforeEachStep: () => ++steps <= 1 },
    );
    expect(vetoed).toEqual({ dispatched: false });
    expect(fake.calls.map((c) => c.method)).toEqual(["Page.getNavigationHistory"]);
  });

  test("key sends keyDown then keyUp with shift for uppercase", async () => {
    const fake = fakeBridge();
    await dispatchHumanInput(fake.bridge, { type: "key", key: "A" });
    expect(fake.calls.map((c) => [c.params?.type, c.params?.modifiers])).toEqual([
      ["keyDown", 8],
      ["keyUp", 8],
    ]);
  });

  test("concurrent clicks serialize atomically without interleaving CDP commands", async () => {
    const fake = fakeBridge();
    fake.replies["Input.dispatchMouseEvent"] = async () => {
      await flush();
      return {};
    };
    const [first, second] = await Promise.all([
      dispatchHumanInput(fake.bridge, { type: "click", x: 10, y: 20 }),
      dispatchHumanInput(fake.bridge, { type: "click", x: 300, y: 400 }),
    ]);
    expect(first).toEqual({ dispatched: true });
    expect(second).toEqual({ dispatched: true });
    expect(fake.calls.map((c) => [c.params?.type, c.params?.x, c.params?.y])).toEqual([
      ["mouseMoved", 10, 20],
      ["mousePressed", 10, 20],
      ["mouseReleased", 10, 20],
      ["mouseMoved", 300, 400],
      ["mousePressed", 300, 400],
      ["mouseReleased", 300, 400],
    ]);
  });
});
