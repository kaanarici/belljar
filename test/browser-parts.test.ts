// SPDX-License-Identifier: Apache-2.0
// The parts around Chrome, tested without Chrome: a fake returns and rejects whatever a test needs, including what the
// real one does only rarely.
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DevTools, type Handlers } from "../src/browser/devtools.ts";
import { Downloads } from "../src/browser/downloads.ts";
import { Recorder } from "../src/browser/recorder.ts";
import { RequestGate } from "../src/browser/request-gate.ts";
import { Allowlist } from "../src/policy/allowlist.ts";
import { Secrets } from "../src/policy/secrets.ts";
import { noteKilledRoom, REQUEST_LOG, RequestLog, readLog } from "../src/storage/request-log.ts";
import { newBase } from "./help.ts";

const base = newBase();
const SITE = "https://shop.example";
let count = 0;
function standIn(answer: (method: string) => unknown = () => ({})) {
  const all: Handlers[] = [];
  const sent: string[] = [];
  const devtools = {
    listen: (handlers: Handlers) => void all.push(handlers),
    async send(method: string) {
      sent.push(method);
      return answer(method);
    },
  } as unknown as DevTools;
  const say = async (method: string, params: object) => {
    for (const handlers of all) handlers[method]?.(params as Record<string, unknown>, "page");
    await Bun.sleep(20);
  };
  return { devtools, sent, say };
}
const newLog = () => {
  const file = join(base, `${++count}-${REQUEST_LOG}`);
  return { log: new RequestLog(file, SITE), read: () => readFileSync(file, "utf8") };
};
const paused = (url: string, headers = {}) => ({
  requestId: "1",
  request: { url, method: "GET", headers },
});

test("events are received whole and in order, and one that nobody asked for is not even parsed", async () => {
  const [from, to] = [new PassThrough(), new PassThrough()];
  const devtools = new DevTools({ from, to });
  const got: unknown[] = [];
  devtools.listen({ "A.b": ({ n }, sessionId) => void got.push([n, sessionId]) });
  devtools.listen({ "A.b": () => void got.push("again") });
  const answer = devtools.send("C.d");
  const text = [
    '{"method":"A.b","params":{"n":"é"},"sessionId":"s"}',
    '{"method":"A.bc","params":this is not JSON}',
    '{"params":{"n":2},"method":"A.b"}',
    '{"id":1,"result":{"ok":true}}',
  ];
  // In pieces of three bytes, so that names, characters and ends are cut.
  const bytes = Buffer.from(text.map((one) => `${one}\0`).join(""));
  for (let i = 0; i < bytes.length; i += 3) from.write(bytes.subarray(i, i + 3));
  expect(await answer).toEqual({ ok: true });
  expect(got).toEqual([["é", "s"], "again", [2, ""], "again"]);
});

test("numbers go on from the last request of an earlier room, although its responses came in another order", () => {
  const file = join(base, "numbers.jsonl");
  const at = "2026-12-25T00:00:00.000Z";
  const lines = [
    { room: "opened" },
    { n: 1, method: "POST" },
    { n: 2, method: "GET" },
    { n: 1, status: 200 },
  ];
  const text = lines.map((line) => JSON.stringify({ at, ...line })).join("\n");
  // The earlier room was killed while it wrote its last line.
  writeFileSync(file, `${text}\n{"at":"2026-12-25T00:0`);
  const log = new RequestLog(file, SITE);
  const redacted = new Secrets([]).redact(SITE);
  expect(log.sent({ method: "GET", url: redacted })).toBe(3);
  const rooms = readLog(file).flatMap(({ room, why }) => (room ? [[room, why]] : []));
  expect(rooms).toEqual([
    ["opened", undefined],
    ["closed", "it was killed"],
    ["opened", undefined],
  ]);
  // Another program wrote into the line of request 4, but that of its status is whole.
  appendFileSync(file, `{"at":"2026oops\n${JSON.stringify({ at, n: 4, status: 500 })}\n`);
  const next = new RequestLog(file, SITE);
  expect(next.sent({ method: "GET", url: redacted })).toBe(5);
  const killed = () => readLog(file).filter(({ why }) => why === "it was killed").length;
  expect(killed()).toBe(2);
  next.closed("done");
  next.answered(5, 200);
  noteKilledRoom(file);
  expect(killed()).toBe(2);
  // A whole line without a line break stays whole.
  const whole = `{"at":"${at}","person":"no end"}`;
  appendFileSync(file, whole);
  expect(new RequestLog(file, SITE).sent({ method: "GET", url: redacted })).toBe(6);
  expect(readFileSync(file, "utf8").split("\n")).toContain(whole);
  expect(readLog(file).slice(-2)).toMatchObject([{ room: "opened" }, { n: 6 }]);
});

