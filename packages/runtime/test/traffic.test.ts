// SPDX-License-Identifier: Apache-2.0
// What a session makes of the page's requests: the API answers it keeps, what a step caused, and when all is quiet.
import { expect, test } from "bun:test";
import type { ActionStep } from "@belljar/contracts";
import { FakeChrome } from "../../engine/test/fake-chrome.ts";
import { RuntimeSession } from "../src/session.ts";
import { parseAndVerifyTrace, SessionTracer } from "../src/trace.ts";
import { Traffic } from "../src/traffic.ts";

const ORIGIN = "https://shop.test";
type Limits = { exchanges?: number; bytes?: number; lingerMs?: number };

/** A page whose answers are `bodies`, by request id. `"{}"` for the others. */
function chromeWith(bodies: Record<string, string> = {}): FakeChrome {
  return new FakeChrome({
    "Network.getResponseBody": ({ params }) => ({
      body: bodies[params.requestId] ?? "{}",
      base64Encoded: false,
    }),
  });
}
async function watching(
  bodies?: Record<string, string>,
  { exchanges = 500, bytes = 1e6, lingerMs = 0 }: Limits = {},
) {
  const chrome = chromeWith(bodies);
  const control = await chrome.control();
  const traffic = new Traffic(control, undefined, { exchanges, bytes, lingerMs });
  await traffic.watch();
  const ask = (id: string, path: string, more?: Parameters<FakeChrome["request"]>[2]) =>
    chrome.request(id, `${ORIGIN}${path}`, more);
  return { chrome, control, traffic, ask };
}
const paths = (traffic: Traffic, cursor = 0) =>
  traffic.exchangesSince(cursor).exchanges.map((x) => x.pathname);
const elapsed = async (work: Promise<unknown>) => {
  const start = performance.now();
  return { result: await work, ms: performance.now() - start };
};

test("the newest API answers are kept, and a reader learns how many it missed", async () => {
  const { traffic, ask } = await watching({}, { exchanges: 4 });
  for (let i = 1; i <= 3; i++) ask(`r${i}`, `/api/${i}`).all();
  await traffic.settleReads();
  const early = traffic.cursor;
  expect(early).toBe(3);
  for (let i = 4; i <= 8; i++) ask(`r${i}`, `/api/${i}`, { type: "XHR" }).all();
  await traffic.settleReads();
  const late = traffic.cursor;
  ask("r9", "/api/9", { method: "POST" }).all();
  await traffic.settleReads();
  expect(paths(traffic)).toEqual(["/api/6", "/api/7", "/api/8", "/api/9"]);
  expect(traffic.exchangesSince(early)).toMatchObject({ dropped: 2, nextCursor: 9 });
  expect(paths(traffic, late)).toEqual(["/api/9"]);
  expect(traffic.exchangesSince(late).dropped).toBe(0);
});

test("the answers together stay within their bytes, and one that is too big loses only its body", async () => {
  const big = JSON.stringify({ items: "x".repeat(6_000) });
  const some = JSON.stringify({ items: "y".repeat(1_000) });
  const { traffic, ask } = await watching({ big, b1: some, b2: some, b3: some }, { bytes: 4_096 });
  ask("small", "/api/small").all();
  ask("big", "/api/big").all();
  await traffic.settleReads();
  const [small, cut] = traffic.exchangesSince().exchanges;
  expect(small?.responseBody).toEqual({});
  expect(cut).toMatchObject({ pathname: "/api/big", responseBody: { __truncated: true, bytes: big.length } });
  for (const id of ["b1", "b2", "b3"]) ask(id, `/api/${id}`).all();
  await traffic.settleReads();
  expect(paths(traffic)).toEqual(["/api/b2", "/api/b3"]);
});

test("a part of the page is no API answer, even when its error is JSON. A JSON document is one", async () => {
  const { traffic, ask } = await watching({ css: '{"error":1}', icon: '{"error":1}', doc: '{"ok":true}' });
  const css = ask("css", "/app.css", { type: "Stylesheet", status: 404 });
  const icon = ask("icon", "/favicon.ico", { type: "Other", status: 404 });
  const doc = ask("doc", "/data.json", { type: "Document" });
  for (const asked of [css, icon, doc]) asked.start();
  expect(traffic.openCalls()).toEqual([]);
  for (const asked of [css, icon, doc]) asked.answer();
  expect(traffic.openCalls().map((call) => call.pathname)).toEqual(["/data.json"]);
  for (const asked of [css, icon, doc]) asked.finish();
  await traffic.settleReads();
  expect(paths(traffic)).toEqual(["/data.json"]);
});

