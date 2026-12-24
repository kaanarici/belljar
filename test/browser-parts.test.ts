// SPDX-License-Identifier: Apache-2.0
// The parts around Chrome without Chrome: in its place is a stand-in that says and refuses what a test wants, also what
// the real one does once in a long while.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DevTools, Listener } from "../src/browser/devtools.ts";
import { Downloads } from "../src/browser/downloads.ts";
import { Recorder } from "../src/browser/recorder.ts";
import { RequestGate } from "../src/browser/request-gate.ts";
import { Allowlist } from "../src/policy/allowlist.ts";
import { Secrets } from "../src/policy/secrets.ts";
import { REQUEST_LOG, RequestLog } from "../src/storage/request-log.ts";
import { newBase } from "./help.ts";

const base = newBase();
const SITE = "https://shop.example";
let count = 0;
function standIn(answer: (method: string) => unknown = () => ({})) {
  const listeners: Listener[] = [];
  const sent: string[] = [];
  const devtools = {
    listen: (listener: Listener) => void listeners.push(listener),
    async send(method: string) {
      sent.push(method);
      return answer(method);
    },
  } as unknown as DevTools;
  const say = async (method: string, params: object) => {
    for (const listener of listeners) listener(method, params as Record<string, unknown>, "page");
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

test("a request goes on only once it is in the log", async () => {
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
    maxRequests: 9,
  });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.continueRequest"]);
  expect(logged).toContain(`"url":"${SITE}/order"`);
});

test("a request does not go on if anything fails while it is looked at", async () => {
  const { log } = newLog();
  const { devtools, sent, say } = standIn();
  const secrets = new Secrets([]);
  secrets.inject = () => Promise.reject(new Error("a fault of ours"));
  new RequestGate({ devtools, log, allowlist: new Allowlist([SITE]), secrets, maxRequests: 9 });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.failRequest"]);
});

test("nor if Chrome does not take what was changed in it", async () => {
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
    maxRequests: 9,
  });
  await say("Fetch.requestPaused", paused(`${SITE}/order`));
  expect(sent).toEqual(["Fetch.continueRequest", "Fetch.failRequest"]);
});

test("nothing is recorded while a person has the browser", async () => {
  const { devtools, say } = standIn(() => ({ frameTree: { frame: { url: SITE } } }));
  const folder = join(base, "recording");
  const recorder = new Recorder(folder, devtools);
  await recorder.addPage("page");
  const pictures = () => readdirSync(folder).filter((name) => name.endsWith(".jpg")).length;
  recorder.isPaused = true;
  await say("Page.screencastFrame", { data: "", sessionId: 1 });
  expect(pictures()).toBe(0);
  recorder.isPaused = false;
  // One of what they left may still wait to be kept: the next change of the page is theirs no more.
  await Bun.sleep(600);
  await say("Page.screencastFrame", { data: "", sessionId: 2 });
  expect(pictures()).toBe(1);
});

test("a site chooses neither where a download goes nor the name of one that is there", async () => {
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
  // Chrome says that it is there, and it is not.
  await say("Browser.downloadProgress", { guid: "4", state: "completed" });
  expect(filed).toEqual([`downloads/${names.at(-1)}`, "downloads/Q4_1_.csv lost"]);
  expect(readFileSync(join(folder, "report.csv"), "utf8")).toBe("an older one");
  expect(existsSync(join(folder, "6"))).toBe(false);
});
