// SPDX-License-Identifier: Apache-2.0
// A room with an extension that drives its browser from within, as Stagehand 4 does it.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI, newBase } from "./help.ts";

const base = newBase();
const env = { ...process.env, BELLJAR_HOME: join(base, "home"), BELLJAR_KEY: "a-key-for-these-tests" };
const got: string[] = [];
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { method, headers } = request;
    const said = [await request.text(), headers.get("authorization") ?? ""].filter(Boolean).join(" ");
    got.push(`${method} ${new URL(request.url).pathname} ${said}`.trim());
    return new Response("<title>Shop</title>", { headers: { "content-type": "text/html" } });
  },
});
const start = `http://127.0.0.1:${site.port}/`;
const port = 20_000 + Math.floor(Math.random() * 20_000);
const at = `http://127.0.0.1:${port}`;

const place = join(base, "home/extensions/helper");
mkdirSync(place, { recursive: true });
writeFileSync(
  join(place, "manifest.json"),
  JSON.stringify({
    ...{ manifest_version: 3, name: "Helper", version: "1", background: { service_worker: "worker.js" } },
    ...{ permissions: ["declarativeNetRequest", "webRequest", "tabs"], host_permissions: ["<all_urls>"] },
  }),
);
/** A line to a browser: what it answers, by command. */
const LINE = `(address) => new Promise((ready, fail) => {
  const socket = new WebSocket(address); const waiting = new Map(); let last = 0;
  const send = (method, params = {}, sessionId) => new Promise((done) => { waiting.set(++last, done); socket.send(JSON.stringify({ id: last, method, params, sessionId })); });
  socket.onopen = () => ready(send); socket.onerror = () => fail(new Error("no line"));
  socket.onmessage = ({ data }) => { const { id, result, error } = JSON.parse(data); waiting.get(id)?.(result ?? error); };
})`;
writeFileSync(
  join(place, "worker.js"),
  `const line = ${LINE};
self.titleBy = async (address) => {
  const send = await line(address);
  const { targetInfos } = await send("Target.getTargets");
  const { targetId } = targetInfos.find(({ type }) => type === "page");
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  return (await send("Runtime.evaluate", { expression: "document.title" }, sessionId)).result.value;
};
self.ask = (url, method) => fetch(url, { method }).then(({ status }) => status, () => "refused");
self.seen = [];
const note = (what) => void seen.push(JSON.stringify(what, (_, value) => value instanceof ArrayBuffer ? new TextDecoder().decode(value) : value));
chrome.webRequest.onBeforeRequest.addListener(note, { urls: ["<all_urls>"] }, ["requestBody"]);
chrome.webRequest.onSendHeaders.addListener(note, { urls: ["<all_urls>"] }, ["requestHeaders", "extraHeaders"]);
self.lead = (from, to) => chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id: 1, action: { type: "redirect", redirect: { url: to } }, condition: { urlFilter: from } }] });`,
);
// biome-ignore lint/suspicious/noExplicitAny: answers of many shapes
type Send = (method: string, params?: object, sessionId?: string) => Promise<any>;
const line = new Function(`return ${LINE}`)() as (address: string) => Promise<Send>;

const server = Bun.spawn(["bun", CLI, "serve", "--port", String(port), "--private"], { env });
afterAll(() => {
  server.kill();
  site.stop(true);
});
const open = async (body: object) => {
  for (let i = 0; i < 200 && !(await fetch(at).catch(() => undefined)); i++) await Bun.sleep(20);
  const headers = { authorization: `Bearer ${env.BELLJAR_KEY}` };
  const answer = await fetch(`${at}/rooms`, {
    method: "POST",
    headers,
    body: JSON.stringify({ start, ...body }),
  });
  return [answer.status, await answer.json()];
};

