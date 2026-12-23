// SPDX-License-Identifier: Apache-2.0
// Pictures and texts of pages that show a registered secret. Secrets are written in red and nothing else is, so a red pixel
// is a part of a secret somebody could read. Other text is blue: on Linux the edges of black letters are reddish.
// The green square has to survive: a black picture protects nobody.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { takeTurn } from "@belljar/contracts";
import { LocalLeaseProvider, type QuietBrowserControl, type SecretVault } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

const CODE = "482913";
const PASSWORD = "Hunter2-zebra";
const FULL = { captureBeyondViewport: true };
const STYLE = `<!doctype html><meta charset=utf-8><style>
  * { box-sizing: border-box; color: #00f } body { margin: 20px; font: 20px Arial }
  .s, .s * { color: #f00; caret-color: transparent } input { font: 20px Arial; outline: none }
  #keep { width: 40px; height: 40px; background: #0f0; margin-bottom: 20px }
</style><div id=keep></div>`;
const canvas = (attributes: string) => `<canvas id=c width=400 height=100 ${attributes}></canvas>
  <script>const g = c.getContext("2d"); g.font = "30px Arial"; g.fillStyle = "#f00"; g.fillText("${CODE}", 20, 50)</script>`;

/** Pages, each with a secret that can be read. */
const PAGES: Record<string, string> = {
  text: `<p>Your code is <span class=s>${CODE}</span>. It ends in an hour.</p>`,
  "text in capitals": `<p class=s style="text-transform: uppercase">${PASSWORD}</p>`,
  "text in groups": `<p class=s>482 913</p><p class=s>482-913</p>`,
  "text cut off by the page": `<p class=s>${PASSWORD.slice(0, 9)}…</p>`,
  "text in many lines": `<div class=s><div>4</div><div>8</div><div>2</div><div>9</div><div>1</div><div>3</div></div>`,
  "text with something nobody sees": `<p class=s>482\u200b91\u00ad3</p><p class=s>482\u202a913</p>`,
  "cells of a table": `<table><tr>${[...CODE].map((digit) => `<td class=s>${digit}</td>`).join("")}</table>`,
  "lines of a pre": `<pre class=s>482\n913</pre>`,
  "text over two lines": `<p class=s style="width: 40px; word-break: break-all">${CODE}</p>`,
  "text split over elements": `<p class=s><b>48</b><i>2</i><span>9</span>13</p>`,
  "one field for each digit": `<p>${[...CODE].map((digit) => `<input class=s size=1 value=${digit}>`).join(" ")}</p>`,
  "generated text": `<style>#g::before { content: "${CODE}" }</style><p class=s id=g></p>`,
  "a text area, a button, a list and a hint": `<textarea class=s>x ${CODE}</textarea><input type=button class=s value=${CODE}>
    <select class=s><option>${CODE}</select><style>::placeholder { color: #f00 !important; opacity: 1 }</style><input placeholder=${CODE}>`,
  "an open shadow root": `<div id=h></div><script>h.attachShadow({ mode: "open" }).innerHTML = "<p style='color:#f00'>${CODE}</p>"</script>`,
  "a closed shadow root": `<div id=h></div><script>h.attachShadow({ mode: "closed" }).innerHTML = "<p style='color:#f00'>48<b>2913</b></p>"</script>`,
  "a drawing": `<svg width=300 height=40><text x=10 y=30 fill=#f00>${CODE}</text></svg>`,
  "a turned box": `<p class=s style="transform: rotate(20deg) scale(1.5); width: 100px; margin: 60px">${CODE}</p>`,
  "a frame of the same site": `<iframe srcdoc="<p style='font:20px Arial;color:#f00;margin-top:60px'>${CODE}" style="border: 9px solid; padding: 13px; transform: rotate(5deg) scale(.7)"></iframe>`,
  "a frame of another site": `<iframe src="OTHER/framed" height=300 style="border: 9px solid; padding: 13px; margin: 30px; transform: scale(.8)"></iframe>`,
  "a canvas beside a field": `<input value=${CODE} style="color: #fff">${canvas("")}`,
  "a canvas behind a card": `${canvas(`style="position: fixed; inset: 0; width: 100%; height: 100%; z-index: -1"`)}
    <div style="position: absolute; left: 0; top: 0; width: 100px; height: 100px; background: #fff"></div>
    <div style="position: absolute; left: 20px; top: 20px; width: 40px; height: 40px; background: #0f0"></div>
    <input type=password value=${CODE}>`,
};

