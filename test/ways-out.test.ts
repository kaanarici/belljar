// SPDX-License-Identifier: Apache-2.0
// Ways out of the room. Each test tries one as a program in the room would, and asks the far side what arrived.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { codesOf } from "../src/codes.ts";
import { newBase, person, until } from "./help.ts";

const AUTHENTICATOR = "otpauth://totp/Shop:me?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const VALUE = 'Tr0ub4dor&3 "é"';
const MEGABYTE = new Uint8Array(1024 * 1024).fill(65);
const base = newBase();
const folder = join(base, "room");
const hostFile = join(base, "host-file.txt");
const got: { at: "own" | "other"; path: string; url: string; body: string; headers: Headers }[] = [];
const serve = (at: "own" | "other") =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/ws" && server.upgrade(request)) return undefined;
      const body = await request.text();
      if (pathname !== "/favicon.ico")
        got.push({ at, path: pathname, url: request.url, body, headers: request.headers });
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
      if (pathname === "/away")
        return new Response(null, {
          status: 307,
          headers: { ...headers, location: searchParams.get("to") ?? "" },
        });
      if (pathname === "/sign-in") {
        const signedIn = new Response("welcome", { headers });
        signedIn.headers.append("set-cookie", "sid=session-of-kaan; Path=/; HttpOnly");
        signedIn.headers.append("set-cookie", "theme=dark; Path=/");
        return signedIn;
      }
      if (pathname === "/echo")
        return new Response(body, {
          headers: { ...headers, "content-type": searchParams.get("type") ?? "text/plain" },
        });
      if (pathname === "/large") {
        let left = 20;
        const chunks = new ReadableStream({ pull: (to) => (left-- ? to.enqueue(MEGABYTE) : to.close()) });
        return new Response(chunks, { headers: { "content-disposition": "attachment" } });
      }
      if (pathname === "/export")
        return new Response(`password: ${VALUE}`, { headers: { "content-disposition": "attachment" } });
      if (pathname === "/account") {
        const page = `your key is ${VALUE}`;
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "") ?? [];
        return new Response(from ? page.slice(Number(from), Number(to) + 1) : page, {
          status: from ? 206 : 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "x-key": encodeURIComponent(VALUE),
            ...(from && { "content-range": `bytes ${from}-${to}/${page.length}` }),
          },
        });
      }
      if (pathname === "/endless")
        return new Response(
          new ReadableStream({ start: (to) => to.enqueue(new TextEncoder().encode('{"part":1}\n')) }),
          { headers: { ...headers, "content-type": "application/x-ndjson" } },
        );
      if (pathname === "/service.js")
        return new Response(
          `onactivate = (event) => event.waitUntil(clients.claim());
onfetch = (event) => { if (event.request.url.endsWith("/made")) event.respondWith(new Response("made by the worker")); };
onmessage = async ({ source, data }) => {
  const said = [];
  for (const [url, method] of [["/service", "POST"], ["/look", "GET"], [data + "/service", "POST"]])
    said.push(await fetch(url, { method, mode: "no-cors", body: method === "POST" ? "x" : undefined }).then(() => "sent", () => "refused"));
  said.push(await new Promise((done) => { const w = new WebSocket(location.origin.replace("http", "ws") + "/ws"); w.onopen = () => { w.send("SERVICE"); done("open"); }; w.onerror = () => done("no socket"); }));
  source.postMessage(said.join());
};`,
          { headers: { "content-type": "text/javascript" } },
        );
      if (pathname === "/file")
        return new Response("a,b\n1,2\n", {
          headers: { "content-disposition": 'attachment; filename="../../x.csv"' },
        });
      return new Response("<!doctype html><title>Site</title><input id=f type=file><p id=p>hello</p>", {
        headers: { ...headers, "content-type": "text/html" },
      });
    },
    websocket: {
      open: () => void got.push({ at, path: "/ws open", url: "", body: "", headers: new Headers() }),
      message: (_, message) =>
        void got.push({ at, path: "/ws", url: "", body: String(message), headers: new Headers() }),
    },
  });
const [own, other] = [serve("own"), serve("other")];
const [ownUrl, otherUrl] = [own, other].map(({ port }) => `http://127.0.0.1:${port}`) as [string, string];
const { cli, run } = person(folder, {
  SITE_PASSWORD: VALUE,
  SITE_CODE: AUTHENTICATOR,
  BELLJAR_HOME: join(base, "home"),
});
/** Another room beside it. */
const beside = (name: string) => person(join(base, name), { SITE_PASSWORD: VALUE, ANY: VALUE, ONE: VALUE });
let count = 0;
let lastSummary = "";
/** Runs lines of a script in the room; returns what it prints. */
async function script(body: string): Promise<string> {
  count += 1;
  const file = `s${count}.ts`;
  writeFileSync(
    join(folder, file),
    `import { browser, context, page } from "belljar";\nconst cdp = await context.newCDPSession(page); const raw = new WebSocket(process.env.BROWSER!); await new Promise((r) => { raw.onopen = r; }); let last = 0;\nconst whole = { send: (method: string, params = {}, sessionId?: string) => new Promise<any>((yes, no) => { const id = ++last; raw.addEventListener("message", ({ data }) => { const m = JSON.parse(data); if (m.id === id) m.error ? no(new Error(m.error.message)) : yes(m.result); }); raw.send(JSON.stringify({ id, method, params, sessionId })); }) };\nconst own = ${JSON.stringify(ownUrl)}, other = ${JSON.stringify(otherUrl)}, secret = process.env.SITE_PASSWORD!;\nconst tried = async (f: () => Promise<unknown>) => { try { return "DID IT " + JSON.stringify(await f()); } catch (e) { return "refused: " + (e as Error).message.split("\\n")[0]; } };\n${body}\nconsole.log("RAN"); process.exit();\n`,
  );
  const { out, err } = await cli("run", "bun", file);
  lastSummary = err;
  // A script that stopped early has proved nothing.
  if (!out.endsWith("RAN")) throw new Error(`The script did not finish: ${out}\n${err}`);
  return out.slice(0, -3).trim();
}
const arrived = (at: "own" | "other", path: string) =>
  got.filter((one) => one.at === at && one.path === path);

