// SPDX-License-Identifier: Apache-2.0
// The page a person watches and steers a session with, as they reach it: over HTTP, with only a link.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { AUTOMATION } from "@belljar/engine/internal";
import { FakeChrome, until } from "../../engine/test/fake-chrome.ts";
import { LiveServer } from "../src/live-view.ts";
import { RuntimeSession } from "../src/session.ts";

/** What a still page looks like. */
const STILL = Buffer.from("still").toString("base64");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A session on a browser that shows only the pictures a test gives it. */
async function fakeSession(answers?: Record<string, object>) {
  const chrome = new FakeChrome({ "Page.captureScreenshot": { data: STILL }, ...answers });
  return {
    chrome,
    session: new RuntimeSession(await chrome.control()),
    show(picture: Uint8Array | string, deviceWidth = 800, deviceHeight = 600) {
      const data = Buffer.from(picture).toString("base64");
      chrome.say(
        "Page.screencastFrame",
        { sessionId: 1, data, metadata: { deviceWidth, deviceHeight } },
        "sess-A",
      );
      return data;
    },
    count: (method: string) => chrome.of(method).length,
    asked: (method: string) => chrome.of(method).map(({ params }) => params),
  };
}

async function setup(replies?: Record<string, object>) {
  const page = await fakeSession(replies);
  const server = new LiveServer(page.session, "Resume");
  cleanups.push(
    () => page.session.close(),
    () => server.close(),
  );
  const open = async (options: Partial<Parameters<LiveServer["open"]>[0]> = {}) => {
    const link = await server.open({
      mode: "interactive",
      expiresAtMs: Date.now() + 60_000,
      ...options,
    });
    const ask = (path: string, body?: unknown, token = link.token) =>
      fetch(`${link.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { ...link, ask };
  };
  return { ...page, server, open };
}

/** The pictures of a stream as they arrive, and whether it is over. */
function watch(res: Response) {
  const seen = { pictures: [] as { data: string; width: number }[], isOver: false, isCut: false };
  const read = async () => {
    let text = "";
    for await (const chunk of (res.body as ReadableStream<Uint8Array>).pipeThrough(
      new TextDecoderStream() as never,
    ) as unknown as AsyncIterable<string>) {
      text += chunk;
      for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
        const data = /^data: (.+)$/m.exec(text.slice(0, end))?.[1];
        text = text.slice(end + 2);
        if (data) seen.pictures.push(JSON.parse(data));
      }
    }
  };
  read()
    .catch(() => {
      seen.isCut = true;
    })
    .finally(() => {
      seen.isOver = true;
    });
  return seen;
}

describe("a local live view", () => {
  test("the page runs only its own script, says Resume, and never sees the token", async () => {
    const { open } = await setup();
    const { url, token } = await open();
    const res = await fetch(url);
    const html = await res.text();
    const policy = res.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1] ?? "none";
    expect(policy).toContain("default-src 'none'");
    expect(html.match(/<script[^>]*>/g)).toEqual([`<script nonce="${nonce}">`]);
    const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    expect(html).toContain(">Resume</button>");
    expect(html).not.toContain(token);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const again = (await fetch(url)).headers.get("content-security-policy");
    expect(again).not.toContain(nonce);
  });

  test("shows the page as it changes, also one that stands still", async () => {
    const { open, show, count } = await setup();
    const { ask } = await open();
    const res = await ask("/stream");
    expect(res.headers.get("live-view-mode")).toBe("interactive");
    const viewer = watch(res);
    await until(() => viewer.pictures.length === 1, "a first picture without a change on the page");
    const data = show("moved", 1024, 700);
    await until(() => viewer.pictures.some((picture) => picture.data === data), "the change");
    expect(viewer.pictures.at(-1)).toMatchObject({ width: 1024 });
    expect(count("Page.startScreencast")).toBe(1);
    const picture = await ask("/frame");
    expect(picture.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await picture.arrayBuffer()).toString("base64")).toBe(data);
  });

  test("a person's click, keys and buttons reach the page", async () => {
    const { open, asked } = await setup({
      "Page.getNavigationHistory": { currentIndex: 1, entries: [{ id: 10 }, { id: 20 }, { id: 30 }] },
    });
    const { ask } = await open();
    watch(await ask("/stream"));
    for (const input of [
      { type: "click", x: 12, y: 34 },
      { type: "type", text: "hé" },
      { type: "navigate", action: "back" },
      { type: "navigate", action: "forward" },
      { type: "navigate", action: "reload" },
    ]) {
      const res = await ask("/input", input);
      expect({ input, status: res.status }).toEqual({ input, status: 200 });
    }
    expect(asked("Input.dispatchMouseEvent").map(({ type, x, y }) => [type, x, y])).toContainEqual([
      "mousePressed",
      12,
      34,
    ]);
    expect(JSON.stringify([asked("Input.dispatchKeyEvent"), asked("Input.insertText")])).toContain("é");
    expect(asked("Page.navigateToHistoryEntry")).toEqual([{ entryId: 10 }, { entryId: 30 }]);
    expect(asked("Page.reload")).toHaveLength(1);
    expect((await ask("/input", { type: "navigate", action: "https://example.com" })).status).toBe(400);
  });

  test("what a person did waits for review until they give control back", async () => {
    const { open, session } = await setup();
    let returned = 0;
    const { ask } = await open({ onReturn: () => returned++ });
    watch(await ask("/stream"));
    await ask("/input", { type: "click", x: 1, y: 1 });
    expect(session.writers.interval).toMatchObject({ writer: { kind: "human" }, state: "open" });
    expect(() => session.writers.enter(AUTOMATION)).toThrow("holds control");
    const res = await ask("/return", {});
    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 200,
      body: { ok: true, interval: { writer: "human", writes: 3 } },
    });
    expect(returned).toBe(1);
    session.writers.takeBack();
    session.writers.enter(AUTOMATION)[Symbol.dispose]();
  });

  test("input that a browser sends again, because its connection broke, reaches the page once", async () => {
    const { open, count } = await setup();
    const { ask } = await open();
    watch(await ask("/stream"));
    const send = async (text: string, once?: string) =>
      (await ask("/input", { type: "type", text, once })).json();
    const [first, again] = await Promise.all([send("0", "visit 1"), send("0", "visit 1")]);
    expect(again).toEqual(first);
    expect(count("Input.insertText")).toBe(1);
    await send("0", "visit 2");
    await send("0");
    await send("0");
    expect(count("Input.insertText")).toBe(4);
  });

  test("control stays with the person until a page that froze has taken what they did", async () => {
    const { open, session, chrome } = await setup({
      "Input.insertText": () => Promise.reject(new Error("no answer in time")),
    });
    const { ask } = await open();
    watch(await ask("/stream"));
    expect((await ask("/input", { type: "type", text: "0" })).ok).toBe(false);
    chrome.hold("Runtime.evaluate");
    let status = 0;
    const returning = ask("/return", {}).then((res) => {
      status = res.status;
    });
    await chrome.heldBack("Runtime.evaluate");
    expect([status, session.writers.interval?.state]).toEqual([0, "open"]);
    await chrome.releaseAll("Runtime.evaluate");
    await returning;
    expect(status).toBe(200);
  });

  test("a watch-only link sees and cannot touch", async () => {
    const { open, asked } = await setup();
    const { ask } = await open({ mode: "watch" });
    const res = await ask("/stream");
    expect(res.headers.get("live-view-mode")).toBe("watch");
    watch(res);
    for (const path of ["/input", "/return"]) {
      const refused = await ask(path, { type: "click", x: 1, y: 1 });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { reason: "live_view_watch_only" } });
    }
    expect(asked("Input.dispatchMouseEvent")).toEqual([]);
  });

  test("a link is good until it is closed or expires, and only that link ends", async () => {
    const { open, session, server } = await setup();
    const [closed, expiring, kept] = [
      await open(),
      await open({ expiresAtMs: Date.now() + 300 }),
      await open({ mode: "watch" }),
    ];
    const views = [closed, expiring, kept].map(({ ask }) => ask("/stream").then(watch));
    const [first, second, third] = await Promise.all(views);
    expect((await closed.ask("/frame", undefined, "blj_live_view_nope")).status).toBe(401);
    closed.close();
    await until(() => first?.isOver === true, "the closed link's stream ending");
    await until(() => second?.isOver === true, "the expired link's stream ending");
    for (const { ask } of [closed, expiring]) {
      expect((await ask("/stream")).status).toBe(401);
      expect((await ask("/input", { type: "click", x: 1, y: 1 })).status).toBe(401);
    }
    expect(third?.isOver).toBe(false);
    expect((await kept.ask("/frame")).status).toBe(200);
    await session.close();
    server.close();
    await until(() => third?.isOver === true, "every stream ending with the session");
    expect([first, second, third].map((view) => view?.isCut)).toEqual([false, false, false]);
  });

  test("a slow link gets fewer pictures, and the newest", async () => {
    const { open, show } = await setup();
    const { ask } = await open({ fps: 5 });
    const viewer = watch(await ask("/stream"));
    await until(() => viewer.pictures.length === 1, "the first picture");
    for (let index = 0; index < 20; index++) {
      show(`frame-${index}`);
      await Bun.sleep(10);
    }
    const isSharp = () => viewer.pictures.length > 1 && viewer.pictures.at(-1)?.data === STILL;
    await until(isSharp, "the page as it ended up");
    expect(viewer.pictures.length).toBeLessThanOrEqual(4);
  });

  test("a seventeenth viewer is told to come back", async () => {
    const { open } = await setup();
    const { ask } = await open({ mode: "watch" });
    for (let index = 0; index < 16; index++) watch(await ask("/stream"));
    const refused = await ask("/stream");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { reason: "too_many_live_viewers" } });
  });

  test("a recording and the viewers share one film, and each may leave first", async () => {
    const { open, session, show, count } = await setup();
    await session.startRecording();
    const { ask, close } = await open({ mode: "watch" });
    const viewer = watch(await ask("/stream"));
    await until(() => count("Page.startScreencast") === 1, "the film");
    const picture = Buffer.from([0xff, 0xd8, 0xff, 1]);
    const first = show(picture);
    await until(() => viewer.pictures.some(({ data }) => data === first), "the first frame");
    const { frames, tempDir } = await session.stopRecording();
    expect(frames.at(-1)).toMatchObject({ deviceWidth: 800, deviceHeight: 600, tabId: "A" });
    expect(readFileSync(frames.at(-1)?.filePath ?? "")).toEqual(picture);
    expect(count("Page.stopScreencast")).toBe(0);
    const second = show("second");
    await until(() => viewer.pictures.some(({ data }) => data === second), "a frame after the recording");
    close();
    await until(() => count("Page.stopScreencast") === 1, "the end of the film");
    expect(count("Page.startScreencast")).toBe(1);
    await session.close();
    expect(existsSync(tempDir)).toBe(false);
  });
});