describe("pictures of a page with a registered secret", () => {
  let server: ReturnType<typeof Bun.serve>;
  let provider: LocalLeaseProvider;
  let control: QuietBrowserControl;
  let session: RuntimeSession;
  let end: () => Promise<void>;
  let origin = "";
  let page = "";
  let vault: SecretVault;

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: "::",
      fetch({ url }) {
        const nested = `<iframe src="${origin}/inner" height=100 style="margin: 11px"></iframe>`;
        if (url.endsWith("/stuck"))
          return new Response(`<body bgcolor=red><script>setTimeout(() => { for (;;); }, 200)</script>`, {
            headers: { "content-type": "text/html" },
          });
        const body = url.endsWith("/framed")
          ? `<p class=s>${CODE}</p>${nested}`
          : url.endsWith("/inner")
            ? `<p class=s>${CODE}</p>`
            : page;
        return new Response(
          (url.endsWith("/framed") ? STYLE.replace("<div id=keep></div>", "") : STYLE) + body,
          {
            headers: { "content-type": "text/html" },
          },
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    // Another site, so its frames have a process and a CDP session of their own.
    const other = `http://localhost:${server.port}`;
    for (const [name, html] of Object.entries(PAGES)) PAGES[name] = html.replace("OTHER", other);
    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const lease = provider.acquire({
      principalId: "screenshot-secrets",
      renderProfile: { mode: "headless-new", viewport: { width: 1000, height: 700 } },
      egressPolicy: { allowLoopbackOrigins: [origin, other] },
      deadlineMs: Date.now() + 170_000,
    });
    vault = lease.vault as SecretVault;
    vault.register("code", CODE, { allowedOrigins: [origin] });
    vault.register("password", PASSWORD, { allowedOrigins: [origin] });
    ({ control } = await lease.ready);
    session = new RuntimeSession(control, { secretVault: vault });
    end = async () => {
      await session.close();
      await lease.end("completed");
    };
  });
  afterAll(async () => {
    await end?.();
    await provider?.close();
    await server?.stop(true);
  });
  beforeEach(() => control.send("Emulation.clearDeviceMetricsOverride").then(() => {}));

  const open = async (html: string) => {
    page = html;
    expect((await session.goto(`${origin}/`)).receipt.outcome).toBe("ok");
  };
  const js = <T = unknown>(code: string) => control.evaluateIsolated<T>(code);
  /** How many pixels of a picture are red, green and striped. The browser reads it, out of the page's sight. */
  const ink = async (picture: Uint8Array | string, type = "png") => {
    const data = typeof picture === "string" ? picture : Buffer.from(picture).toString("base64");
    return js<{ red: number; green: number; stripes: number }>(`(async () => {
      const bytes = Uint8Array.from(atob("${data}"), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/${type}" }));
      const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d");
      canvas.drawImage(image, 0, 0);
      const { data } = canvas.getImageData(0, 0, image.width, image.height);
      const count = { red: 0, green: 0, stripes: 0 };
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = data.subarray(i, i + 3);
        if (r - g > 60 && r - b > 60) count.red++;
        else if (g - r > 200) count.green++;
        else if (r === g && g === b && (r === 0x22 || r === 0x66)) count.stripes++;
      }
      return count;
    })()`);
  };
  /** The picture as a person sees it. */
  const asPerson = async (params = {}) =>
    (await control.send<{ data: string }>("Page.captureScreenshot", params, { isForPerson: true })).data;
  const asAgent = async (params = {}) =>
    (await control.send<{ data: string }>("Page.captureScreenshot", params)).data;

  /** Nor can it be read in the text an agent gets: anywhere, or in its texts or its fields one after the other. */
  async function expectNoText(): Promise<void> {
    const { tree } = await session.snapshot({ diff: false });
    const row = (each: RegExp) => [...tree.matchAll(each)].map(([, text]) => text).join("");
    for (const text of [tree, row(/^ *text "(.*)"$/gm), row(/val="([^"]*)"/g)]) {
      const read = text.toLowerCase().replace(/[^a-z0-9]/g, "");
      expect({ tree, hasCode: read.includes(CODE) }).toEqual({ tree, hasCode: false });
      expect({ tree, hasPassword: read.includes("hunter2z") }).toEqual({ tree, hasPassword: false });
    }
  }
  /** The secret can be read by a person, not in the agent's picture, and the rest is still there. */
  async function expectCovered(params = {}): Promise<string> {
    const [person, agent] = [await asPerson(params), await asAgent(params)];
    const [seen, shown] = [await ink(person), await ink(agent)];
    expect(seen.red).toBeGreaterThan(20);
    expect(shown.red).toBe(0);
    expect(shown.stripes).toBeGreaterThan(0);
    expect(shown.green).toBe(seen.green);
    return agent;
  }

  test("a code in a plain field and a password whose button shows it", async () => {
    await open(`<label>Code <input id=code class=s></label>
      <label>Password <input id=pw class=s type=password></label><button onclick="pw.type = 'text'">Show</button>
      <p>Signed in as ada@example.com</p>`);
    await session.act({ op: "fill", target: "#code", secret: "code" });
    await session.act({ op: "fill", target: "#pw", secret: "password" });
    await session.act({ op: "click", target: "button" });
    const agent = await expectCovered();
    const dir = process.env.BELLJAR_TEST_PICTURES;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "before.png"), Buffer.from(await asPerson(), "base64"));
    writeFileSync(join(dir, "after.png"), Buffer.from(agent, "base64"));
  });

  for (const [name, html] of Object.entries(PAGES))
    test(name, async () => {
      await open(PAGES[name] ?? html);
      if (name.includes("frame")) await control.waitForSelector("iframe");
      if (name.includes("another site")) await Bun.sleep(300);
      await expectCovered();
      await expectNoText();
    });

  test("a code read from a field for each digit", async () => {
    await open(PAGES["one field for each digit"] ?? "");
    const { value } = await session.act({
      op: "extract",
      schema: { digits: { selector: "input", attr: "value", all: true } },
    });
    expect(value).toEqual({ digits: Array(CODE.length).fill("[REDACTED:code]") });
  });

  test("a frame that does not answer is covered whole", async () => {
    await open(`<iframe src="http://localhost:${server.port}/stuck" width=300 height=200></iframe>`);
    await Bun.sleep(400);
    const { red, green, stripes } = await ink(await session.screenshot());
    expect([red, green]).toEqual([0, 40 * 40]);
    expect(stripes).toBeGreaterThan(300 * 200 * 0.9);
  }, 30_000);

  test("scrolled, cut out, full-page, scaled and zoomed pictures", async () => {
    await open(`<div style="height: 1500px"></div><p style="margin-left: 200px"><span class=s id=low>${CODE}</span></p>
      <div style="position: fixed; right: 20px; bottom: 20px" class=s>${CODE}</div><div style="height: 1500px"></div>`);
    await expectCovered(FULL);
    await js("scrollTo(0, 1300)");
    await expectCovered();
    await expectCovered(FULL);
    await expectCovered({ clip: { x: 10, y: 1500, width: 400, height: 200, scale: 2 } });
    await expectCovered({ ...FULL, clip: { x: 0, y: 0, width: 1000, height: 3000, scale: 1 } });
    const phone = { width: 390, height: 800, deviceScaleFactor: 3, mobile: true };
    await control.send("Emulation.setDeviceMetricsOverride", phone);
    await expectCovered();
    await control.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await js("low.scrollIntoView({ block: 'center', inline: 'end' })");
    await expectCovered();
  });

  test("a page that moves meanwhile", async () => {
    const moves = `<style>@keyframes m { to { transform: translateX(700px) } }
      p { position: absolute; animation: m .7s linear infinite alternate }</style>`;
    await open(`${moves}<p class=s>${CODE}</p>`);
    for (let i = 0; i < 5; i++) await expectCovered();
    await open(`<p id=p class=s style="position: absolute">${CODE}</p><script>
      let n = 0; setInterval(() => { n += 37; p.style.left = n % 800 + "px"; p.style.top = 100 + n % 400 + "px" }, 20)</script>`);
    for (let i = 0; i < 5; i++) await expectCovered();
  });

  test("a secret that comes up while the picture is taken", async () => {
    await open(`<p id=p class=s></p>`);
    for (let delay = 0; delay < 60; delay += 6) {
      await js(`p.textContent = ""; setTimeout(() => { p.textContent = "${CODE}" }, ${delay}); 0`);
      expect((await ink(await session.screenshot())).red).toBe(0);
      await Bun.sleep(60);
    }
  });

  test("a picture no secret can be read in is byte for byte what Chrome made", async () => {
    await open(`<input type=password value=${CODE}><p style="visibility: hidden">${CODE}</p><p style="opacity: 0">${CODE}</p>
      <div style="height: 30px; overflow: hidden"><p>in sight</p><p>${CODE}</p></div><p>482914 is not it</p>
      <canvas width=10 height=10 hidden></canvas><script>const inCode = "${CODE}"</script><p style="margin-top: 2000px">${CODE}</p>`);
    for (const params of [{}, { format: "jpeg", quality: 60 }])
      expect(await asAgent(params)).toBe(await asPerson(params));
  });

  test("only a PNG can be covered, so any other picture is refused and says why", async () => {
    await open(`<p class=s>${CODE}</p>`);
    for (const format of ["jpeg", "webp"])
      await expect(asAgent({ format })).rejects.toMatchObject({
        reason: "secret_needs_png",
        retryable: true,
      });
  });

  test("the page sees nothing of it, and neither does a person who watches", async () => {
    await open(`<p class=s id=p>${CODE}</p><script>
      seen = []; const note = (what) => () => seen.push(what);
      new MutationObserver(note("change")).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      for (const type of ["resize", "scroll", "focus", "blur", "selectionchange", "visibilitychange"]) addEventListener(type, note(type), true);
      addEventListener("tell", () => { document.title = "seen:" + seen });
    </script>`);
    const frames: string[] = [];
    const leave = await control.screencast.watch({
      isViewer: true,
      onFrame: ({ data }) => frames.push(data),
    });
    await Bun.sleep(400);
    await expectCovered();
    await Bun.sleep(300);
    leave();
    expect(await js("dispatchEvent(new Event('tell')); document.title")).toBe("seen:");
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of new Set(frames)) {
      const { red, stripes } = await ink(frame, "jpeg");
      expect([red > 20, stripes]).toEqual([true, 0]);
    }
  });

  test("a recording leaves out what shows a secret and goes on after it", async () => {
    // The one far below is out of sight and keeps nothing out.
    await open(`<p id=p>Start</p><p style="margin-top: 3000px">${CODE}</p>`);
    await session.startRecording();
    await Bun.sleep(300);
    const before = (await session.recordingStatus()).frameCount;
    await js(`p.className = "s"; p.textContent = "${CODE}"; 0`);
    await Bun.sleep(300);
    const during = (await session.recordingStatus()).frameCount;
    await js(`p.className = ""; p.textContent = "Done"; keep.style.width = "300px"; 0`);
    await Bun.sleep(400);
    const { frames, gaps } = await session.stopRecording();
    const [startOffsetMs, endOffsetMs] = [expect.any(Number), expect.any(Number)];
    expect(gaps).toEqual([{ reason: "secret_shown", startOffsetMs, endOffsetMs }]);
    const inks = await Promise.all(frames.map(({ filePath }) => ink(readFileSync(filePath), "jpeg")));
    expect(before).toBeGreaterThan(0);
    expect(during).toBe(before);
    expect(inks.map(({ red }) => red)).toEqual(frames.map(() => 0));
    expect(inks.at(-1)?.green).toBeGreaterThan(10_000);
  });

  test("a recording ends although Chrome never takes the picture of a tab that left the front", async () => {
    await open(`<p id=p class=s>${CODE}</p>`);
    await session.startRecording();
    await Bun.sleep(300);
    const held = Promise.withResolvers<void>();
    const real = control.cdp.send.bind(control.cdp);
    const send = spyOn(control.cdp, "send").mockImplementation(((
      method: string,
      params: object,
      to: { signal?: AbortSignal } = {},
    ) => {
      if (method !== "Page.captureScreenshot" || !to.signal) return real(method, params, to);
      held.resolve();
      return takeTurn(new Promise(() => {}), to.signal);
    }) as never);
    await js(`p.className = ""; p.textContent = "Done"; 0`);
    await held.promise;
    send.mockRestore();
    const stopping = session.stopRecording();
    const { targetId } = await control.openTab();
    const { frames, gaps } = await stopping;
    await control.closeTab(targetId);
    expect(frames).toEqual([]);
    expect(gaps).toMatchObject([{ reason: "page_unanswered" }]);
  });
});