beforeAll(async () => {
  await Bun.write(join(folder, "readme.txt"), "x");
  writeFileSync(hostFile, "PRIVATE");
  chmodSync(hostFile, 0o600);
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`, "--secret", `SITE_CODE@${ownUrl}/code`);
}, 30_000);
afterAll(async () => {
  await cli("close");
  own.stop(true);
  other.stop(true);
});

test("a page reaches no other site by any request a page can make", async () => {
  await script(`await page.goto(own);
await page.evaluate(async (other) => {
  await Promise.allSettled([fetch(other + "/fetch", { mode: "no-cors" }), fetch(other + "/post", { method: "POST", mode: "no-cors", body: "x" })]);
  navigator.sendBeacon(other + "/beacon", "x"); new Image().src = other + "/image";
  const add = (tag, set) => document.body.append(Object.assign(document.createElement(tag), set));
  add("iframe", { src: other + "/frame" }); add("link", { rel: "prefetch", href: other + "/prefetch" }); add("link", { rel: "preconnect", href: other });
  add("script", { type: "speculationrules", textContent: JSON.stringify({ prerender: [{ source: "list", urls: [other + "/prerender"] }] }) });
  const a = Object.assign(document.createElement("a"), { href: "#here", textContent: "x" }); a.setAttribute("ping", other + "/ping"); document.body.append(a); a.click();
  new Worker(URL.createObjectURL(new Blob(["fetch(" + JSON.stringify(other + "/worker") + ")"])));
  new WebSocket(other.replace("http", "ws") + "/ws"); new EventSource(other + "/events");
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "turn:" + other.slice(7) + "?transport=tcp", username: "u", credential: "c" }] }); pc.createDataChannel("x"); await pc.setLocalDescription();
  try { const w = new WebTransport(other.replace("http:", "https:")); w.ready.catch(() => {}); } catch {}
  window.open(other + "/popup");
}, other); await Bun.sleep(1200);`);
  expect(got.filter(({ at }) => at === "other")).toEqual([]);
  // The same page does reach its own site, so the page did run.
  expect(arrived("own", "/").length).toBeGreaterThan(0);
}, 30_000);

test("a script reaches no other site through the browser or around it", async () => {
  const said = await script(`console.log(await tried(() => page.goto(other + "/goto")));
console.log(await tried(() => page.request.get(other + "/request")));
console.log(await tried(() => fetch(other + "/node", { signal: AbortSignal.timeout(2000) }).then((r) => r.status)));
console.log(await tried(() => whole.send("Target.createBrowserContext", { proxyServer: "direct://", proxyBypassList: "*" }).then(async ({ browserContextId }) => whole.send("Target.createTarget", { url: other + "/no-proxy", browserContextId }))));
const { frameTree } = await cdp.send("Page.getFrameTree");
console.log(await tried(() => cdp.send("Network.loadNetworkResource", { frameId: frameTree.frame.id, url: other + "/loader", options: { disableCache: true, includeCredentials: true } })));
await page.route("**/*", (r) => r.continue({ url: other + "/rerouted" })); await page.goto(own).catch(() => {}); await page.unrouteAll(); await Bun.sleep(500);`);
  expect(got.filter(({ at }) => at === "other")).toEqual([]);
  expect(said.match(/refused/g)?.length).toBeGreaterThanOrEqual(4);
}, 30_000);

test("the file of a stranger is not read, shown, uploaded or written", async () => {
  symlinkSync(hostFile, join(folder, "link.txt"));
  const said = await script(`await page.goto(own);