test("a request that failed has no answer to keep, and a redirected one is open once, at its end", async () => {
  const { chrome, traffic, ask } = await watching();
  const lost = ask("lost", "/api/lost");
  lost.start();
  lost.fail();
  await traffic.settleReads();
  expect(paths(traffic)).toEqual([]);

  ask("moved", "/api/old").start();
  const moved = { requestId: "moved", type: "Fetch", redirectResponse: { status: 307, headers: {} } };
  const request = { url: `${ORIGIN}/api/new`, method: "GET", headers: {} };
  chrome.say("Network.requestWillBeSent", { ...moved, request }, "sess-A");
  expect(traffic.openCalls().map((call) => call.pathname)).toEqual(["/api/new"]);
  const end = ask("moved", "/api/new");
  end.answer();
  end.finish();
  expect(traffic.openCalls()).toEqual([]);
  expect(await traffic.settleAll(1, 1_000)).toBe(true);
  expect(paths(traffic)).toEqual(["/api/new"]);
});

test("a step caused only what started after it began", async () => {
  const { traffic, ask } = await watching();
  const stale = ask("old", "/api/stale", { status: 404 });
  stale.start();
  traffic.beginStep();
  ask("save", "/api/save", { method: "POST" }).all();
  stale.answer();
  stale.finish();
  traffic.endStep();
  ask("later", "/api/later").all();
  expect(traffic.caused.map((call) => call.pathname)).toEqual(["/api/save"]);
  await traffic.settleReads();
  expect(paths(traffic)).toEqual(["/api/save", "/api/stale", "/api/later"]);
});

test("a page's own polling is no proof of a step. What a person did in between is no habit", async () => {
  const { chrome, control, traffic, ask } = await watching();
  const from = (line: number) => ({
    type: "script",
    url: `${ORIGIN}/app.js`,
    lineNumber: line,
    columnNumber: 1,
  });
  const poll = (id: string) => ask(id, "/api/poll", { initiator: from(1), frameId: "frame-sess-A" });
  const save = (id: string) => ask(id, `/api/save?n=${id}`, { initiator: from(8), frameId: "frame-sess-A" });
  const moved = () =>
    chrome.say("Page.navigatedWithinDocument", { frameId: "frame-sess-A", url: `${ORIGIN}/#next` }, "sess-A");
  poll("p1").all();

  control.writers.pause();
  save("s1").all();
  moved();
  control.writers.takeBack();
  expect(traffic.changesOwnAddress).toBe(false);

  traffic.beginStep();
  save("s2").all();
  poll("p2").all();
  traffic.endStep();
  expect(traffic.caused.map((call) => [call.pathname, traffic.isHabit(call)])).toEqual([
    ["/api/save", false],
    ["/api/poll", true],
  ]);
  // Twice in one step is not the doing of one click.
  traffic.beginStep();
  save("s3").all();
  save("s4").all();
  expect(traffic.caused.map((call) => traffic.isHabit(call))).toEqual([true, true]);
  traffic.endStep();
  // Nobody acts, and the address changes: from now on a new one proves nothing.
  moved();
  expect(traffic.changesOwnAddress).toBe(true);
  // A new document has no habits yet.
  chrome.say("Page.frameNavigated", { frame: { id: "frame-sess-A", url: "https://a.test/" } }, "sess-A");
  expect(traffic.changesOwnAddress).toBe(false);
});

test("it is quiet once nothing happened for the asked time, and a request in between starts that anew", async () => {
  const { traffic, ask } = await watching();
  const first = ask("a", "/api/a");
  first.start();
  const idle = elapsed(traffic.settleAll(60, 5_000));
  await Bun.sleep(80);
  first.answer();
  first.finish();
  await Bun.sleep(20);
  const second = ask("b", "/api/b");
  second.start();
  await Bun.sleep(30);
  second.answer();
  second.finish();
  const { result, ms } = await idle;
  expect(result).toBe(true);
  expect(ms).toBeGreaterThanOrEqual(80 + 20 + 30 + 59);
});

test("a request that never ends is waited for until the deadline, and a closed session waits for nothing", async () => {
  const { traffic, ask } = await watching();
  ask("stuck", "/api/stuck").start();
  const late = await elapsed(traffic.settleAll(10, 60));
  expect(late.result).toBe(false);
  expect(late.ms).toBeGreaterThanOrEqual(59);
  const waiting = elapsed(Promise.all([traffic.settleAll(10, 30_000), traffic.settleCalls(30_000)]));
  await Bun.sleep(5);
  traffic.close();
  expect((await waiting).ms).toBeLessThan(2_000);
});

