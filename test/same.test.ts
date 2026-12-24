// SPDX-License-Identifier: Apache-2.0
// What a page or a script can do with plain Chrome it can do in a room: the same one tries it in both, and says the same.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { newBase, person } from "./help.ts";
import { tryScripts } from "./script.ts";

const base = newBase();
const js = (text: string) => new Response(text, { headers: { "content-type": "text/javascript" } });
const SCRIPTS: Record<string, string> = {
  "/service.js": `onactivate = (e) => e.waitUntil(clients.claim());
onfetch = (e) => { if (e.request.url.endsWith("/made")) e.respondWith(new Response("made")); };`,
  "/shared.js": `onconnect = ({ ports: [port] }) => fetch("/echo", { method: "POST", body: "shared" }).then((r) => r.text()).then((t) => port.postMessage(t));`,
  "/worker.js": `onmessage = async ({ data }) => { importScripts("/part.js"); postMessage(part + data + (await (await fetch("/echo", { method: "POST", body: "w" })).text())); };`,
  "/part.js": `self.part = "part ";`,
  "/module.js": `export const word = "module"; export const later = () => import("/later.js").then((m) => m.word);`,
  "/later.js": `export const word = "later";`,
  "/audio.js": `registerProcessor("quiet", class extends AudioWorkletProcessor { constructor() { super(); this.port.postMessage("audio"); } process() { return false; } });`,
  "/paint.js": `registerPaint("dot", class { paint() {} });`,
};
const SITE = `<!doctype html><title>Site</title><h1>Hello</h1><script>var here = 1</script>
<a href=/popup target=_blank>open</a> <a id=get href=/report>get</a> <iframe src=/press></iframe>
<form action=/upload method=post enctype=multipart/form-data><input id=file name=file type=file multiple><button>send</button></form>
<input id=word><select id=choice><option>a<option>b</select><div id=host></div>
<div id=from draggable=true>drag</div><div id=to ondragover="event.preventDefault()" ondrop="this.textContent = 'dropped'">to</div>
<div style="height: 3000px"></div><p id=low>low</p>
<script>host.attachShadow({ mode: "open" }).innerHTML = "<button>shadow</button>"</script>`;
const FILM = new Uint8Array(70 * 1024 * 1024);
const pace = Promise.withResolvers<URLSearchParams>();
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request, server) {
    const { pathname, searchParams } = new URL(request.url);
    const text = (body: BodyInit | null, headers: Record<string, string> = {}, status = 200) =>
      new Response(body, { status, headers: { "content-type": "text/plain", ...headers } });
    if (SCRIPTS[pathname]) return js(SCRIPTS[pathname]);
    if (pathname === "/socket" && server.upgrade(request)) return undefined;
    if (pathname === "/echo") return text(await request.arrayBuffer());
    if (pathname === "/pace") {
      pace.resolve(searchParams);
      return text(null);
    }
    if (pathname === "/form") {
      const form = await request.formData();
      const file = form.get("file") as File;
      return text(`${form.get("word")} ${file.name} ${(await file.text()).length}`);
    }
    if (pathname === "/across") {
      const allowed = { "access-control-allow-origin": "*", "access-control-allow-headers": "x-mine" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: allowed });
      if (searchParams.has("there")) return text(`there ${request.headers.get("x-mine")}`, allowed);
      return text(null, { ...allowed, location: "/across?there" }, 302);
    }
    if (pathname === "/method") return text(request.method, { "access-control-allow-origin": "*" });
    if (pathname === "/events")
      return text("data: one\n\ndata: two\n\n", { "content-type": "text/event-stream" });
    if (pathname === "/parts")
      return text(
        new ReadableStream({
          async start(to) {
            for (const part of ["a", "b", "c"]) {
              to.enqueue(new TextEncoder().encode(part));
              await Bun.sleep(50);
            }
            to.close();
          },
        }),
      );
    if (pathname === "/packed")
      return text(Bun.gzipSync(new TextEncoder().encode("packed ".repeat(1_000))), {
        "content-encoding": "gzip",
      });
    if (pathname === "/kept")
      return request.headers.get("if-none-match")
        ? new Response(null, { status: 304 })
        : text("kept", { etag: '"1"', "cache-control": "no-cache" });
    if (pathname === "/piece") return text("cde", { "content-range": "bytes 2-4/9" }, 206);
    if (pathname === "/hop") return text(null, { location: "/hop2", "set-cookie": "hop=1; Path=/" }, 302);
    if (pathname === "/hop2") return text(`cookie ${/hop=1/.test(request.headers.get("cookie") ?? "")}`);
    if (pathname === "/again") {
      await request.arrayBuffer();
      return text(null, { location: "/echo" }, 307);
    }
    if (pathname === "/locked")
      return request.headers.get("authorization")
        ? text("in")
        : text("who?", { "www-authenticate": 'Bearer realm="x"' }, 401);
    if (pathname === "/headers") {
      const [mine, language, agent, cookie] = ["x-mine", "accept-language", "user-agent", "cookie"].map(
        (name) => request.headers.get(name),
      );
      return Response.json({ mine, language, agent, cookie });
    }
    if (pathname === "/basic") {
      const given = request.headers.get("authorization")?.slice(6);
      return given ? text(atob(given)) : text("who?", { "www-authenticate": 'Basic realm="x"' }, 401);
    }
    if (pathname === "/report")
      return text("a,b\n1,2\n", { "content-disposition": 'attachment; filename="report.csv"' });
    if (pathname === "/favicon.ico") return new Response(null, { status: 404 });
    if (pathname === "/press")
      return text(`<button onclick="this.textContent = 'pressed'">press</button>`, {
        "content-type": "text/html",
      });
    if (pathname === "/upload") {
      const files = (await request.formData()).getAll("file") as File[];
      return text(`<p id=got>${files.map(({ name, size }) => `${name} ${size}`)}</p>`, {
        "content-type": "text/html",
      });
    }
    if (pathname === "/film")
      return request.method === "HEAD"
        ? new Response(null, { headers: { "content-length": String(FILM.length) } })
        : new Response(FILM, { headers: { "content-type": "video/mp4" } });
    if (pathname === "/nothing") return new Response(null, { status: 204 });
    if (pathname === "/inner")
      return text(`<script>parent.postMessage("inner " + (window.origin === "null"), "*")</script>`, {
        "content-type": "text/html",
      });
    if (pathname === "/popup")
      return text(`<title>Popup</title><script>opener.postMessage("popup", "*"); close()</script>`, {
        "content-type": "text/html",
      });
    return text(SITE, {
      "content-type": "text/html",
      "cross-origin-opener-policy": searchParams.has("isolated") ? "same-origin" : "unsafe-none",
      "cross-origin-embedder-policy": searchParams.has("isolated") ? "require-corp" : "unsafe-none",
    });
  },
  websocket: { message: (socket, message) => void socket.send(message) },
});
const start = `http://127.0.0.1:${site.port}`;
/** What does not work in plain Chrome either proves nothing. */
const failures = (said: Record<string, string>) =>
  Object.entries(said).filter(([, word]) => /^(?:nothing in|failed)/.test(word));
