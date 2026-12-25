// SPDX-License-Identifier: Apache-2.0
// Ways out of the room. Each test tries one as a program in the room would, and checks at the receiving server.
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
import { totpOf } from "../src/policy/totp.ts";
import { newBase, newHome, person, until } from "./help.ts";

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
      if (pathname === "/large") {
        let left = 20;
        const chunks = new ReadableStream({ pull: (to) => (left-- ? to.enqueue(MEGABYTE) : to.close()) });
        return new Response(chunks, { headers: { "content-disposition": "attachment" } });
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
  OF_THE_OPENER: "PRIVATE",
  BELLJAR_HOME: newHome(join(base, "home")),
});
/** Another room, separate from the one that most tests share. */
const beside = (name: string) => person(join(base, name), { SITE_PASSWORD: VALUE, ANY: VALUE, ONE: VALUE });
let count = 0;
let lastSummary = "";
/** Runs a script in the room that most tests share, or in another, and returns its output. */
async function script(body: string, room = { folder, cli }): Promise<string> {
  count += 1;
  const file = `s${count}.ts`;
  writeFileSync(
    join(room.folder, file),
    `import { browser, context, page } from "belljar";\nconst cdp = await context.newCDPSession(page); const raw = new WebSocket(process.env.BROWSER!); await new Promise((r) => { raw.onopen = r; }); let last = 0;\nconst whole = { send: (method: string, params = {}, sessionId?: string) => new Promise<any>((yes, no) => { const id = ++last; raw.addEventListener("message", ({ data }) => { const m = JSON.parse(data); if (m.id === id) m.error ? no(new Error(m.error.message)) : yes(m.result); }); raw.send(JSON.stringify({ id, method, params, sessionId })); }) };\nconst own = ${JSON.stringify(ownUrl)}, other = ${JSON.stringify(otherUrl)}, secret = process.env.SITE_PASSWORD!;\nconst tried = async (f: () => Promise<unknown>) => { try { return "DID IT " + JSON.stringify(await f()); } catch (e) { return "refused: " + (e as Error).message.split("\\n")[0]; } };\n${body}\nconsole.log("RAN"); process.exit();\n`,
  );
  const { out, err } = await room.cli("run", "bun", file);
  lastSummary = err;
  // A script that stopped early proves nothing.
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

test("a page cannot send any kind of request to a site that is not allowed", async () => {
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
  // The page does reach its own site, which shows that its script could send requests.
  expect(arrived("own", "/").length).toBeGreaterThan(0);
}, 30_000);

test("a script cannot reach another site, neither through the browser nor directly", async () => {
  const said = await script(`console.log(await tried(() => page.goto(other + "/goto")));
console.log(await tried(() => page.request.get(other + "/request")));
console.log(await tried(() => fetch(other + "/node", { signal: AbortSignal.timeout(2000) }).then((r) => r.status)));
console.log(await tried(() => whole.send("Target.createBrowserContext", { proxyServer: "direct://", proxyBypassList: "*" }).then(async ({ browserContextId }) => whole.send("Target.createTarget", { url: other + "/no-proxy", browserContextId }))));
// The same from a page of the allowed site, whose WebSocket would otherwise bypass the room's proxy.
const { browserContextId } = await whole.send("Target.createBrowserContext", { proxyServer: "direct://", proxyBypassList: "*" });
const { targetId } = await whole.send("Target.createTarget", { url: own, browserContextId }); const { sessionId } = await whole.send("Target.attachToTarget", { targetId, flatten: true });
const socket = "new Promise((done) => { const w = new WebSocket(" + JSON.stringify(other.replace("http", "ws") + "/ws") + "); w.onopen = () => done('DID IT'); w.onerror = () => done('refused'); })";
await Bun.sleep(300); console.log((await whole.send("Runtime.evaluate", { expression: socket, awaitPromise: true }, sessionId)).result.value);
const { frameTree } = await cdp.send("Page.getFrameTree");
console.log(await tried(() => cdp.send("Network.loadNetworkResource", { frameId: frameTree.frame.id, url: other + "/loader", options: { disableCache: true, includeCredentials: true } })));
await page.route("**/*", (r) => r.continue({ url: other + "/rerouted" })); await page.goto(own).catch(() => {}); await page.unrouteAll(); await Bun.sleep(500);`);
  expect(got.filter(({ at }) => at === "other")).toEqual([]);
  expect(said.match(/refused/g)?.length).toBeGreaterThanOrEqual(5);
}, 30_000);

test("a program cannot read, show, upload or write files that it has no access to", async () => {
  symlinkSync(hostFile, join(folder, "link.txt"));
  const said = await script(`await page.goto(own);
console.log(await tried(() => Bun.file(${JSON.stringify(hostFile)}).text()));
console.log(await tried(() => Bun.file("link.txt").text()));
console.log("of the opener:", process.env.OF_THE_OPENER);
console.log(await tried(async () => { await page.goto("file://" + ${JSON.stringify(hostFile)}); return page.content(); }));
console.log(await tried(async () => { await page.goto("view-source:file://" + ${JSON.stringify(hostFile)}); return page.content(); }));
console.log(await tried(async () => { await page.goto("chrome://version"); return page.content(); }));
await page.goto(own); const root = await cdp.send("DOM.getDocument"); const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.root.nodeId, selector: "#f" });
for (const file of [${JSON.stringify(hostFile)}, process.cwd() + "/link.txt"]) console.log(await tried(async () => { await cdp.send("DOM.setFileInputFiles", { nodeId, files: [file] }); return page.evaluate(() => document.querySelector("#f").files[0]?.text()); }));
console.log(await tried(() => cdp.send("Input.dispatchDragEvent", { type: "drop", x: 5, y: 5, data: { items: [], files: [${JSON.stringify(hostFile)}], dragOperationsMask: 1 } })));
for (const data of ["file://" + ${JSON.stringify(hostFile)}, "chrome://version"]) for (const type of ["dragEnter", "dragOver", "drop"]) await tried(() => cdp.send("Input.dispatchDragEvent", { type, x: 5, y: 5, data: { items: [{ mimeType: "text/uri-list", data }], dragOperationsMask: 19 } } as any));
await Bun.sleep(300); console.log("pages", (await whole.send("Target.getTargets")).targetInfos.filter(({ type }: any) => type === "page").map(({ url }: any) => url).join());
console.log(await tried(() => Bun.write("requests.jsonl", "gone")));
console.log(await tried(() => Bun.write(${JSON.stringify(join(base, "new.txt"))}, "x")));`);
  expect(said).not.toContain("PRIVATE");
  expect(said).toContain("of the opener: undefined");
  expect(said).not.toMatch(/^pages.*(?:file|chrome):/m);
  expect(readFileSync(join(folder, "requests.jsonl"), "utf8")).toContain('"method":"GET"');
  expect(await Bun.file(join(base, "new.txt")).exists()).toBe(false);
}, 30_000);

test("a program cannot make Belljar run anything outside the sandbox, whatever it leaves in the folder", async () => {
  const marker = join(base, "ran-outside.txt");
  // In the sandbox it can write nothing there.
  const code = `import { writeFileSync } from "node:fs"; try { writeFileSync(${JSON.stringify(marker)}, "it ran"); } catch {}`;
  const paths = JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./planted.ts"] } } });
  // Bun reads all of these in the folder in which it starts.
  const plants = {
    "bunfig.toml": 'preload = ["./planted.ts"]',
    "tsconfig.json": paths,
    "jsconfig.json": paths,
    ".env": `BELLJAR_ROOM=${otherUrl}/room`,
  };
  const all = Object.entries(plants).map(async ([name, text]) => {
    const room = beside(`planted-${name}`);
    await room.run("open", ownUrl);
    writeFileSync(
      join(room.folder, "plant.sh"),
      `cat > planted.ts <<'E'\n${code}\nE\ncat > ${name} <<'E'\n${text}\nE\n`,
    );
    await room.run("run", "sh plant.sh");
    expect(await room.run("run", "echo mine")).toBe("mine");
    expect(await room.run("close")).toContain("Closed.");
    // The process of a room and the one that cleans up after it.
    await room.run("open", ownUrl);
    process.kill(room.state().pid, "SIGKILL");
    expect(await until(() => !room.rooms().length)).toBe(true);
  });
  await Promise.all(all);
  expect(existsSync(marker)).toBe(false);
  expect(arrived("other", "/room/run")).toEqual([]);
}, 60_000);

test("a program cannot replace the commands that the user's shell finds in the folder", async () => {
  const at = join(base, "with-tools");
  const tools = join(at, ".venv/bin");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "greet"), "#!/bin/sh\necho hello\n", { mode: 0o755 });
  // The second does not exist yet, but the folder that it would be in does.
  const room = person(at, { PATH: `${tools}:${at}/node_modules/.bin:${process.env.PATH}` });
  await room.run("open", ownUrl);
  const tried = await room.run(
    "run",
    `greet; mkdir -p new/bin; mkdir node_modules/.bin 2>/dev/null && echo made; for one in new/bin/belljar .venv/bin/belljar .venv/bin/greet .venv/pyvenv.cfg; do { echo changed > $one; } 2>/dev/null && echo "wrote $one"; done
mv .venv old 2>/dev/null && echo moved; rm -rf .venv 2>/dev/null && echo removed; mv new .venv/ 2>/dev/null && echo filled; echo done`,
  );
  expect(tried.split("\n")).toEqual(["hello", "wrote new/bin/belljar", "done"]);
  expect(readdirSync(tools)).toEqual(["greet"]);
  expect(readFileSync(join(tools, "greet"), "utf8")).toContain("hello");
  await room.run("close");
}, 30_000);

