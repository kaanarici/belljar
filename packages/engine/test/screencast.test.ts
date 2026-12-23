// SPDX-License-Identifier: Apache-2.0
// One film of the page for everybody who watches, and what a person's input becomes.
import { describe, expect, test } from "bun:test";
import type { HandoffInputEvent } from "@belljar/contracts";
import { sendHumanInput } from "../src/human-input.ts";
import { type ScreencastFrame, TooManyWatchersError } from "../src/screencast.ts";
import { AUTOMATION } from "../src/writer-gate.ts";
import { FakeChrome, until } from "./fake-chrome.ts";

type Reply = Record<string, unknown>;

/** A page that shows the pictures a test gives it. `replies` may be changed while it is open. */
async function fakePage() {
  const replies: Record<string, () => Promise<Reply>> = {
    "Page.captureScreenshot": async () => ({ data: "still" }),
  };
  const asked = (method: string) => async () => (await replies[method]?.()) ?? {};
  const chrome = new FakeChrome({
    "Target.attachToTarget": ({ params }) => ({ sessionId: `sess-${params.targetId}` }),
    "Page.captureScreenshot": asked("Page.captureScreenshot"),
    "Page.startScreencast": asked(START),
    "Page.stopScreencast": asked(STOP),
    "Page.getNavigationHistory": asked("Page.getNavigationHistory"),
    "Input.dispatchMouseEvent": asked("Input.dispatchMouseEvent"),
  });
  const page = await chrome.control();
  chrome.asked.length = 0;
  return {
    page,
    screencast: page.screencast,
    writers: page.writers,
    calls: chrome.asked,
    replies,
    async film(data: string, deviceWidth = 800, deviceHeight = 600, timestamp?: number) {
      const metadata = { deviceWidth, deviceHeight, timestamp };
      chrome.say("Page.screencastFrame", { sessionId: 7, data, metadata }, page.sessionId);
      await settle();
    },
    asked: (...methods: string[]) =>
      chrome.asked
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
    const { screencast, film, asked } = await fakePage();
    const [first, second] = [watcher(), watcher()];
    const [leaveFirst, leaveSecond] = await Promise.all([screencast.watch(first), screencast.watch(second)]);
    await settle();
    await film("one", 1024, 768);
    leaveFirst();
    leaveFirst();
    await film("two");
    expect(first.data()).toEqual(["still", "one"]);
    expect(second.data()).toEqual(["still", "one", "two"]);
    expect(second.frames[1]).toMatchObject({
      width: 1024,
      height: 768,
      tabId: "A",
      mimeType: "image/jpeg",
    });
    expect(asked(START, STOP)).toEqual([[START, "sess-A"]]);
    leaveSecond();
    await settle();
    expect(asked(START, STOP)).toEqual([
      [START, "sess-A"],
      [STOP, "sess-A"],
    ]);
  });

  test("whoever joins sees the current picture at once, never an older one", async () => {
    const { screencast, film, replies } = await fakePage();
    const still = Promise.withResolvers<Reply>();
    replies["Page.captureScreenshot"] = () => still.promise;
    const [early, late] = [watcher(), watcher()];
    await screencast.watch(early);
    await film("live");
    still.resolve({ data: "older" });
    await settle();
    await screencast.watch(late);
    expect(early.data()).toEqual(["live"]);
    expect(late.data()).toEqual(["live"]);
    expect((await screencast.frame()).data).toBe("live");
  });

  test("a picture that Chrome sends late never replaces a newer one", async () => {
    const { screencast, film, asked } = await fakePage();
    const viewer = watcher();
    await screencast.watch(viewer);
    await settle();
    for (const [name, takenAt] of [
      ["before", 100],
      ["after the click", 100.05],
      ["during the click", 100.02],
      ["the clock was set back", 40],
    ] as const)
      await film(name, 800, 600, takenAt);
    expect(viewer.data()).toEqual(["still", "before", "after the click", "the clock was set back"]);
    // Chrome waits for an answer to each before it sends more.
    expect(asked("Page.screencastFrameAck")).toHaveLength(4);
  });

  test("one look at the page needs no film", async () => {
    const { screencast, asked } = await fakePage();
    expect((await screencast.frame()).data).toBe("still");
    expect(asked(START, STOP)).toEqual([]);
  });

  test("a page that settles gets a sharp picture, for people only", async () => {
    const { screencast, film } = await fakePage();
    const recorder = watcher();
    const leave = await screencast.watch(recorder);
    await settle();
    await film("moving");
    await Bun.sleep(220);
    expect(recorder.data()).toEqual(["still", "moving"]);
    leave();
    const person = watcher(true);
    await screencast.watch(person);
    await settle();
    await film("one");
    await film("two");
    await Bun.sleep(220);
    expect(person.data()).toEqual(["moving", "one", "two", "still"]);
  });

  test("follows the tab, also one switched to while it was starting", async () => {
    const { page, screencast, replies, asked } = await fakePage();
    const starting = Promise.withResolvers<Reply>();
    replies[START] = () => starting.promise;
    const joined = screencast.watch(watcher());
    await settle();
    await page.switchTab("B");
    delete replies[START];
    starting.resolve({});
    const leave = await joined;
    await settle();
    leave();
    await settle();
    expect(asked(START, STOP)).toEqual([
      [START, "sess-A"],
      [STOP, "sess-A"],
      [START, "sess-B"],
      [STOP, "sess-B"],
    ]);
  });

  test("starts again only once the last film has stopped", async () => {
    const { screencast, replies, asked } = await fakePage();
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
    const { page, screencast } = await fakePage();
    const watching = Array.from({ length: 16 }, () => watcher());
    await Promise.all(watching.map((watch) => screencast.watch(watch)));
    await expect(screencast.watch(watcher())).rejects.toBeInstanceOf(TooManyWatchersError);
    await page.close();
    expect(watching.every(({ ended }) => ended)).toBe(true);
    await expect(screencast.watch(watcher())).rejects.toThrow(/closed/);
  });

  test("a new tab that is still between two pages is filmed as soon as it has one", async () => {
    const { page, screencast, replies, film, asked } = await fakePage();
    const viewer = watcher();
    const leave = await screencast.watch(viewer);
    // Chrome may never answer this one then.
    replies["Page.captureScreenshot"] = () => new Promise(() => {});
    let refusals = 2;
    replies[START] = async () => {
      if (refusals-- > 0) throw new Error("Not attached to an active page");
      return {};
    };
    await page.switchTab("B");
    await until(() => asked(START).length === 4, "the third try");
    await film("first");
    expect(viewer.frames.at(-1)).toMatchObject({ data: "first", tabId: "B" });
    leave();
    await settle();
    expect(asked(START, STOP).at(-1)).toEqual([STOP, "sess-B"]);
  });

  test("a film that could not start on a tab is started when somebody else comes", async () => {
    const { page, screencast, replies, asked } = await fakePage();
    await screencast.watch(watcher());
    replies[START] = () => Promise.reject(new Error("no"));
    await page.switchTab("B");
    await until(() => asked(START).length === 2, "the failed start");
    delete replies[START];
    await screencast.watch(watcher());
    expect(asked(START).at(-1)).toEqual([START, "sess-B"]);
    expect(asked(START)).toHaveLength(3);
  });

  test("a film that does not start leaves nobody watching", async () => {
    const { screencast, replies } = await fakePage();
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
  const send = async (event: HandoffInputEvent, fake?: Awaited<ReturnType<typeof fakePage>>) => {
    fake ??= await fakePage();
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
    const fake = await fakePage();
    await fake.screencast.watch(watcher());
    await fake.film("x", 801, 600);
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
    const fake = await fakePage();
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
    const fake = await fakePage();
    fake.replies["Input.dispatchMouseEvent"] = async () => {
      await settle();
      return {};
    };
    const click = (x: number) => sendHumanInput(fake.page, { type: "click", x, y: 0 }, person);
    await Promise.all([click(1), click(2)]);
    expect(fake.calls.map(({ params }) => params.x)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  test("waits for nobody: while automation acts, or after a stop, it is refused", async () => {
    const fake = await fakePage();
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