afterAll(() => site.stop(true));

/** Runs in the page. Whatever does not answer in time says so, instead of holding up the others. */
const tryAll = async () => {
  const post = (url: string, body: BodyInit) =>
    fetch(url, { method: "POST", body }).then((answer) => answer.text());
  const once = (from: EventTarget, name = "message") =>
    new Promise<MessageEvent>((done) =>
      from.addEventListener(name, (event) => done(event as MessageEvent), { once: true }),
    );
  const says = async (from: EventTarget) => (await once(from)).data;
  const saysPort = (port: MessagePort) => {
    port.start();
    return says(port);
  };
  const add = <T extends HTMLElement>(tag: string, set: object) => {
    const element = Object.assign(document.createElement(tag), set) as T;
    document.body.append(element);
    return element;
  };
  const cases: Record<string, () => unknown> = {
    sharedWorker: () => saysPort(new SharedWorker("/shared.js").port),
    worker() {
      const worker = new Worker("/worker.js");
      worker.postMessage("work ");
      return says(worker);
    },
    workerOfWorker: () =>
      says(
        new Worker(
          URL.createObjectURL(
            new Blob([
              `new Worker(URL.createObjectURL(new Blob(["postMessage('deep')"]))).onmessage = (e) => postMessage(e.data);`,
            ]),
          ),
        ),
      ),
    async module() {
      const { word, later } = await import(`${location.origin}/module.js`);
      return word + (await later());
    },
    async audioWorklet() {
      const audio = new OfflineAudioContext(1, 128, 44_100);
      await audio.audioWorklet.addModule("/audio.js");
      return saysPort(new AudioWorkletNode(audio, "quiet").port);
    },
    paintWorklet: () =>
      (CSS as unknown as { paintWorklet: { addModule(url: string): Promise<void> } }).paintWorklet
        .addModule("/paint.js")
        .then(() => "painted"),
    socket: async () => {
      const socket = new WebSocket(`${location.origin.replace("http", "ws")}/socket`);
      await once(socket, "open");
      socket.send("over a socket");
      return says(socket);
    },
    events: () => says(new EventSource("/events")),
    async parts() {
      const { body } = await fetch("/parts");
      let all = "";
      for (const reader = body?.getReader(), read = new TextDecoder(); ; ) {
        const { value, done } = (await reader?.read()) ?? { done: true };
        if (done) return all;
        all += read.decode(value);
      }
    },
    large: async () => (await post("/echo", "x".repeat(3_000_000))).length,
    bytes: async () =>
      new Uint8Array(
        await (await fetch("/echo", { method: "POST", body: new Uint8Array([0, 200, 255]) })).arrayBuffer(),
      ).join(),
    letters: () => post("/echo", "é 漢 🙂"),
    form() {
      const form = new FormData();
      form.set("word", "é");
      form.set("file", new File(["y".repeat(70_000)], "naïve.txt"));
      return post("/form", form);
    },
    methods: async () =>
      (
        await Promise.all(
          ["PUT", "PATCH", "DELETE", "OPTIONS"].map((method) =>
            fetch("/method", { method }).then((answer) => answer.text()),
          ),
        )
      ).join(),
    head: async () => (await fetch("/method", { method: "HEAD" })).status,
    howLarge: async () => (await fetch("/film", { method: "HEAD" })).headers.get("content-length"),
    film: async () => (await (await fetch("/film")).arrayBuffer()).byteLength,
    xhr() {
      const request = new XMLHttpRequest();
      request.open("POST", "/echo", false);
      request.send("at once");
      return request.responseText;
    },
    keepalive: async () => (await fetch("/echo", { method: "POST", body: "k", keepalive: true })).status,
    beacon: () => navigator.sendBeacon("/echo", "b"),
    async packed() {
      return (await (await fetch("/packed")).text()).length;
    },
    async kept() {
      const twice = [];
      for (let i = 0; i < 2; i += 1) twice.push(await (await fetch("/kept")).text());
      return twice.join();
    },
    async piece() {
      const answer = await fetch("/piece", { headers: { range: "bytes=2-4" } });
      return `${answer.status} ${answer.headers.get("content-range")} ${await answer.text()}`;
    },
    async hop() {
      const answer = await fetch("/hop");
      return `${answer.redirected} ${new URL(answer.url).pathname} ${await answer.text()}`;
    },
    again: () => post("/again", "sent on"),
    across: () =>
      fetch(`${location.origin.replace("127.0.0.1", "localhost")}/across`, {
        headers: { "x-mine": "yes" },
      }).then((answer) => answer.text()),
    byHand: async () => (await fetch("/hop", { redirect: "manual" })).type,
    async locked() {
      const [no, yes] = await Promise.all([
        fetch("/locked"),
        fetch("/locked", { headers: { authorization: "Bearer x" } }),
      ]);
      return `${no.status} ${await yes.text()}`;
    },
    nothing: async () => (await fetch("/nothing")).status,
    stopped: () =>
      fetch("/parts", { signal: AbortSignal.timeout(50) })
        .then((answer) => answer.text())
        .catch((error) => error.name),
    unreachable: () => fetch("http://127.0.0.1:1/").catch((error) => error.name),
    frame: () => {
      add("iframe", { src: "/inner" });
      return says(window);
    },
    sandboxedFrame: () => {
      const frame = add<HTMLIFrameElement>("iframe", {});
      frame.sandbox.add("allow-scripts");
      frame.src = "/inner";
      return says(window);
    },
    popup: () => {
      const heard = says(window);
      window.open("/popup");
      return heard;
    },
    database: () =>
      new Promise((done, fail) => {
        const opening = indexedDB.open("shop", 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore("cart").put("two", "apples");
        opening.onerror = () => fail(opening.error);
        opening.onsuccess = () => {
          const read = opening.result.transaction("cart").objectStore("cart").get("apples");
          read.onsuccess = () => done(read.result);
        };
      }),
    async cache() {
      const cache = await caches.open("v1");
      await cache.add("/kept");
      return (await cache.match("/kept"))?.text();
    },
    async files() {
      const folder = await navigator.storage.getDirectory();
      const to = await (await folder.getFileHandle("a.txt", { create: true })).createWritable();
      await to.write("a file");
      await to.close();
      return (await (await folder.getFileHandle("a.txt")).getFile()).text();
    },
    storage() {
      localStorage.setItem("a", "1");
      sessionStorage.setItem("b", "2");
      // biome-ignore lint/suspicious/noDocumentCookie: that it works is what is tried
      document.cookie = "c=3";
      return [localStorage.getItem("a"), sessionStorage.getItem("b"), /c=3/.test(document.cookie)].join();
    },
    locks: () => navigator.locks.request("one", () => "locked"),
    channel() {
      const heard = says(new BroadcastChannel("room"));
      new BroadcastChannel("room").postMessage("heard");
      return heard;
    },
    async digest() {
      const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("x"));
      return new Uint8Array(bytes).slice(0, 4).join();
    },
    async wasm() {
      const { instance } = await WebAssembly.instantiate(
        // (func (export "f") (result i32) i32.const 42)
        new Uint8Array([
          0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4,
          0, 65, 42, 11,
        ]),
      );
      return (instance.exports.f as () => number)();
    },
    async canvas() {
      const canvas = new OffscreenCanvas(2, 2);
      const pen = canvas.getContext("2d");
      pen?.fillRect(0, 0, 2, 2);
      return (await createImageBitmap(await canvas.convertToBlob())).width;
    },
    webgl: () => Boolean(document.createElement("canvas").getContext("webgl2")),
    peers: async () => {
      const peer = new RTCPeerConnection();
      peer.createDataChannel("x");
      return (await peer.createOffer()).type;
    },
    async permissions() {
      const names = ["geolocation", "notifications", "camera"] as PermissionName[];
      return (await Promise.all(names.map((name) => navigator.permissions.query({ name }))))
        .map(({ state }) => state)
        .join();
    },
    about: () =>
      [navigator.webdriver, navigator.languages.length > 0, isSecureContext, devicePixelRatio].join(),
    // Last, as it stands between the page and everything after it.
    async serviceWorker() {
      await navigator.serviceWorker.register("/service.js");
      await navigator.serviceWorker.ready;
      while (!navigator.serviceWorker.controller) await new Promise((done) => setTimeout(done, 20));
      return fetch("/made").then((answer) => answer.text());
    },
  };
  const said: Record<string, string> = {};
  // One after the other: some hear what others say.
  for (const [name, what] of Object.entries(cases))
    said[name] = await Promise.race([
      Promise.resolve()
        .then(what)
        .then(String, (error) => `failed: ${error}`),
      new Promise<string>((done) => setTimeout(done, 4_000, "nothing in 4 s")),
    ]);
  return said;
};