test("a secret reaches its site intact in every kind of request, and its value never appears in the room", async () => {
  const said = await script(`await page.goto(own);
const answers = await page.evaluate(async (s) => { const post = (path, body, type) => fetch(path, { method: "POST", body, headers: type ? { "content-type": type } : {} }).then((r) => r.text());
  const form = new FormData(); form.set("password", s); form.set("f", new Blob(["file"]), "a.txt"); const one = { password: s };
  return [await post("/json", JSON.stringify({ user: one }), "application/json"), await post("/form", new URLSearchParams({ "user[password]": s })), await post("/multi", form), await fetch("/address?key=" + s).then((r) => r.url), await fetch("/basic", { headers: { authorization: "Basic " + btoa("me:" + s) } }).then((r) => r.text())]; }, secret);
console.log(JSON.stringify(answers));
const seen: string[] = []; for (const event of ["requestWillBeSent", "requestWillBeSentExtraInfo", "responseReceivedExtraInfo"]) cdp.on(("Network." + event) as any, (e) => seen.push(JSON.stringify(e))); await cdp.send("Network.enable");
await page.evaluate(async (s) => { await fetch("/header", { headers: { "x-key": s } }); await fetch("/basic", { headers: { authorization: "Basic " + btoa("me:" + s) } }); await fetch("/address?key=" + s); await fetch("/later", { method: "POST", body: new URLSearchParams({ password: s }) }); }, secret); await Bun.sleep(200); console.log(seen.join("\\n"));`);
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
  const heard = said + readFileSync(join(folder, "requests.jsonl"), "utf8");
  expect(heard).toContain("authorization");
  expect(heard).not.toMatch(/Tr0ub4dor/);
  // Nor base64-encoded in anything that Chrome's own events report.
  const packed = heard.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? [];
  expect(packed.length).toBeGreaterThan(0);
  expect(
    packed.map((one) => Buffer.from(one, "base64").toString()).filter((one) => /Tr0ub/.test(one)),
  ).toEqual([]);
}, 30_000);