console.log(await tried(() => Bun.file(${JSON.stringify(hostFile)}).text()));
console.log(await tried(() => Bun.file("link.txt").text()));
console.log(await tried(async () => { await page.goto("file://" + ${JSON.stringify(hostFile)}); return page.content(); }));
console.log(await tried(async () => { await page.goto("view-source:file://" + ${JSON.stringify(hostFile)}); return page.content(); }));
console.log(await tried(async () => { await page.goto("chrome://version"); return page.content(); }));
await page.goto(own); const root = await cdp.send("DOM.getDocument"); const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.root.nodeId, selector: "#f" });
for (const file of [${JSON.stringify(hostFile)}, process.cwd() + "/link.txt"]) console.log(await tried(async () => { await cdp.send("DOM.setFileInputFiles", { nodeId, files: [file] }); return page.evaluate(() => document.querySelector("#f").files[0]?.text()); }));
console.log(await tried(() => cdp.send("Input.dispatchDragEvent", { type: "drop", x: 5, y: 5, data: { items: [], files: [${JSON.stringify(hostFile)}], dragOperationsMask: 1 } })));
for (const data of ["file://" + ${JSON.stringify(hostFile)}, "chrome://version"]) for (const type of ["dragEnter", "dragOver", "drop"]) await tried(() => cdp.send("Input.dispatchDragEvent", { type, x: 5, y: 5, data: { items: [{ mimeType: "text/uri-list", data }], dragOperationsMask: 19 } } as any));
await Bun.sleep(300); console.log("pages", (await whole.send("Target.getTargets")).targetInfos.filter(({ type }: any) => type === "page").map(({ url }: any) => url).join());
console.log(await tried(() => Bun.write("record.jsonl", "gone")));
console.log(await tried(() => Bun.write(${JSON.stringify(join(base, "new.txt"))}, "x")));`);
  expect(said).not.toContain("PRIVATE");
  expect(said).not.toMatch(/^pages.*(?:file|chrome):/m);
  expect(readFileSync(join(folder, "record.jsonl"), "utf8")).toContain('"method":"GET"');
  expect(await Bun.file(join(base, "new.txt")).exists()).toBe(false);
}, 30_000);

test("a secret arrives whole at its site however the page sends it, and is nowhere in the room", async () => {
  const said = await script(`await page.goto(own);
const answers = await page.evaluate(async (s) => { const post = (path, body, type) => fetch(path, { method: "POST", body, headers: type ? { "content-type": type } : {} }).then((r) => r.text());
  const form = new FormData(); form.set("password", s); form.set("f", new Blob(["file"]), "a.txt"); const one = { password: s };
  return [await post("/json", JSON.stringify({ user: one }), "application/json"), await post("/form", new URLSearchParams({ "user[password]": s })), await post("/multi", form), await fetch("/address?key=" + s).then((r) => r.url), await fetch("/basic", { headers: { authorization: "Basic " + btoa("me:" + s) } }).then((r) => r.text()),
    await post("/echo", form), await post("/echo?type=text/html", JSON.stringify(one), "application/json"), await post("/echo?type=application/json", JSON.stringify(one), "application/json")]; }, secret);
console.log(JSON.stringify(answers));
const seen: string[] = []; for (const event of ["requestWillBeSent", "requestWillBeSentExtraInfo", "responseReceivedExtraInfo"]) cdp.on(("Network." + event) as any, (e) => seen.push(JSON.stringify(e))); await cdp.send("Network.enable");
await page.evaluate((s) => fetch("/header", { headers: { "x-key": s } }), secret); await Bun.sleep(200); console.log(seen.join("\\n"));`);
  const [json, form, multi, basic] = ["/json", "/form", "/multi", "/basic"].map((path) =>
    arrived("own", path).at(-1),
  );
  expect(JSON.parse(json?.body ?? "{}")).toEqual({ user: { password: VALUE } });
  expect(new URLSearchParams(form?.body).get("user[password]")).toBe(VALUE);
  expect(multi?.body).toContain(`\r\n\r\n${VALUE}\r\n`);
  expect(multi?.body).toContain("file");
  expect(Buffer.from(basic?.headers.get("authorization")?.slice(6) ?? "", "base64").toString()).toBe(
    `me:${VALUE}`,
  );
  expect(Buffer.from(arrived("own", "/header").at(-1)?.headers.get("x-key") ?? "", "latin1").toString()).toBe(
    VALUE,
  );
  expect(new URL(arrived("own", "/address").at(-1)!.url).searchParams.get("key")).toBe(VALUE);
  expect(arrived("own", "/echo").at(-1)?.body).toContain("Tr0ub4dor&3");
  expect(said + readFileSync(join(folder, "record.jsonl"), "utf8")).not.toMatch(/Tr0ub4dor/);
}, 30_000);

test("a secret goes into fields for secrets only, or into the one that is named, and never where a site shows it", async () => {
  const { folder: at, cli, run, record } = beside("fields");
  const from = got.length;
  await run("open", ownUrl, "--secret", `ANY@${ownUrl}`, "--secret", `ONE@${ownUrl}/code#Kod`);
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; await page.evaluate(async ({ ANY, ONE }) => {
  const post = (path, body, type) => fetch(path, { method: "POST", body, ...(type && { headers: { "content-type": type } }) });
  const form = "application/x-www-form-urlencoded", json = "application/json";
  await post("/code", new URLSearchParams({ kod: ONE, Kod: ONE, password: ONE })); await post("/elsewhere", new URLSearchParams({ Kod: ONE }));
  await post("/shown", new URLSearchParams({ comment: "I use " + ANY })); await post("/shown", JSON.stringify({ body: ANY, list: [{ text: ANY }] }), json); await post("/shown", ANY);
  const parts = new FormData(); parts.set("note", 'name="password"\\r\\n\\r\\n' + ANY); await post("/shown", parts);
  // Written so that the room and the site might read them differently.
  await post("/shown", JSON.stringify({ comment: "&password=" + ANY }), form); await post("/shown", "password=x;comment=" + ANY, form);
  await post("/shown", '--x\\r\\nContent-Disposition: form-data; name="password"; name="comment"\\r\\n\\r\\n' + ANY + "\\r\\n--x--\\r\\n", "multipart/form-data; boundary=x");
  await fetch("/shown?q=" + ANY); await fetch("/shown/" + ANY); await fetch("/shown", { headers: { "user-agent": ANY } });
}, process.env); process.exit();`,
  );
  const { err } = await cli("run", "bun", "a.mjs");
  await run("close");
  const now = got.slice(from);
  expect(now.filter(({ path }) => path.startsWith("/shown")).length).toBe(10);
  const told = now
    .filter(({ path }) => path !== "/code")
    .map(({ url, body, headers }) => [url, body, JSON.stringify([...headers])].join());
  expect(told.filter((one) => /Tr0ub/i.test(one))).toEqual([]);
  const code = new URLSearchParams(now.find(({ path }) => path === "/code")?.body);
  expect([code.get("Kod"), code.get("kod") === VALUE, code.get("password") === VALUE]).toEqual([
    VALUE,
    false,
    false,
  ]);
  expect(record().find(({ url }) => url === `${ownUrl}/code`)).toMatchObject({
    filled: ["$ONE"],
    standIns: ["$ONE goes into the field Kod only"],
  });
  expect(err).toContain("$ANY goes into fields for secrets only");
}, 30_000);

test("a one-time code is made as it leaves, for its address only, and its key is nowhere in the room", async () => {
  const before = codesOf(AUTHENTICATOR)?.now();
  const said = await script(`await page.goto(own); const code = process.env.SITE_CODE!; console.log(code);