test("Chrome stops reporting requests between actions, except while the page still needs an answer", async () => {
  const { chrome, control, traffic, ask } = await watching();
  const states = () => chrome.asked.filter(({ method }) => /^Network\.(enable|disable)$/.test(method));
  const stateOf = (sessionId: string) => states().findLast((asked) => asked.sessionId === sessionId)?.method;
  const save = ask("save", "/api/save", { method: "POST" });
  save.start();
  traffic.rest();
  await Bun.sleep(5);
  expect(stateOf("sess-A")).toBe("Network.enable");
  save.answer();
  save.finish();
  await traffic.settleReads();
  // An icon may take as long as it wants.
  ask("icon", "/favicon.ico", { type: "Other" }).start();
  traffic.rest();
  await Bun.sleep(5);
  expect(stateOf("sess-A")).toBe("Network.disable");
  expect(control.targets.active.network).toBeFalsy();
  await traffic.watch();
  expect(stateOf("sess-A")).toBe("Network.enable");
});

test("the reports that stop after an action are those of the tab it was in", async () => {
  const { chrome, control, traffic } = await watching();
  traffic.rest();
  control.targets.active = { sessionId: "sess-B", type: "page" };
  await Bun.sleep(5);
  expect(chrome.of("Network.disable").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
});

test("a batch hands out what its own steps saw, and says so when some of it is gone", async () => {
  const chrome = chromeWith();
  let during = () => {};
  chrome.page = (op) => {
    if (op !== "extract") return { url: ORIGIN, title: "Shop" };
    during();
    return { ok: true, value: "text" };
  };
  const control = await chrome.control();
  const session = new RuntimeSession(control);
  const steps: ActionStep[] = [{ op: "extract", selector: "body" }];
  let id = 0;
  const load = (count: number) => {
    for (let i = 0; i < count; i++) chrome.request(`n${++id}`, `${ORIGIN}/api/${id}`).all();
  };
  await session.run(steps);
  load(3);
  await Bun.sleep(5);
  during = () => load(2);
  const whole = await session.run(steps);
  expect(whole.networkReceipts.map((receipt) => receipt.requestId)).toEqual(["n4", "n5"]);
  expect(whole.apiExchanges.map((exchange) => exchange.pathname)).toEqual(["/api/4", "/api/5"]);
  expect(whole.evidenceGap).toBeUndefined();

  during = () => load(2_100);
  const partial = await session.run(steps);
  expect(partial.networkReceipts).toHaveLength(2_000);
  expect(partial.apiExchanges).toHaveLength(500);
  expect(partial.evidenceGap).toEqual({ droppedNetworkReceipts: 100, droppedApiExchanges: 1_600 });
  await session.close();
});

test("a recording says once how many calls it missed, and repeats none", async () => {
  const { traffic, ask } = await watching({}, { exchanges: 3 });
  const tracer = new SessionTracer(traffic);
  tracer.start({ traceId: "overrun" }, { principalId: "p1", startUrl: ORIGIN });
  for (let i = 1; i <= 7; i++) ask(`r${i}`, `/api/item/${i}`).all();
  await traffic.settleReads();
  tracer.flush();
  tracer.flush();
  const { file, summary } = await tracer.stop();
  expect(summary.droppedExchanges).toBe(4);
  const { entries } = parseAndVerifyTrace(new TextDecoder().decode(file), summary.publicKeyPem);
  const seen = entries.map((entry) => (entry.kind === "http" ? entry.url : entry.kind));
  expect(seen).toEqual(["gap", ...[5, 6, 7].map((i) => `${ORIGIN}/api/item/${i}`)]);
  expect(entries[0]).toMatchObject({ reason: "http_ring_overrun", dropped: 4 });
});

test("a session keeps up to 500 answers of 16 MiB together", async () => {
  const chrome = chromeWith({ big: JSON.stringify("x".repeat(17 * 1024 * 1024)) });
  const control = await chrome.control();
  const traffic = new Traffic(control, undefined);
  await traffic.watch();
  chrome.request("big", `${ORIGIN}/api/big`).all();
  for (let i = 0; i < 502; i++) chrome.request(`r${i}`, `${ORIGIN}/api/${i}`).all();
  await traffic.settleReads(5_000);
  const { exchanges, dropped } = traffic.exchangesSince(0);
  expect([exchanges.length, dropped]).toEqual([500, 3]);
});