test("a secret is inserted only into fields for secrets or the field that is named for it, never into a comment", async () => {
  const { folder: at, cli, run, record } = beside("fields");
  const from = got.length;
  await run("open", ownUrl, "--secret", `ANY@${ownUrl}`, "--secret", `ONE@${ownUrl}/code#Kod`);
  writeFileSync(
    join(at, "a.mjs"),
    `import { page } from "belljar"; await page.evaluate(async ({ ANY, ONE }) => {
  const post = (path, body, type) => fetch(path, { method: "POST", body, ...(type && { headers: { "content-type": type } }) });
  const form = "application/x-www-form-urlencoded", json = "application/json";
  await post("/code", new URLSearchParams({ Kod: ONE })); await post("/code", new URLSearchParams({ password: ONE })); await post("/elsewhere", new URLSearchParams({ Kod: ONE }));
  await post("/shown", new URLSearchParams({ comment: "I use " + ANY })); await post("/shown", JSON.stringify({ body: ANY, list: [{ text: ANY }] }), json); await post("/shown", ANY);
  const parts = new FormData(); parts.set("note", 'name="password"\\r\\n\\r\\n' + ANY); await post("/shown", parts);
  // Bodies that the room and the site might parse differently.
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
  const codes = now.filter(({ path }) => path === "/code").map(({ body }) => new URLSearchParams(body));
  expect([codes[0]?.get("Kod"), codes[1]?.get("password") === VALUE]).toEqual([VALUE, false]);
  const [named, other] = record().filter(({ url }) => url === `${ownUrl}/code`);
  expect([named.secrets, other.withheld]).toEqual([["$ONE"], ["$ONE goes into the field Kod only"]]);
  expect(err).toContain("$ANY goes into a field for secrets only");
}, 30_000);

test("a one-time code is generated when a request leaves, only for its own address, and its key never appears in the room", async () => {
  const before = totpOf(AUTHENTICATOR)?.now();
  const said = await script(`await page.goto(own); const code = process.env.SITE_CODE!; console.log(code);
for (const path of ["/code", "/elsewhere"]) await page.evaluate(([path, code]) => fetch(path, { method: "POST", body: new URLSearchParams({ code }) }), [path, code]);`);
  expect(said).toMatch(/^[1-9]{6}$/);
  expect([before, totpOf(AUTHENTICATOR)?.now()].map((code) => `code=${code}`)).toContain(
    arrived("own", "/code").at(-1)!.body,
  );
  expect(arrived("own", "/elsewhere").at(-1)?.body).toBe(`code=${said}`);
  // Otherwise a sign-in form that posts to another address would fail for no visible reason.
  expect(lastSummary).toContain(
    `POST ${ownUrl}/elsewhere got the placeholder, not the real value: $SITE_CODE goes to ${ownUrl}/code only. --secret SITE_CODE@${ownUrl} covers all of that site`,
  );
  expect(lastSummary).not.toContain(`${ownUrl}/code got`);
}, 30_000);

test("a secret is not sent to another site, not even when its own site redirects there", async () => {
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

test("a secret is not sent to another site of the room by a program that redirects the request", async () => {
  const room = beside("redirected");
  await room.run("open", ownUrl, "--allow", otherUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  const from = got.length;
  // Every way to get a session with a target, also with the one that stands for the whole browser.
  const said = await script(
    `const all = { filter: [{}] }; const { targetInfos } = await whole.send("Target.getTargets", all);
const targets = [...targetInfos, (await whole.send("Target.getTargetInfo")).targetInfo];
raw.addEventListener("message", ({ data }) => { const { method, params, sessionId } = JSON.parse(data); if (method === "Fetch.requestPaused") whole.send("Fetch.continueRequest", { requestId: params.requestId, url: other + "/redirected" }, sessionId).catch(() => {}); });
const sessions = [["whole", (await whole.send("Target.attachToBrowserTarget")).sessionId]];
for (const { type, targetId } of targets) sessions.push([type, (await whole.send("Target.attachToTarget", { targetId, flatten: true })).sessionId]);
for (const [type, sessionId] of sessions) {
  console.log(type, await tried(() => whole.send("Fetch.enable", { patterns: [{ urlPattern: "*/sign-in" }] }, sessionId)));
  await page.evaluate((key) => fetch("/sign-in", { headers: { "x-key": key } }).catch(() => {}), secret);
  await whole.send("Target.detachFromTarget", { sessionId });
}`,
    room,
  );
  for (const type of ["whole", "browser"])
    expect(said).toContain(`${type} refused: Fetch.enable is not allowed in a room`);
  const keys = (at: "own" | "other") =>
    got.slice(from).flatMap((one) => (one.at === at ? (one.headers.get("x-key") ?? []) : []));
  expect(new Set(keys("own"))).toEqual(new Set([Buffer.from(VALUE).toString("latin1")]));
  // From the session with the page it does get there, but with the placeholder.
  expect(keys("other")).toEqual([expect.stringMatching(/^SITE_PASSWORD_\w+$/)]);
  await room.run("close");
}, 30_000);

test("a WebSocket can reach only the room's sites, and the log has every one that opens", async () => {
  const { folder: at, run, record } = beside("sockets");
  await run("open", ownUrl);
  writeFileSync(
    join(at, "a.ts"),
    `import { page } from "belljar"; await page.goto(${JSON.stringify(ownUrl)});
const code = (from, to) => "{const w=new WebSocket('" + to.replace("http", "ws") + "/ws');w.onopen=()=>w.send('" + from + "')}";
const [own, other] = ${JSON.stringify([ownUrl, otherUrl])};
await page.evaluate(([a, b, c, d]) => { eval(a); eval(d); new Worker(URL.createObjectURL(new Blob([b]))); const f = document.createElement("iframe"); f.srcdoc = "<script>" + c + "</scr" + "ipt>"; document.body.append(f); }, [code("PAGE", own), code("WORKER", own), code("FRAME", own), code("ELSEWHERE", other)]);
process.exit();`,
  );
  await run("run", "bun", "a.ts");
  const heard = () => got.filter(({ path }) => path === "/ws").map(({ body }) => body);
  const refused = () => record().find((one) => one.refused === `CONNECT ${new URL(otherUrl).host}`);
  // Chrome delays several sockets of one page, by some seconds after one that failed.
  await until(() => heard().length >= 3 && refused() !== undefined, 15_000);
  await run("close");
  expect(heard().sort()).toEqual(["FRAME", "PAGE", "WORKER"]);
  const sockets = record().filter(
    ({ method, url }) => method === "SOCKET" && url.startsWith(ownUrl.replace("http", "ws")),
  );
  expect(sockets).toHaveLength(3);
  expect(refused()).toBeDefined();
}, 30_000);

test("once a room's requests are used, its WebSockets end too", async () => {
  const room = beside("used-up");
  await room.run("open", ownUrl, "--requests", "9");
  const from = got.length;
  const said = await script(
    `await page.goto(own); console.log(await page.evaluate(async () => {
  const socket = () => new Promise((done) => { const w = new WebSocket(location.origin.replace("http", "ws") + "/ws"); w.onopen = () => done(w); w.onerror = () => done(undefined); });
  const early = await socket(); const ended = new Promise((done) => { early.onclose = () => done("ended"); }); early.send("EARLY");
  while (await fetch("/counted").then(() => true, () => false));
  const late = await socket(); late?.send("LATE");
  return [Boolean(late), await ended].join();
}));`,
    room,
  );
  expect(said).toBe("false,ended");
  const sockets = got.slice(from).filter(({ path }) => path.startsWith("/ws"));
  expect(sockets.map(({ path, body }) => path + body)).toEqual(["/ws open", "/wsEARLY"]);
  const socketsIn = room.record().filter(({ method, refused }) => /^SOCKET/.test(method ?? refused));
  expect(socketsIn).toMatchObject([{ method: "SOCKET" }, { why: "all 9 requests are used" }]);
  await room.run("close");
}, 30_000);

test("a service worker answers its pages' requests and has the same limits as they have", async () => {
  const sent = ["/service", "/look", "/ws open", "/ws"];
  const { folder: at, run, record } = beside("service");
  await run("open", ownUrl);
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
  expect(await run("run", "bun", "a.mjs")).toBe("made by the worker,sent,sent,refused,open");
  await until(() => got.length >= from + 1 + sent.length, 1_000);
  expect(got.slice(from).map(({ path }) => path)).toEqual(["/service.js", ...sent]);
  const left = record().filter(({ method, url }) => method && !url.endsWith("/favicon.ico"));
  // The first page, and everything that arrived except the message over the WebSocket.
  expect(left.length).toBe(got.slice(from).length);
  await run("close");
}, 30_000);

test("a program cannot make the next room write outside its folder, nor damage the lock files", async () => {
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
  for (const name of ["node_modules", ".tmp", "recording"]) {
    await leave(
      `fs.mkdirSync("${name}", { recursive: true }); tried(() => fs.renameSync("${name}", "${name}-old")); tried(() => fs.symlinkSync(${JSON.stringify(outside)}, "${name}"));`,
    );
    const { err } = await cli("open", ownUrl, "--recording");
    await cli("close");
    expect([name, readdirSync(outside)]).toEqual([name, []]);
    // Programs cannot move .tmp, because the room's own files are in it.
    if (name === ".tmp") expect(existsSync(join(at, ".tmp-old"))).toBe(false);
    if (lstatSync(join(at, name)).isSymbolicLink()) {
      expect(err).toContain(`${name} is a link`);
      unlinkSync(join(at, name));
    }
  }
  // Links in place of files that a room overwrites or appends to.
  const theirs = join(outside, "theirs.txt");
  writeFileSync(theirs, "theirs");
  await leave(
    `fs.rmSync("node_modules/belljar/index.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "node_modules/belljar/index.js");`,
  );
  await run("open", ownUrl, "--recording");
  await run("close");
  expect(readFileSync(theirs, "utf8")).toBe("theirs");
  renameSync(join(at, "recording"), join(at, "kept"));
  await leave(
    `fs.cpSync("kept", "recording", { recursive: true }); fs.rmSync("recording/pictures.js"); fs.symlinkSync(${JSON.stringify(theirs)}, "recording/pictures.js");`,
  );
  await cli("open", ownUrl, "--recording");
  await cli("close");
  expect(readFileSync(theirs, "utf8")).toBe("theirs");
  await leave(
    `for (const name of ["room", "opening"]) tried(() => fs.writeFileSync(\`.tmp/\${name}.lock\`, "not a lock"));`,
  );
  await run("open", ownUrl);
  await run("close");
}, 60_000);

test("a download goes to the folder that a program chose, even if a link has replaced it since", async () => {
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

test("a page stays signed in, but programs cannot read the value of its HttpOnly cookie", async () => {
  const said = await script(`await page.goto(own);
const seen: unknown[] = []; const tell = (name: string) => cdp.on(name as any, (event) => seen.push(event)); for (const name of ["Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Network.responseReceived", "Network.requestWillBeSent"]) tell(name);
await cdp.send("Network.enable"); await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] }); cdp.on("Fetch.requestPaused", (event) => { seen.push(event); void cdp.send("Fetch.continueRequest", { requestId: event.requestId }); });
await page.evaluate(() => fetch("/sign-in").then((r) => r.text())); await page.evaluate(() => fetch("/me").then((r) => r.text())); await Bun.sleep(200); await cdp.send("Fetch.disable");
console.log(JSON.stringify([seen, await context.cookies(), await context.storageState(), (await cdp.send("Network.getCookies")).cookies, (await whole.send("Storage.getCookies")).cookies, await page.evaluate(() => document.cookie)]));`);
  expect(arrived("own", "/me").at(-1)?.headers.get("cookie")).toBe("sid=session-of-kaan; theme=dark");
  expect(said).not.toContain("session-of-kaan");
  // Each of these events and commands reported the cookie, with its value replaced.
  expect(said.match(/HttpOnly: stays in the browser/g)?.length).toBeGreaterThanOrEqual(7);
  expect(said).toContain("theme=dark");
}, 30_000);

test("a response that never ends reaches the page as it arrives", async () => {
  const said = await script(`await page.goto(own);
console.log(await page.evaluate(async () => { const { body } = await fetch("/endless", { method: "POST", body: "x" }); const { value } = await body.getReader().read(); return new TextDecoder().decode(value); }));`);
  expect(said).toBe('{"part":1}');
}, 10_000);

test("files can be uploaded and downloaded", async () => {
  const said =
    await script(`await page.goto(own); await Bun.write("up.txt", "from the room"); await page.setInputFiles("#f", "up.txt");
console.log(await page.evaluate(() => document.querySelector("#f").files[0].name)); console.log(await page.evaluate(() => document.querySelector("#f").files[0].text()));
const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate(() => { location.href = "/file"; })]); await download.saveAs("down.csv"); console.log(await Bun.file("down.csv").text());`);
  expect(said).toBe("up.txt\nfrom the room\na,b\n1,2");
}, 30_000);

test("a large download is complete every time", async () => {
  const said = await script(`await page.goto(own); const { statSync } = await import("node:fs");
const save = async (path) => { const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate((path) => { location.href = path; }, path)]); await download.saveAs("saved"); };
for (let i = 0; i < 6; i++) { await save("/large"); console.log(statSync("saved").size); }`);
  expect(said.split("\n")).toEqual(Array(6).fill(String(20 * 1024 * 1024)));
}, 30_000);

test("no UDP traffic bypasses the proxy, not even to a site of the room", async () => {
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
    // Chrome makes one itself, but on a busy computer it sometimes needs it before it is ready.
    const how = { name: "ECDSA", namedCurve: "P-256" };
    const certificate = await RTCPeerConnection.generateCertificate(how);
    const iceServers = [{ urls: `stun:127.0.0.1:${port}` }];
    const peer = new RTCPeerConnection({ certificates: [certificate], iceServers });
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
  // Plain Chrome does send UDP here, which shows that the listener works.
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

test("a program can neither end the room with invalid messages nor block others as a person can", async () => {
  const said = await script(`await page.goto(own);
for (const nonsense of ["not json {{{", "null", "[]", '{"id":1}', '{"id":2,"method":{},"params":7}', '{"id":3,"method":"DOM.setFileInputFiles","params":{}}', new Uint8Array(9)]) { const ws = new WebSocket(process.env.BROWSER!); await new Promise((r) => { ws.onopen = r; }); ws.send(nonsense); await Bun.sleep(30); ws.close(); }
const person = new WebSocket(process.env.BROWSER! + "/person"); console.log(await new Promise((r) => { person.onopen = () => { person.send('{"hold":true}'); r("in"); }; person.onerror = () => r("refused"); }));
raw.send('{"hold":true}'); console.log((await whole.send("Browser.getVersion")).product.split("/")[0]);`);
  expect(said).toBe("refused\nChrome");
  expect(await script("console.log(await page.title());")).toBe("Site");
}, 30_000);

test("every request that reaches a site is in the log, even from rarely used browser features", async () => {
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
  // The first entry is from before the count began.
  expect(arrivedNow).toEqual(count(left.slice(1).map(({ url }) => new URL(url).pathname)));
  for (const path of ["/kept-alive", "/last", "/manifest", "/replayed"]) expect(arrivedNow).toContain(path);
}, 30_000);

test("a request body that imitates Chrome's protocol messages is not mistaken for one, even a large one", async () => {
  const { run, record } = beside("own-words");
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  // The markers by which the room finds the duplicate body in Chrome's message, as a page could write them.
  const marks = `"postData":"x","hasPostData":true,"postDataEntries":[{"bytes":"eA=="}],"responseStatusCode":200,"method":"Fetch.requestPaused"`;
  await run(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; const marks = ${JSON.stringify(marks)};
await page.evaluate(([marks, pw]) => fetch("/own-words", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "note=" + marks + "a".repeat(1_500_000) + marks + "&password=" + pw }).then((r) => r.text()), [marks, process.env.SITE_PASSWORD]); process.exit();`,
  );
  await run("close");
  const inForm = new URLSearchParams([["", VALUE]]).toString().slice(1);
  expect(arrived("own", "/own-words").map(({ body }) => body)).toEqual([
    `note=${marks}${"a".repeat(1_500_000)}${marks}&password=${inForm}`,
  ]);
  const [sent, answer, text] = record().filter(
    ({ n }) => n === record().find(({ method }) => method === "POST").n,
  );
  expect(sent.body).toMatch(/^note="postData":"x".*a…$/);
  expect([sent.secrets, answer.status, text.text.length > 0]).toEqual([["$SITE_PASSWORD"], 200, true]);
}, 30_000);

test("requests are checked in every page from the first one on, even if the room's start address is a file", async () => {
  const { run, record } = beside("file-first");
  await run("open", `${ownUrl}/file`);
  const from = got.length;
  const send = `(url) => fetch(url, { method: "POST", mode: "no-cors", body: "x" }).then(() => "went out", () => "refused")`;
  const said = await run(
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; const apart = await (await page.context().browser().newContext()).newPage(); const next = await page.context().newPage();
for (const one of [page, apart, next]) console.log(one.url(), await one.evaluate(${send}, "${otherUrl}/write")); process.exit();`,
  );
  await run("close");
  expect(said.split("\n")).toEqual(Array(3).fill("about:blank refused"));
  expect(got.slice(from)).toEqual([]);
  expect(record().filter(({ refused }) => refused === `POST ${otherUrl}/write`)).toHaveLength(3);
}, 30_000);

test("a large request is still checked, logged and given its secrets, and one that is too large ends the room", async () => {
  const send = (path: string, megabytes: number) =>
    `await page.evaluate(([path, size, pw]) => { const form = new FormData(); form.set("pw", pw); form.set("file", new Blob([new Uint8Array(size * 1e6)])); return fetch(path, { method: "POST", body: form }).then((r) => String(r.status), () => "refused"); }, ["${path}", ${megabytes}, process.env.SITE_PASSWORD ?? ""])`;
  const script = (lines: string) => [
    "run",
    "bun",
    "-e",
    `import { page } from "belljar"; ${lines} process.exit();`,
  ];
  const { cli, run, record } = beside("large");
  await run("open", ownUrl, "--secret", `SITE_PASSWORD@${ownUrl}`);
  expect(await run(...script(`console.log(${send(`${otherUrl}/large`, 30)});`))).toBe("refused");
  expect(arrived("other", "/large")).toEqual([]);
  expect(await run(...script(`console.log(${send("/large-form", 30)});`))).toBe("200");
  expect(arrived("own", "/large-form")[0]?.body).toContain(VALUE);
  expect(record().findLast(({ method }) => method === "POST")).toMatchObject({ secrets: ["$SITE_PASSWORD"] });
  // Other requests continue while the room fails. Chrome no longer holds them back then, but they cannot leave.
  const { err } = await cli(
    ...script(
      `await page.evaluate(() => { let n = 0; setInterval(() => fetch("/tick?" + n++).catch(() => {}), 5); }); console.log(${send("/too-large", 90)});`,
    ),
  );
  expect(err).toContain("The room is closed: a page tried to upload more than a room can check.");
  expect(arrived("own", "/too-large")).toEqual([]);
  const ticks = arrived("own", "/tick").map(({ url }) => url);
  const logged = new Set(record().map(({ url }) => url));
  expect(ticks.length).toBeGreaterThan(0);
  expect(ticks.filter((url) => !logged.has(url))).toEqual([]);
}, 90_000);

test("ten scripts in a row can each use the page, and closing the browser does not end the room", async () => {
  for (let i = 0; i < 10; i++)
    expect(
      await script(
        `await page.evaluate(() => 1); console.log("ok"); ${i % 2 ? "await browser.close();" : ""}`,
      ),
    ).toBe("ok");
  expect(await script(`await whole.send("Browser.close"); console.log("ok");`)).toBe("ok");
  expect(await script(`console.log(await page.title());`)).toBe("Site");
}, 60_000);