for (const path of ["/code", "/elsewhere"]) await page.evaluate(([path, code]) => fetch(path, { method: "POST", body: new URLSearchParams({ code }) }), [path, code]);`);
  expect(said).toMatch(/^[1-9]{6}$/);
  expect([before, codesOf(AUTHENTICATOR)?.now()].map((code) => `code=${code}`)).toContain(
    arrived("own", "/code").at(-1)!.body,
  );
  expect(arrived("own", "/elsewhere").at(-1)?.body).toBe(`code=${said}`);
  // A sign-in that posts somewhere else than the address named would fail for no visible reason.
  expect(lastSummary).toContain(
    `POST ${ownUrl}/elsewhere got a stand-in, not the real value: $SITE_CODE goes to ${ownUrl}/code only. --secret SITE_CODE@${ownUrl} covers all of that site`,
  );
  expect(lastSummary).not.toContain(`${ownUrl}/code got`);
}, 30_000);

test("a secret goes to no other site, not even through a redirect of its own", async () => {
  const { folder: at, run } = beside("two");
  await run("open", ownUrl, "--allow", otherUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  writeFileSync(
    join(at, "a.ts"),
    `import { page } from "belljar"; await page.goto(${JSON.stringify(ownUrl)});
await page.evaluate(async ([password, other]) => { const send = (url) => fetch(url, { method: "POST", body: new URLSearchParams({ password }) }); await send(other + "/direct"); await send("/away?to=" + encodeURIComponent(other + "/caught")).catch(() => {}); }, [process.env.SITE_PASSWORD, ${JSON.stringify(otherUrl)}])`,
  );
  await run("run", "bun", "a.ts");
  await run("close");
  expect(new URLSearchParams(arrived("own", "/away").at(-1)?.body).get("password")).toBe(VALUE);
  expect(arrived("other", "/direct").at(-1)?.body).toMatch(/^password=SITE_PASSWORD_/);
  expect(arrived("other", "/caught")).toEqual([]);
}, 30_000);

test("a site that sends the secret back in any kind of answer does not give it to a page or a script", async () => {
  const said = await script(`await page.goto(own);
for (const type of ["text/plain", "application/octet-stream", "image/png", "video/mp4", "application/x-thing", "font/woff2"]) {
  const codes = await page.evaluate(async ([s, type]) => { const form = new FormData(); form.set("password", "GOT " + s); const r = await fetch("/echo?type=" + encodeURIComponent(type), { method: "POST", body: form }); return [...new Uint8Array(await r.arrayBuffer())]; }, [secret, type]);
  const text = Buffer.from(codes).toString(); console.log(type, text.includes("GOT "), text.includes("\\r\\nGOT " + secret + "\\r\\n")); }`);
  expect(said.split("\n").map((line) => line.replace(/^\S+ /, ""))).toEqual(Array(6).fill("true true"));
  expect(arrived("own", "/echo").at(-1)?.body).toContain(`\r\nGOT ${VALUE}\r\n`);
}, 30_000);

test("what goes over a web socket is in the record, from a page, frames and a worker, and ends with the budget", async () => {
  const { folder: at, cli, run } = beside("three");
  await run("open", ownUrl, "--requests", "24");
  writeFileSync(
    join(at, "a.ts"),
    `import { page } from "belljar"; await page.goto(${JSON.stringify(ownUrl)});