for (const [name, options, before, but] of [
  ["a page", [], "", {}],
  [
    "a page whose answers are looked through for secrets",
    ["--secret", `WORD@${start}`],
    `await page.evaluate((word) => fetch("/echo", { method: "POST", body: word }), process.env.WORD);`,
    // A secret could be in two of them, half in each.
    { piece: "failed: TypeError: Failed to fetch" },
  ],
] as const)
  test(`${name} can do in a room what it can in plain Chrome`, async () => {
    const { folder, run } = person(join(base, options.length ? "secret" : "plain"), {
      WORD: "a-word-for-this-site",
    });
    const tryBoth = `const said = await page.evaluate(${tryAll});
await page.goto("${start}/?isolated"); said.isolated = await page.evaluate(() => String(crossOriginIsolated));`;
    const inPlain = async () => {
      const browser = await chromium.launch({ channel: "chrome" });
      const page = await browser.newPage();
      await page.goto(start);
      const AsyncFunction = tryAll.constructor as FunctionConstructor;
      const said = await new AsyncFunction("page", `${tryBoth} return said;`)(page);
      await browser.close();
      return said;
    };
    const inRoom = async () => {
      await run("open", start, "--allow", start.replace("127.0.0.1", "localhost"), ...options);
      writeFileSync(
        join(folder, "all.mjs"),
        `import { page } from "belljar"; ${before} ${tryBoth} console.log(JSON.stringify(said)); process.exit();`,
      );
      const said = JSON.parse(await run("run", "bun", "all.mjs"));
      await run("close");
      return said;
    };
    const [plain, room] = await Promise.all([inPlain(), inRoom()]);
    expect(room).toEqual({ ...plain, ...but });
    expect(failures(plain)).toEqual([]);
  }, 60_000);