const open = { maxRequests: 9, egress: { closeToNew: () => {}, close: () => {} }, ownAddress: () => "" };
test("a request is sent only after it has been logged", async () => {
  const { log, read } = newLog();
  let logged = "";
  const { devtools, sent, say } = standIn((method) => {
    if (method === "Fetch.continueRequest") logged = read();
    return {};
  });
  new RequestGate({
    devtools,
    log,
    allowlist: new Allowlist([SITE]),
    secrets: new Secrets([]),
    ...open,
  });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.continueRequest"]);
  expect(logged).toContain(`"url":"${SITE}/order"`);
});

test("a request is not sent if checking it fails", async () => {
  const { log } = newLog();
  const { devtools, sent, say } = standIn();
  const secrets = new Secrets([]);
  secrets.inject = () => Promise.reject(new Error("a fault of ours"));
  new RequestGate({ devtools, log, allowlist: new Allowlist([SITE]), secrets, ...open });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.failRequest"]);
});

test("a request is not sent if Chrome rejects the changes to it", async () => {
  const { log } = newLog();
  const { devtools, sent, say } = standIn((method) => {
    if (method === "Fetch.continueRequest") throw new Error("Invalid header");
    return {};
  });
  new RequestGate({
    devtools,
    log,
    allowlist: new Allowlist([SITE]),
    secrets: new Secrets([]),
    ...open,
  });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.continueRequest", "Fetch.failRequest"]);
});

test("a paused recorder saves no pictures", async () => {
  const { devtools, say } = standIn(() => ({ frameTree: { frame: { url: SITE } } }));
  const folder = join(base, "recording");
  const recorder = new Recorder(folder, devtools);
  await recorder.addPage("page");
  const pictures = () => readdirSync(folder).filter((name) => name.endsWith(".jpg")).length;
  recorder.isPaused = true;
  // The first picture begins the pause between two, and the second one arrives in it.
  for (const sessionId of [1, 2]) await say("Page.screencastFrame", { data: "aa", sessionId });
  recorder.isPaused = false;
  await Bun.sleep(600);
  expect(pictures()).toBe(0);
  await say("Page.screencastFrame", { data: "", sessionId: 2 });
  expect(pictures()).toBe(1);
});

test("a site can neither choose where a download is stored nor overwrite an existing file", async () => {
  const folder = join(base, "downloads");
  await Bun.write(join(folder, "report.csv"), "an older one");
  const filed: string[] = [];
  const { devtools, say } = standIn();
  const downloads = new Downloads({
    devtools,
    folder,
    stage: async (path) => path,
    onFiled: (path, _, lost) => void filed.push(lost ? `${path} lost` : path),
  });
  const names = ["../../.ssh/keys", ".hidden", "a/b\\c", "", "Q4#1?.csv", "REPORT.csv", "report.csv"].map(
    (suggestedFilename, i) => downloads.nameOf({ guid: String(i), url: SITE, suggestedFilename }),
  );
  expect(names.slice(0, 5)).toEqual(["__.._.ssh_keys", "_hidden", "a_b_c", "download", "Q4_1_.csv"]);
  expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
  expect(names.at(-1)).toMatch(/^report \(\d\)\.csv$/);
  writeFileSync(join(folder, "6"), "a new one");
  await say("Browser.downloadProgress", { guid: "6", state: "completed" });
  // Chrome reports that this file is complete, but it does not exist.
  await say("Browser.downloadProgress", { guid: "4", state: "completed" });
  expect(filed).toEqual([`downloads/${names.at(-1)}`, "downloads/Q4_1_.csv lost"]);
  expect(readFileSync(join(folder, "report.csv"), "utf8")).toBe("an older one");
  expect(existsSync(join(folder, "6"))).toBe(false);
});