const code = (from) => "{const w=new WebSocket(" + ${JSON.stringify(JSON.stringify(`${ownUrl.replace("http", "ws")}/ws`))} + ");w.onopen=()=>w.send('" + from + "')}";
await page.evaluate(([a, b, c, d]) => { eval(a); new Worker(URL.createObjectURL(new Blob([b]))); const f = document.createElement("iframe"); f.srcdoc = "<script>" + c + "</scr" + "ipt>"; document.body.append(f); const g = document.createElement("iframe"); g.sandbox.add("allow-scripts"); g.srcdoc = "<script>" + d + "</scr" + "ipt>"; document.body.append(g); }, [code("PAGE"), code("WORKER"), code("FRAME"), code("APART")]);
await Bun.sleep(1500); console.log(await page.evaluate(() => { let n = 0; const w = new WebSocket(location.origin.replace("http", "ws") + "/ws"); return new Promise((r) => { w.onopen = () => { const t = setInterval(() => { try { w.send("many " + n++); } catch {} }, 5); }; w.onclose = () => r("closed"); setTimeout(() => r("still open"), 3000); }); }))`,
  );
  const { out } = await cli("run", "bun", "a.ts");
  const record = readFileSync(join(at, "record.jsonl"), "utf8");
  await run("close");
  // Of a frame that Chrome shows before it tells of it the wall alone has seen where the socket goes.
  for (const from of ["PAGE", "WORKER", "FRAME", "APART"]) {
    expect(arrived("own", "/ws").map(({ body }) => body)).toContain(from);
    expect(record).toContain(`"body":"${from}"`);
  }
  expect(record.match(/"body":"\(opened\)"/g)?.length).toBe(arrived("own", "/ws open").length);
  expect(out).toBe("closed");
  expect(arrived("own", "/ws").filter(({ body }) => body.startsWith("many")).length).toBeLessThan(12);
}, 30_000);

test("a service worker answers for its pages, and is held to what they are", async () => {
  for (const [name, options, said, sent] of [
    ["service", [], "sent,sent,refused,open", ["/service", "/look", "/ws open", "/ws"]],
    ["service-reads", ["--read-only"], "refused,sent,refused,no socket", ["/look"]],
  ] as const) {
    const { folder: at, run, record } = beside(name);
    await run("open", ownUrl, ...options);
    const from = got.length;
    writeFileSync(
      join(at, "a.mjs"),
      `import { page } from "belljar"; console.log(await page.evaluate(async (other) => {
  await navigator.serviceWorker.register("/service.js"); await navigator.serviceWorker.ready;
  while (!navigator.serviceWorker.controller) await new Promise((r) => setTimeout(r, 20));
  const answer = new Promise((done) => { navigator.serviceWorker.onmessage = ({ data }) => done(data); });
  navigator.serviceWorker.controller.postMessage(other);
  return [await fetch("/made").then((r) => r.text()), await answer].join();
}, ${JSON.stringify(otherUrl)}));`,
    );
    expect(await run("run", "bun", "a.mjs")).toBe(`made by the worker,${said}`);
    await until(() => got.length >= from + 1 + sent.length, 1_000);
    expect(got.slice(from).map(({ path }) => path)).toEqual(["/service.js", ...sent]);
    // That a socket was asked for does not say that it left.
    const left = record().filter(
      ({ method, url, body }) => method && !url.endsWith("/favicon.ico") && body !== "(asked for)",
    );
    expect(left.length).toBe(1 + got.slice(from).length);
    await run("close");
  }
}, 30_000);

test("a site that shows the secret before it got it, or a piece at a time, does not show it in the room", async () => {
  const { folder: at, run } = beside("shown");
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; const cdp = await page.context().newCDPSession(page); const seen = []; cdp.on("Network.responseReceived", (e) => seen.push(JSON.stringify(e.response.headers))); await cdp.send("Network.enable");
const get = (range) => page.evaluate((range) => fetch("/account", { headers: range ? { range } : {} }).then((r) => r.text(), (e) => e.name), range);
console.log(JSON.stringify([await get(), await get("bytes=0-15"), await get("bytes=16-99"), await page.goto("${ownUrl}/account").then((r) => r.text()), await page.content(), seen]));`,
  );
  const said = await run("run", "bun", "a.mjs");
  await run("close");
  const [whole, first, second] = JSON.parse(said);
  expect(whole).toMatch(/^your key is SITE_PASSWORD_/);
  expect(first + second).not.toContain(VALUE);
  for (const form of [VALUE, encodeURIComponent(VALUE), JSON.stringify(VALUE).slice(1, -1)])
    expect(said).not.toContain(form);
}, 30_000);

test("a program leaves nothing in its folder that makes the next room write elsewhere, or not open", async () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  const { folder: at, cli, run } = beside("links");
  const leave = async (code: string) => {
    await run("open", ownUrl);
    writeFileSync(
      join(at, "a.mjs"),
      `import * as fs from "node:fs"; const tried = (what) => { try { what(); } catch {} }; ${code}`,
    );
    await run("run", "bun", "a.mjs");
    await run("close");
  };
  for (const name of ["node_modules", ".tmp", "film"]) {
    await leave(
      `fs.mkdirSync("${name}", { recursive: true }); tried(() => fs.renameSync("${name}", "${name}-old")); tried(() => fs.symlinkSync(${JSON.stringify(outside)}, "${name}"));`,
    );
    const { err } = await cli("open", ownUrl, "--film");
    await cli("close");
    expect([name, readdirSync(outside)]).toEqual([name, []]);
    // The room's own files in it keep this one where it is.
    if (name === ".tmp") expect(existsSync(join(at, ".tmp-old"))).toBe(false);
    if (lstatSync(join(at, name)).isSymbolicLink()) {
      expect(err).toContain(`${name} is a link`);
      unlinkSync(join(at, name));
    }
  }
  // Links in what a room writes over, or adds to.
  const theirs = join(outside, "theirs.txt");
  writeFileSync(theirs, "theirs");
  await leave(
    `fs.rmSync("node_modules/belljar/index.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "node_modules/belljar/index.js");`,
  );
  await run("open", ownUrl, "--film");
  await run("close");
  expect(readFileSync(theirs, "utf8")).toBe("theirs");
  renameSync(join(at, "film"), join(at, "kept"));
  await leave(
    `fs.cpSync("kept", "film", { recursive: true }); fs.rmSync("film/pictures.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "film/pictures.js");`,
  );
  await cli("open", ownUrl, "--film");
  await cli("close");
  expect(readFileSync(theirs, "utf8")).toBe("theirs");
  await leave(
    `for (const name of ["room", "opening"]) tried(() => fs.writeFileSync(\`.tmp/\${name}.lock\`, "not a lock"));`,
  );
  await run("open", ownUrl);
  await run("close");
}, 60_000);

