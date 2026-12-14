import { afterEach, beforeEach, expect, test } from "bun:test";
import http from "node:http";
import type * as Contracts from "@belljar/contracts";
import type { QuietCdpClient } from "../src/cdp.ts";
import { QuietBrowserControl } from "../src/control.ts";
import { HostEgressBroker, MAX_RECEIPTS_PER_LEASE } from "../src/egress.ts";

const LEASE = "lease-stream";
const POLICY: Contracts.EgressPolicy = {
  allowedOrigins: ["http://allowed-only.invalid"],
  allowPublicInternet: false,
};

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

/** One refused proxy request, so the broker records exactly one receipt. */
function brokerRequest(tag: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: broker.port,
        method: "GET",
        path: `http://127.0.0.1:9/${tag}`,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function attach(sessionId: string, role: Contracts.ControlRole = "owner") {
  const handlers = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  const cdp = {
    isClosed: false,
    browserVersion: "test",
    on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) {
      const set = handlers.get(method) ?? new Set();
      handlers.set(method, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    async send() {
      return {};
    },
    async getMainFrameId() {
      return "frame-main";
    },
  } as unknown as QuietCdpClient;
  const control = await QuietBrowserControl.attach({
    leaseId: LEASE,
    principalId: "tenant",
    generation: 1,
    capability: "read",
    role,
    deadlineMs: Date.now() + 60_000,
    cdp,
    sessionId,
    preEnabled: true,
    initialMainFrameId: "frame-main",
    broker,
    egressPolicy: { followOffsiteRedirects: true },
    readiness: { engineVersion: "test" } as Parameters<typeof QuietBrowserControl.attach>[0]["readiness"],
    assertActive: () => {},
  });
  controls.push(control);
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const fn of handlers.get(method) ?? []) fn(params, sessionId);
  };
  const cdpReceipt = (requestId: string) => {
    emit("Network.requestWillBeSent", {
      requestId,
      type: "Fetch",
      request: { url: `https://example.invalid/${requestId}`, method: "GET", headers: {} },
    });
    emit("Network.loadingFinished", { requestId, encodedDataLength: 10 });
  };
  return { control, cdpReceipt };
}

const urls = (receipts: readonly Contracts.NetworkReceipt[]) => receipts.map((r) => r.url);

test("interleaved CDP and broker receipts form one append-only stream that keeps object identity", async () => {
  const { control, cdpReceipt } = await attach("sess-a");
  let held = control.networkReceipts();
  for (let act = 0; act < 20; act++) {
    cdpReceipt(`cdp-${act}`);
    expect(await brokerRequest(`broker-${act}`)).toBe(403);
    cdpReceipt(`cdp-${act}-late`);
    const now = control.networkReceipts();
    expect(now.length).toBe(held.length + 3);
    for (let i = 0; i < held.length; i++) expect(now[i]).toBe(held[i] as Contracts.NetworkReceipt);
    expect(now.at(-2)?.url).toBe(`http://127.0.0.1:9/broker-${act}`);
    held = now;
  }
  expect(held.length).toBe(60);
  expect(control.droppedReceipts).toBe(0);
  expect(new Set(held).size).toBe(held.length);
  const brokerReceipts = broker.getReceipts();
  expect(brokerReceipts.length).toBe(20);
  expect(held.filter((r) => brokerReceipts.includes(r))).toEqual(brokerReceipts);
  expect(control.flightTrace().network).toEqual(held);
});

test("a control attaching mid-lease sees earlier broker receipts once, then every later one", async () => {
  await brokerRequest("before-1");
  await brokerRequest("before-2");
  const owner = await attach("sess-owner");
  const observer = await attach("sess-observer", "observer");
  await brokerRequest("after-1");
  const expected = ["before-1", "before-2", "after-1"].map((tag) => `http://127.0.0.1:9/${tag}`);
  expect(urls(owner.control.networkReceipts())).toEqual(expected);
  expect(urls(observer.control.networkReceipts())).toEqual(expected);
  expect(urls(broker.getReceipts())).toEqual(expected);
});

test("closing a control stops broker receipts from a reused slot leaking into its stream", async () => {
  const { control } = await attach("sess-closed");
  await brokerRequest("kept");
  await control.close();
  broker.revoke();
  broker.bind(LEASE, 1, POLICY);
  await brokerRequest("after-close");
  expect(urls(control.networkReceipts())).toEqual(["http://127.0.0.1:9/kept"]);
  expect(urls(broker.getReceipts())).toEqual(["http://127.0.0.1:9/after-close"]);
});

test("broker onReceipt unsubscribe is idempotent and per subscription", async () => {
  const seen: string[] = [];
  const listener = (r: Contracts.NetworkReceipt) => seen.push(r.url);
  const off = broker.onReceipt(listener);
  const offTwin = broker.onReceipt(listener);
  await brokerRequest("both");
  off();
  off();
  await brokerRequest("twin-only");
  offTwin();
  await brokerRequest("none");
  expect(seen).toEqual(["both", "both", "twin-only"].map((tag) => `http://127.0.0.1:9/${tag}`));
  expect(broker.getReceipts().length).toBe(3);
});

test("the unified ring stays bounded at twice the per-lease cap and counts evictions", async () => {
  const { control, cdpReceipt } = await attach("sess-cap");
  const capacity = MAX_RECEIPTS_PER_LEASE * 2;
  const total = capacity + 7;
  for (let i = 0; i < total; i++) cdpReceipt(`cap-${i}`);
  const receipts = control.networkReceipts();
  expect(receipts.length).toBe(capacity);
  expect(receipts[0]?.url).toBe("https://example.invalid/cap-7");
  expect(receipts.at(-1)?.url).toBe(`https://example.invalid/cap-${total - 1}`);
  expect(control.droppedReceipts).toBe(7);
  expect(control.egressMeteringStats().droppedReceipts).toBe(7);
});

test("broker receipts evicted before attach count as dropped exactly once", async () => {
  const total = MAX_RECEIPTS_PER_LEASE + 5;
  let next = 0;
  await Promise.all(
    Array.from({ length: 25 }, async () => {
      for (let i = next++; i < total; i = next++) await brokerRequest(`pre-${i}`);
    }),
  );
  expect(broker.droppedReceipts).toBe(5);
  const { control } = await attach("sess-late");
  expect(control.networkReceipts().length).toBe(MAX_RECEIPTS_PER_LEASE);
  await brokerRequest("post");
  expect(broker.droppedReceipts).toBe(6);
  expect(control.networkReceipts().length).toBe(MAX_RECEIPTS_PER_LEASE + 1);
  expect(control.droppedReceipts).toBe(5);
});