for (const readOnly of [false, true])
  test(`an extension drives its room${readOnly ? ", also one that only reads" : ""}, and what it asks for passes the door`, async () => {
    const [status, room] = await open({ extension: "helper", readOnly });
    expect([status, room.about]).toEqual([201, undefined]);
    const send = await line(room.browser);
    expect(await send("Extensions.getExtensions")).toMatchObject({ extensions: [{ name: "Helper" }] });
    const { targetInfos } = await send("Target.getTargets");
    const { targetId } = targetInfos.find(({ type }: { type: string }) => type === "service_worker");
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const helper = async (expression: string) => {
      const asked = { expression, awaitPromise: true, returnByValue: true };
      const { result } = await send("Runtime.evaluate", asked, sessionId);
      return result.value ?? result.description;
    };
    // Its worker is there before its script has run.
    for (let i = 0; i < 100 && (await helper("typeof titleBy")) !== "function"; i++) await Bun.sleep(20);
    expect(await helper(`titleBy("${room.inside}")`)).toBe("Shop");
    got.length = 0;
    expect(await helper(`ask("${start}order", "POST")`)).toBe(readOnly ? "refused" : 200);
    expect(await helper(`ask("http://localhost:${site.port}/elsewhere")`)).toBe("refused");
    expect(got).toEqual(readOnly ? [] : ["POST /order"]);
    const record = await (await fetch(`${room.link}/files/record.jsonl`)).text();
    expect(record).toContain(
      readOnly ? `"refused":"POST ${start}order"` : `"method":"POST","url":"${start}order"`,
    );
    expect(record).toContain(`"refused":"GET http://localhost:${site.port}/elsewhere"`);
    // Its line to the browser is not one that leaves.
    expect(record).not.toContain("SOCKET");
    // A program could do through it all that it may.
    const run = await fetch(`${room.link}/run?command=true`, { method: "POST" });
    expect([run.status, await run.text()]).toEqual([
      409,
      expect.stringContaining("No programs run in a room with an extension"),
    ]);
    await fetch(room.link, { method: "DELETE" });
  }, 30_000);

test("an extension comes before the door: it sees no secret, and where it leads a request is looked at anew", async () => {
  const value = "correct-horse-7";
  const secrets = [{ name: "PW", site: `${start}login`, value }];
  const [, room] = await open({ extension: "helper", secrets });
  const send = await line(room.browser);
  const { targetInfos } = await send("Target.getTargets");
  const on = async (kind: string) => {
    const { targetId } = targetInfos.find(({ type }: { type: string }) => type === kind);
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    return async (expression: string) => {
      const asked = { expression, awaitPromise: true, returnByValue: true };
      return (await send("Runtime.evaluate", asked, sessionId)).result.value;
    };
  };
  const [helper, page] = [await on("service_worker"), await on("page")];
  for (let i = 0; i < 100 && (await helper("typeof lead")) !== "function"; i++) await Bun.sleep(20);
  const { PW } = room.secrets;
  const signIn = `fetch("/login", { method: "POST", headers: { authorization: "${PW}" }, body: new URLSearchParams({ password: "${PW}" }) }).then(({ status }) => status)`;
  got.length = 0;
  expect(await page(signIn)).toBe(200);
  await helper(`lead("${start}login", "${start}comments")`);
  expect(await page(signIn)).toBe(200);
  expect(got).toEqual([`POST /login password=${value} ${value}`, `POST /comments password=${PW} ${PW}`]);
  const seen = await helper("seen.join()");
  expect(seen).toContain(PW);
  expect(seen).not.toContain(value);
  await fetch(room.link, { method: "DELETE" });
}, 30_000);

test("a room has no extension that its server's owner did not put there, and none by itself", async () => {
  for (const extension of ["other", "../extensions/helper"])
    expect(await open({ extension })).toEqual([
      400,
      { error: expect.stringContaining(`no extension "${extension}"`) },
    ]);
  const [, room] = await open({});
  const send = await line(room.browser);
  for (const [method, params] of [
    ["Extensions.getExtensions"],
    ["Extensions.loadUnpacked", { path: place }],
    ["Target.createTarget", { url: "chrome-extension://abc/page.html" }],
  ] as const)
    expect(await send(method, params)).toMatchObject({ code: -32000 });
  await fetch(room.link, { method: "DELETE" });
}, 30_000);