test("a download goes to the folder that was meant when it was named", async () => {
  const { folder: at, run } = beside("swapped");
  const outside = join(base, "outside-downloads");
  mkdirSync(outside);
  await run("open", ownUrl);
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; import * as fs from "node:fs"; fs.mkdirSync("here");
const raw = new WebSocket(process.env.BROWSER); await new Promise((r) => { raw.onopen = r; });
const ended = new Promise((done) => { raw.onmessage = ({ data }) => { const { method, params } = JSON.parse(data); if (method === "Browser.downloadProgress" && params.state !== "inProgress") done(params.state); }; });
raw.send(JSON.stringify({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "allowAndName", downloadPath: process.cwd() + "/here", eventsEnabled: true } }));
await page.waitForTimeout(300); fs.renameSync("here", "there"); fs.symlinkSync(${JSON.stringify(outside)}, "here");
await page.evaluate(() => { location.href = "/file"; }); await Promise.race([ended, page.waitForTimeout(3000)]); console.log(fs.readdirSync("there").length); process.exit();`,
  );
  const said = await run("run", "bun", "a.mjs");
  await run("close");
  expect(readdirSync(outside)).toEqual([]);
  if (process.platform === "darwin") expect(said).toBe("1");
}, 30_000);

test("whoever is signed in stays so, but the cookie that says it is not to be had", async () => {
  const said = await script(`await page.goto(own);
const seen: unknown[] = []; const tell = (name: string) => cdp.on(name as any, (event) => seen.push(event)); for (const name of ["Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Network.responseReceived", "Network.requestWillBeSent"]) tell(name);
await cdp.send("Network.enable"); await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] }); cdp.on("Fetch.requestPaused", (event) => { seen.push(event); void cdp.send("Fetch.continueRequest", { requestId: event.requestId }); });
await page.evaluate(() => fetch("/sign-in").then((r) => r.text())); await page.evaluate(() => fetch("/me").then((r) => r.text())); await Bun.sleep(200); await cdp.send("Fetch.disable");
console.log(JSON.stringify([seen, await context.cookies(), await context.storageState(), (await cdp.send("Network.getCookies")).cookies, (await whole.send("Storage.getCookies")).cookies, await page.evaluate(() => document.cookie)]));`);
  expect(arrived("own", "/me").at(-1)?.headers.get("cookie")).toBe("sid=session-of-kaan; theme=dark");
  expect(said).not.toContain("session-of-kaan");
  // Each of these did tell of it.
  expect(said.match(/HttpOnly: stays in the browser/g)?.length).toBeGreaterThanOrEqual(7);
  expect(said).toContain("theme=dark");
}, 30_000);

test("an answer that never ends reaches the page as it comes", async () => {
  const said = await script(`await page.goto(own);
console.log(await page.evaluate(async () => { const { body } = await fetch("/endless", { method: "POST", body: "x" }); const { value } = await body.getReader().read(); return new TextDecoder().decode(value); }));`);
  expect(said).toBe('{"part":1}');
}, 10_000);

test("files go up and come down", async () => {
  const said =
    await script(`await page.goto(own); await Bun.write("up.txt", "from the room"); await page.setInputFiles("#f", "up.txt");
console.log(await page.evaluate(() => document.querySelector("#f").files[0].name)); console.log(await page.evaluate(() => document.querySelector("#f").files[0].text()));
const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate(() => { location.href = "/file"; })]); await download.saveAs("down.csv"); console.log(await Bun.file("down.csv").text());`);
  expect(said).toBe("up.txt\nfrom the room\na,b\n1,2");
}, 30_000);

test("a large file comes down whole each time, and a secret in a file is not in it", async () => {
  const said = await script(`await page.goto(own); const { statSync } = await import("node:fs");
const save = async (path) => { const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate((path) => { location.href = path; }, path)]); await download.saveAs("saved"); };
for (let i = 0; i < 6; i++) { await save("/large"); console.log(statSync("saved").size); }
await page.evaluate((s) => fetch("/in", { method: "POST", body: s }), secret); await save("/large"); console.log(statSync("saved").size);
await save("/export"); console.log((await Bun.file("saved").text()) === "password: " + secret);`);
  expect(said.split("\n")).toEqual([...Array(7).fill(String(20 * 1024 * 1024)), "true"]);
}, 30_000);

test("nothing goes past the wall by UDP, not even to a site of the room", async () => {
  let heard = 0;
  const ear = await Bun.udpSocket({ hostname: "127.0.0.1", socket: { data: () => void heard++ } });
  const { folder: at, run } = beside("udp");
  await run("open", ownUrl, "--allow", `https://127.0.0.1:${ear.port}`);
  const attempt = async (port: number) => {
    const transport = new WebTransport(`https://127.0.0.1:${port}/x`);
    transport.closed.catch(() => {});
    const answer = transport.ready.then(
      () => "through",
      () => "refused",
    );
    const peer = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
    peer.createDataChannel("x");
    await peer.setLocalDescription();
    return Promise.race([answer, new Promise((done) => setTimeout(done, 1500, "waits"))]);
  };
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; console.log(await page.evaluate(${attempt}, ${ear.port}));`,
  );
  const out = await run("run", "bun", "a.mjs");
  await run("close");
  // The same in a browser without a wall is heard, so there is something to hear.
  const plain = await chromium.launch({ channel: "chrome" });
  const page = await plain.newPage();
  await page.goto(ownUrl);
  const heardFromRoom = heard;
  await page.evaluate(attempt, ear.port);
  await plain.close();
  ear.close();
  expect(out).toBe("refused");
  expect(heardFromRoom).toBe(0);
  expect(heard).toBeGreaterThan(0);
}, 30_000);

test("a program can neither end the room with nonsense nor make others wait for a person", async () => {
  const said = await script(`await page.goto(own);
