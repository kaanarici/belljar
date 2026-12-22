// SPDX-License-Identifier: Apache-2.0
// One film of the page for everybody who watches, and what a person's input becomes.
import { describe, expect, test } from "bun:test";
import type { HandoffInputEvent } from "@belljar/contracts";
import { sendHumanInput } from "../src/human-input.ts";
import { Screencast, type ScreencastFrame, TooManyWatchersError } from "../src/screencast.ts";
import { AUTOMATION, WriterGate } from "../src/writer-gate.ts";

type Reply = Record<string, unknown>;

function fakePage() {
  const calls: { method: string; params: Reply; sessionId?: string }[] = [];
  const replies: Record<string, () => Promise<Reply>> = {
    "Target.getTargetInfo": async () => ({ targetInfo: { targetId: `tab-of-${page.sessionId}` } }),
    "Page.captureScreenshot": async () => ({ data: "still" }),
  };
  let film: (method: string, params: Reply) => void = () => {};
  let tabChanged: () => void = () => {};
  let end: () => void = () => {};
  const page = {
    sessionId: "S1",
    writers: new WriterGate(),
    assertControlMutation: () => {},
    onActiveTabChange: (listener: () => void) => {
      tabChanged = listener;
      return () => {};
    },
    subscribeGuardedEvents: (handler: typeof film, options: { onInactive: () => void }) => {
      film = handler;
      end = options.onInactive;
      return () => {};
    },
    async dispatchGuardedCdp(method: string, params: Reply = {}, options: { sessionId?: string } = {}) {
      calls.push({ method, params, sessionId: options.sessionId });
      return (await replies[method]?.()) ?? {};
    },
    screencast: undefined as unknown as Screencast,
  };
  page.screencast = new Screencast(page as never);
  return {
    page: page as never,
    screencast: page.screencast,
    writers: page.writers,
    calls,
    replies,
    film: (data: string, width = 800, height = 600) =>
      film("Page.screencastFrame", {
        sessionId: 7,
        data,
        metadata: { deviceWidth: width, deviceHeight: height },
      }),
    switchTab(sessionId: string) {
      page.sessionId = sessionId;
      tabChanged();
    },
    crash: () => end(),
    asked: (...methods: string[]) =>
      calls
        .filter(({ method }) => methods.includes(method))
        .map(({ method, sessionId }) => [method, sessionId]),
  };
}
const START = "Page.startScreencast";
const STOP = "Page.stopScreencast";
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const watcher = (isViewer = false) => {
  const frames: ScreencastFrame[] = [];
  const watch = { isViewer, ended: false, frames, data: () => frames.map(({ data }) => data) };
  return Object.assign(watch, {
    onFrame: (frame: ScreencastFrame) => frames.push(frame),
    onEnd: () => {
      watch.ended = true;
    },
  });
};

describe("the shared screencast", () => {
  test("films once for everybody and stops with the last", async () => {
    const { screencast, film, asked } = fakePage();
    const [first, second] = [watcher(), watcher()];
    const [leaveFirst, leaveSecond] = await Promise.all([screencast.watch(first), screencast.watch(second)]);
    await settle();
    film("one", 1024, 768);
    leaveFirst();
    leaveFirst();
    film("two");
    expect(first.data()).toEqual(["still", "one"]);
    expect(second.data()).toEqual(["still", "one", "two"]);
    expect(second.frames[1]).toMatchObject({
      width: 1024,
      height: 768,
      tabId: "tab-of-S1",
      mimeType: "image/jpeg",
    });
    expect(asked(START, STOP)).toEqual([[START, "S1"]]);
    leaveSecond();
    await settle();
    expect(asked(START, STOP)).toEqual([
      [START, "S1"],
      [STOP, "S1"],
    ]);
  });

  test("whoever joins sees the current picture at once, never an older one", async () => {
    const { screencast, film, replies } = fakePage();
    const still = Promise.withResolvers<Reply>();
    replies["Page.captureScreenshot"] = () => still.promise;
    const [early, late] = [watcher(), watcher()];
    await screencast.watch(early);
    film("live");
    still.resolve({ data: "older" });
    await settle();
    await screencast.watch(late);
    expect(early.data()).toEqual(["live"]);
    expect(late.data()).toEqual(["live"]);
    expect((await screencast.frame()).data).toBe("live");
  });

  test("one look at the page needs no film", async () => {
    const { screencast, asked } = fakePage();
    expect((await screencast.frame()).data).toBe("still");
    expect(asked(START, STOP)).toEqual([]);
  });

  test("a page that settles gets a sharp picture, for people only", async () => {
    const { screencast, film } = fakePage();
    const recorder = watcher();
    const leave = await screencast.watch(recorder);
    await settle();
    film("moving");
    await Bun.sleep(220);
    expect(recorder.data()).toEqual(["still", "moving"]);
    leave();
    const person = watcher(true);
    await screencast.watch(person);
    await settle();
    film("one");
    film("two");
    await Bun.sleep(220);
    expect(person.data()).toEqual(["moving", "one", "two", "still"]);
  });

  test("follows the tab, also one switched to while it was starting", async () => {
    const { screencast, switchTab, replies, asked } = fakePage();
    const starting = Promise.withResolvers<Reply>();
    replies[START] = () => starting.promise;
    const joined = screencast.watch(watcher());
    await settle();
    switchTab("S2");
    delete replies[START];
    starting.resolve({});
    const leave = await joined;
    await settle();
    leave();
    await settle();
    expect(asked(START, STOP)).toEqual([
      [START, "S1"],
      [STOP, "S1"],
      [START, "S2"],
      [STOP, "S2"],
    ]);
  });

  test("starts again only once the last film has stopped", async () => {
    const { screencast, replies, asked } = fakePage();
    const stopping = Promise.withResolvers<Reply>();
    replies[STOP] = () => stopping.promise;
    (await screencast.watch(watcher()))();
    await settle();
    const again = screencast.watch(watcher());
    await settle();
    expect(asked(START, STOP)).toHaveLength(2);
    stopping.resolve({});
    await again;
    expect(asked(START, STOP).map(([method]) => method)).toEqual([START, STOP, START]);
  });

  test("has room for sixteen, and tells everyone when the browser is gone", async () => {
    const { screencast, crash } = fakePage();
    const watching = Array.from({ length: 16 }, () => watcher());
    await Promise.all(watching.map((watch) => screencast.watch(watch)));
    await expect(screencast.watch(watcher())).rejects.toBeInstanceOf(TooManyWatchersError);
    crash();
    expect(watching.every(({ ended }) => ended)).toBe(true);
    await expect(screencast.watch(watcher())).rejects.toThrow(/closed/);
  });

  test("a film that does not start leaves nobody watching", async () => {
    const { screencast, replies } = fakePage();
    replies[START] = () => Promise.reject(new Error("no"));
    await expect(screencast.watch(watcher())).rejects.toThrow("no");
    delete replies[START];
    const next = watcher();
    await screencast.watch(next);
    await settle();
    expect(next.data()).toEqual(["still"]);
  });
});