test("a script can do in a room what it can with plain Chrome", async () => {
  const inPlain = async () => {
    const folder = join(base, "by-itself");
    mkdirSync(folder);
    const browser = await chromium.launch({ channel: "chrome" });
    const said = await tryScripts(await (await browser.newContext()).newPage(), start, folder);
    await browser.close();
    return said;
  };
  const inRoom = async () => {
    const { folder, run } = person(join(base, "script"));
    await run("open", start);
    cpSync(join(import.meta.dir, "script.ts"), join(folder, "script.ts"));
    writeFileSync(
      join(folder, "all.ts"),
      `import { page } from "belljar"; import { tryScripts } from "./script.ts";
console.log(JSON.stringify(await tryScripts(page, "${start}", "."))); process.exit();`,
    );
    const said = JSON.parse(await run("run", "bun", "all.ts"));
    await run("close");
    return said;
  };
  const [plain, room] = await Promise.all([inPlain(), inRoom()]);
  expect(room).toEqual(plain);
  expect(failures(plain)).toEqual([]);
}, 90_000);

test("a page behind another goes on as fast, also while no program is there", async () => {
  const { folder, run } = person(join(base, "behind"));
  await run("open", start);
  writeFileSync(
    join(folder, "a.mjs"),
    `import { context, page } from "belljar"; await page.evaluate(() => void setTimeout(async () => {
  const from = performance.now(); for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 10));
  await fetch("/pace?" + new URLSearchParams({ seen: document.visibilityState, ms: performance.now() - from })); }, 1000));
await (await context.newPage()).bringToFront(); process.exit();`,
  );
  await run("run", "bun", "a.mjs");
  const said = await pace.promise;
  expect(said.get("seen")).toBe("hidden");
  // Chrome gives a page that it holds back one timer a second.
  expect(Number(said.get("ms"))).toBeLessThan(10_000);
  await run("close");
}, 60_000);