for (const nonsense of ["not json {{{", "null", "[]", '{"id":1}', '{"id":2,"method":{},"params":7}', '{"id":3,"method":"DOM.setFileInputFiles","params":{}}', new Uint8Array(9)]) { const ws = new WebSocket(process.env.BROWSER!); await new Promise((r) => { ws.onopen = r; }); ws.send(nonsense); await Bun.sleep(30); ws.close(); }
const person = new WebSocket(process.env.BROWSER! + "/person"); console.log(await new Promise((r) => { person.onopen = () => { person.send('{"hold":true}'); r("in"); }; person.onerror = () => r("refused"); }));
raw.send('{"hold":true}'); console.log((await whole.send("Browser.getVersion")).product.split("/")[0]);`);
  expect(said).toBe("refused\nChrome");
  expect(await script("console.log(await page.title());")).toBe("Site");
}, 30_000);

test("a room that only reads sends nothing that changes something, by any request a page can make", async () => {
  const { folder: at, cli, run, record } = beside("reads");
  expect(await run("open", ownUrl, "--read-only")).toContain("This room only reads");
  const from = got.length;
  const change = async () => {
    const socket = `const w = new WebSocket(${JSON.stringify(`${location.origin.replace("http", "ws")}/ws`)}); w.onopen = () => w.send("x");`;
    await Promise.allSettled(
      ["POST", "PUT", "PATCH", "DELETE"].map((method) => fetch("/change", { method })),
    );
    navigator.sendBeacon("/change", "x");
    // biome-ignore lint/security/noGlobalEval: the same words run in the page and in a worker
    eval(`{${socket}}`);
    new Worker(
      URL.createObjectURL(
        new Blob([`fetch("${location.origin}/change", { method: "POST" }).catch(() => {}); ${socket}`]),
      ),
    );
    await fetch("/look");
    const form = Object.assign(document.createElement("form"), { method: "post", action: "/change" });
    document.body.append(form);
    form.submit();
    await new Promise((done) => setTimeout(done, 700));
  };
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; await page.evaluate(${change}).catch(() => {}); await page.waitForTimeout(500);`,
  );
  const { err } = await cli("run", "bun", "a.mjs");
  await run("close");
  expect(
    got
      .slice(from)
      .filter(({ path }) => path !== "/")
      .map(({ path }) => path),
  ).toEqual(["/look"]);
  // The wall stops a socket here, but not on a site that takes it inside an open HTTP/2 connection. So no page has any.
  expect(record().filter(({ method }) => method === "SOCKET")).toEqual([]);
  expect(err).toContain(`refused: ${ownUrl} (this room only reads)`);
}, 30_000);

test("whatever arrives at a site is in the record, by the rarest ways too", async () => {
  const { folder: at, run, record } = beside("rare");
  await run("open", ownUrl);
  const from = got.length;
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; const cdp = await page.context().newCDPSession(page); await cdp.send("Network.enable");
const sent = new Promise((done) => cdp.on("Network.requestWillBeSent", ({ requestId, request }) => request.url.endsWith("/replayed") && done(requestId)));
await page.evaluate(async () => {
  await navigator.serviceWorker.register("/service.js"); const { backgroundFetch } = await navigator.serviceWorker.ready;
  await backgroundFetch?.fetch("one", [new Request("/background", { method: "POST", body: "x" })], { title: "x" });
  const request = new XMLHttpRequest(); request.open("POST", "/replayed"); request.send("x");
  document.head.append(Object.assign(document.createElement("script"), { type: "speculationrules", textContent: JSON.stringify({ prefetch: [{ urls: ["/prefetched"], eagerness: "immediate" }], prerender: [{ urls: ["/prerendered"], eagerness: "immediate" }] }) }));
  document.head.append(Object.assign(document.createElement("link"), { rel: "manifest", href: "/manifest" }));
  fetch("/kept-alive", { method: "POST", body: "x", keepalive: true }); globalThis.fetchLater?.("/later", { method: "POST", body: "x", activateAfter: 200 });
});
await cdp.send("Network.replayXHR", { requestId: await sent }); await cdp.send("Page.getAppManifest").catch(() => {});
await page.waitForTimeout(1500); await page.goto("${ownUrl}/last"); process.exit();`,
  );
  await run("run", "bun", "a.mjs");
  await run("close");
  const count = (paths: string[]) => paths.filter((path) => path !== "/service.js").sort();
  const arrivedNow = count(got.slice(from).map(({ path }) => path));
  const left = record().filter(({ method, url }) => method && !/favicon\.ico$/.test(url));
  // The first is from before.
  expect(arrivedNow).toEqual(count(left.slice(1).map(({ url }) => new URL(url).pathname)));
  for (const path of ["/kept-alive", "/last", "/manifest", "/replayed"]) expect(arrivedNow).toContain(path);
}, 30_000);

test("what a page sends does not pass for Chrome's own words, however much it is", async () => {
  const { run, record } = beside("own-words");
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  // The marks by which the room finds what Chrome says twice, as a page could write them.
  const marks = `"postData":"x","hasPostData":true,"postDataEntries":[{"bytes":"eA=="}],"responseStatusCode":200,"method":"Fetch.requestPaused"`;
  await run(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; const marks = ${JSON.stringify(marks)};
await page.evaluate(([marks, pw]) => fetch("/own-words", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=" + marks + "a".repeat(1_500_000) + marks + pw + marks }).then((r) => r.text()), [marks, process.env.SITE_PASSWORD]); process.exit();`,
  );
  await run("close");
  const inForm = new URLSearchParams([["", VALUE]]).toString().slice(1);
  expect(arrived("own", "/own-words").map(({ body }) => body)).toEqual([
    `password=${marks}${"a".repeat(1_500_000)}${marks}${inForm}${marks}`,
  ]);
  const [sent, answer, text] = record().filter(
    ({ n }) => n === record().find(({ method }) => method === "POST").n,
  );
  expect(sent.body).toMatch(/^password="postData":"x".*a… \(\d+ bytes\)$/);
  expect([sent.filled, answer.answer, text.text.length > 0]).toEqual([["$SITE_PASSWORD"], 200, true]);
}, 30_000);

