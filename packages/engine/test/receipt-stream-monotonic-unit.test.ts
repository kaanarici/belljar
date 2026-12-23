// SPDX-License-Identifier: Apache-2.0
// What Chrome and its proxy saw is one stream that only grows at its end.
import { afterEach, beforeEach, expect, test } from "bun:test";
import http from "node:http";
import type { NetworkReceipt } from "@belljar/contracts";
import type { QuietBrowserControl } from "../src/control.ts";
import { HostEgressBroker, MAX_RECEIPTS_PER_LEASE } from "../src/egress.ts";
import { FakeChrome } from "./fake-chrome.ts";

const LEASE = "lease-1";
const POLICY = { allowedOrigins: ["http://allowed-only.invalid"], allowPublicInternet: false };

let broker: HostEgressBroker;
const controls: QuietBrowserControl[] = [];

beforeEach(async () => {
  broker = await HostEgressBroker.start();
  broker.bind(LEASE, 1, POLICY);
});
afterEach(async () => {
  for (const control of controls.splice(0)) await control.close();
  await broker.close();
});

/** One request the proxy refuses, so it writes exactly one receipt. */
function askProxy(tag: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const path = `http://127.0.0.1:9/${tag}`;
    http
      .get({ host: "127.0.0.1", port: broker.port, path, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      })
      .on("error", reject);
  });
}

async function attach() {
  const chrome = new FakeChrome();
  const control = await chrome.control({ broker });
  controls.push(control);
  return { chrome, control, load: (id: string) => chrome.request(id, `https://example.invalid/${id}`).all() };
}
const urls = (receipts: readonly NetworkReceipt[]) => receipts.map((receipt) => receipt.url);
const asked = (...tags: string[]) => tags.map((tag) => `http://127.0.0.1:9/${tag}`);

test("receipts of both keep their place and are never made anew", async () => {
  const { control, load } = await attach();
  let held = control.networkReceipts();
  for (let i = 0; i < 20; i++) {
    load(`page-${i}`);
    expect(await askProxy(`proxy-${i}`)).toBe(403);
    load(`page-${i}-late`);
    const now = control.networkReceipts();
    expect(now.length).toBe(held.length + 3);
    expect(held.every((receipt, at) => now[at] === receipt)).toBe(true);
    held = now;
  }
  expect(control.log.dropped).toBe(0);
  expect(held.filter((receipt) => broker.getReceipts().includes(receipt))).toEqual(broker.getReceipts());
  expect(control.flightTrace().network).toEqual(held);
});

test("a control that comes later has what the proxy saw before, once", async () => {
  await askProxy("before-1");
  await askProxy("before-2");
  const { control } = await attach();
  await askProxy("after");
  expect(urls(control.networkReceipts())).toEqual(asked("before-1", "before-2", "after"));
});

test("a closed control hears nothing of the next lease", async () => {
  const { control } = await attach();
  await askProxy("kept");
  await control.close();
  broker.revoke();
  broker.bind(LEASE, 1, POLICY);
  await askProxy("after-close");
  expect(urls(control.networkReceipts())).toEqual(asked("kept"));
  expect(urls(broker.getReceipts())).toEqual(asked("after-close"));
});

test("two listeners on the proxy stop one by one", async () => {
  const seen: string[] = [];
  const listener = ({ url }: NetworkReceipt) => seen.push(url);
  const [off, offTwin] = [broker.onReceipt(listener), broker.onReceipt(listener)];
  await askProxy("both");
  off();
  off();
  await askProxy("twin-only");
  offTwin();
  await askProxy("none");
  expect(seen).toEqual(asked("both", "both", "twin-only"));
});

test("the oldest receipts make room, and it says how many did", async () => {
  const { control, load } = await attach();
  const room = MAX_RECEIPTS_PER_LEASE * 2;
  for (let i = 0; i < room + 7; i++) load(`cap-${i}`);
  const receipts = control.networkReceipts();
  expect(receipts.length).toBe(room);
  expect(receipts[0]?.url).toBe("https://example.invalid/cap-7");
  expect(control.egressMeteringStats().droppedReceipts).toBe(7);
  expect(control.log.receipts.since(3)).toMatchObject({ dropped: 4, nextCursor: room + 7 });
  expect(control.log.receipts.since(room).items).toHaveLength(7);
});

test("a request that takes long is not forgotten while a thousand others start", async () => {
  const { chrome, control } = await attach();
  const slow = chrome.request("slow", "https://example.invalid/slow", { bytes: 4_321 });
  slow.start();
  for (let i = 0; i < MAX_RECEIPTS_PER_LEASE + 50; i++)
    chrome.request(`other-${i}`, `https://example.invalid/${i}`).start();
  slow.answer();
  slow.finish();
  expect(control.networkReceipts().at(-1)).toMatchObject({ requestId: "slow", bytesReceived: 4_321 });
  expect(control.bytesByResourceType().fetch).toBe(4_321);
});

test("what the proxy forgot before a control came counts as dropped, once", async () => {
  let next = 0;
  const total = MAX_RECEIPTS_PER_LEASE + 5;
  const ask = async () => {
    for (let i = next++; i < total; i = next++) await askProxy(`pre-${i}`);
  };
  await Promise.all(Array.from({ length: 25 }, ask));
  const { control } = await attach();
  expect(control.networkReceipts().length).toBe(MAX_RECEIPTS_PER_LEASE);
  await askProxy("post");
  expect(control.networkReceipts().length).toBe(MAX_RECEIPTS_PER_LEASE + 1);
  expect(control.log.dropped).toBe(5);
});