describe("a person's input", () => {
  const person = { id: "reviewer" };
  const send = async (event: HandoffInputEvent, fake = fakePage()) => {
    await sendHumanInput(fake.page, event, person);
    return fake.calls.map(({ method, params }) => [method, params] as const);
  };

  test("a click moves, presses and releases", async () => {
    const sent = await send({ type: "click", x: 1, y: 2, button: "right" });
    expect(sent.map(([, { type, buttons }]) => [type, buttons])).toEqual([
      ["mouseMoved", 0],
      ["mousePressed", 2],
      ["mouseReleased", 0],
    ]);
  });

  test("scrolling without a place scrolls the middle of the page", async () => {
    const fake = fakePage();
    await fake.screencast.watch(watcher());
    fake.film("x", 801, 600);
    fake.calls.length = 0;
    const [[, params] = []] = await send({ type: "scroll", deltaY: 120 }, fake);
    expect(params).toMatchObject({ x: 401, y: 300, deltaY: 120 });
  });

  test("a capital letter holds shift", async () => {
    const sent = await send({ type: "key", key: "A" });
    expect(sent.map(([, { type, modifiers }]) => [type, modifiers])).toEqual([
      ["keyDown", 8],
      ["keyUp", 8],
    ]);
  });

  test("back goes to the entry before, and nowhere from the first", async () => {
    const fake = fakePage();
    let currentIndex = 1;
    fake.replies["Page.getNavigationHistory"] = async () => ({
      currentIndex,
      entries: [{ id: 11 }, { id: 12 }],
    });
    const sent = await send({ type: "navigate", action: "back" }, fake);
    expect(sent.at(-1)).toEqual(["Page.navigateToHistoryEntry", { entryId: 11 }]);
    currentIndex = 0;
    fake.calls.length = 0;
    expect(await send({ type: "navigate", action: "back" }, fake)).toHaveLength(1);
    expect(fake.writers.interval?.writes).toBe(1);
  });

  test("two gestures never mix", async () => {
    const fake = fakePage();
    fake.replies["Input.dispatchMouseEvent"] = async () => {
      await settle();
      return {};
    };
    const click = (x: number) => sendHumanInput(fake.page, { type: "click", x, y: 0 }, person);
    await Promise.all([click(1), click(2)]);
    expect(fake.calls.map(({ params }) => params.x)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  test("waits for nobody: while automation acts, or after a stop, it is refused", async () => {
    const fake = fakePage();
    {
      using _acting = fake.writers.enter(AUTOMATION);
      await expect(send({ type: "type", text: "x" }, fake)).rejects.toMatchObject({
        reason: "controller_busy",
      });
    }
    const { turn } = await sendHumanInput(fake.page, { type: "type", text: "x" }, person);
    expect(turn).toBe(fake.writers.turn);
    fake.writers.stop();
    await expect(send({ type: "type", text: "y" }, fake)).rejects.toMatchObject({
      reason: "controller_busy",
    });
    expect(fake.calls.filter(({ method }) => method === "Input.insertText")).toHaveLength(1);
  });
});