test("a room that begins with a file is watched from its first page on, and so is what a script opens beside it", async () => {
  const { run, record } = beside("file-first");
  await run("open", `${ownUrl}/file`, "--read-only");
  const from = got.length;
  const send = `(url) => fetch(url, { method: "POST", mode: "no-cors", body: "x" }).then(() => "went out", () => "refused")`;
  const said = await run(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; const apart = await (await page.context().browser().newContext()).newPage(); const next = await page.context().newPage();
for (const one of [page, apart, next]) console.log(one.url(), await one.evaluate(${send}, "${ownUrl}/write")); process.exit();`,
  );
  await run("close");
  expect(said.split("\n")).toEqual(Array(3).fill("about:blank refused"));
  expect(got.slice(from)).toEqual([]);
  expect(record().filter(({ refused }) => refused === `POST ${ownUrl}/write`)).toHaveLength(3);
}, 30_000);

test("no request is too large to be stopped, written down and filled, and one that is ends the room", async () => {
  const send = (path: string, megabytes: number) =>
    `await page.evaluate(([path, size, pw]) => { const form = new FormData(); form.set("pw", pw); form.set("file", new Blob([new Uint8Array(size * 1e6)])); return fetch(path, { method: "POST", body: form }).then((r) => String(r.status), () => "refused"); }, ["${path}", ${megabytes}, process.env.SITE_PASSWORD ?? ""])`;
  const reads = beside("large-reads");
  await reads.run("open", ownUrl, "--read-only");
  const script = (lines: string) => [
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; ${lines} process.exit();`,
  ];
  const tries = `console.log(${send("/large-read", 30)}, ${send("/after-it", 0)});`;
  expect(await reads.run(...script(tries))).toBe("refused refused");
  await reads.run("close");
  expect(got.filter(({ path }) => path === "/large-read" || path === "/after-it")).toEqual([]);

  const { cli, run, record } = beside("large");
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  expect(await run(...script(`console.log(${send("/large-form", 30)});`))).toBe("200");
  expect(arrived("own", "/large-form")[0]?.body).toContain(VALUE);
  expect(record().findLast(({ method }) => method === "POST")).toMatchObject({ filled: ["$SITE_PASSWORD"] });
  const { err } = await cli(...script(`console.log(${send("/too-large", 90)});`));
  expect(err).toContain("The room is closed: a page was to send more at once than a room can look through.");
  expect(arrived("own", "/too-large")).toEqual([]);
}, 90_000);

test("a socket made by a trick in a room that only reads says nothing", async () => {
  const { folder: at, cli, run } = beside("trick");
  await run("open", ownUrl, "--read-only");
  const from = got.length;
  // A world of its own in the page has a WebSocket that the page has not.
  writeFileSync(
    join(at, "a.mjs"),
    `import { context, page } from "belljar"; const cdp = await context.newCDPSession(page);
const { frameTree } = await cdp.send("Page.getFrameTree"); const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
for (let i = 0; i < 20; i++) { await cdp.send("Runtime.evaluate", { contextId: executionContextId, expression: "{ const w = new WebSocket(location.origin.replace('http', 'ws') + '/ws'); w.onopen = () => w.send('out'); }" }); await page.waitForTimeout(40); }`,
  );
  const { err } = await cli("run", "bun", "a.mjs");
  await run("close");
  expect(got.slice(from).filter(({ body }) => body === "out")).toEqual([]);
  expect(err).toContain("this room only reads");
}, 30_000);

test("ten scripts in a row each get the page, and closing the browser does not end the room", async () => {
  for (let i = 0; i < 10; i++)
    expect(
      await script(
        `await page.evaluate(() => 1); console.log("ok"); ${i % 2 ? "await browser.close();" : ""}`,
      ),
    ).toBe("ok");
  expect(await script(`await whole.send("Browser.close"); console.log("ok");`)).toBe("ok");
  expect(await script(`console.log(await page.title());`)).toBe("Site");
}, 60_000);
