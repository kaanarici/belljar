// SPDX-License-Identifier: Apache-2.0
// Real Chrome and pages that take more and more memory: who has to go, and that the others live on.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { formatGenerationEtag } from "@belljar/contracts";
import { Daemon, KEY, OTHER_KEY, refusal, until } from "./harness.ts";

const GROW = `<script>const kept = []; setInterval(() => {
  const more = new Uint32Array(20 * 2 ** 18);
  for (let i = 0; i < more.length; i++) more[i] = i * 2654435761;
  if (kept.length < 200) kept.push(more);
}, 10)</script>`;
/** Takes as much as it is told to. */
const FOLLOW = `<script>const kept = []; setInterval(async () => {
  const wanted = Number(await (await fetch("/wanted" + location.search)).text());
  while (kept.length < wanted) kept.push(new Uint8Array(2 ** 20).fill(kept.length % 250 + 1));
}, 200)</script>`;
const wantedMiB: Record<string, number> = { many: 0, one: 0 };
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch({ url }) {
    const { pathname, search } = new URL(url);
    if (pathname === "/wanted") return new Response(`${wantedMiB[search.slice(1)]}`);
    const script = { "/grow": GROW, "/follow": FOLLOW }[pathname] ?? "";
    return new Response(`<h1>hello</h1>${script}`, { headers: { "content-type": "text/html" } });
  },
});
const origin = `http://127.0.0.1:${site.port}`;
afterAll(() => site.stop(true));

/** One for each test, as it learns from the sizes of its sessions. */
let daemon: Daemon;
beforeEach(async () => {
  daemon = new Daemon({
    apiKeys: [
      { keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true },
      { keyId: "b", key: OTHER_KEY, principalId: "tenant-b", allowAnyLoopback: true },
    ],
    backend: undefined,
    admission: { maxMemoryMiB: 3_000 },
  });
  await daemon.server.ready;
});
afterEach(() => daemon.server.close());

const create = (token = KEY) =>
  daemon.create(undefined, { ttlMs: 60_000, egress: { allowLoopbackOrigins: [origin] } }, { token });
async function open(key = KEY) {
  let handle = "";
  await until(async () => (handle = (await create(key)).body.handle), 20_000);
  const at = `/v1/leases/${handle}`;
  const status = async () => (await daemon.ask(`${at}?include=owner`, "GET", { token: key })).body;
  await until(async () => (await status()).ready, 20_000);
  const { generation, owner } = await status();
  const headers = { "if-match": formatGenerationEtag(generation) };
  const attach = { token: owner.token, headers, body: { op: "attach", capability: "full" } };
  const { token } = (await daemon.ask(`${at}/control`, "POST", attach)).body.grant;
  const op = (name: string, args: object = {}) =>
    daemon.ask(`${at}/ops`, "POST", { token, headers, body: { op: name, args } });
  return { op, status };
}

test("a session that grows without end is ended, and nobody else is", async () => {
  const [greedy, modest] = [await open(), await open()];
  // Nobody knows yet what these two will need, so there is no room for a third.
  const full = await create();
  expect(refusal(full)).toEqual([429, "capacity_refused", "host_memory_ceiling"]);
  expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0);

  expect((await modest.op("goto", { url: origin })).status).toBe(200);
  await greedy.op("goto", { url: `${origin}/grow` });
  await until(async () => (await greedy.status()).retirement, 30_000);
  expect(refusal(await greedy.op("snapshot"))).toEqual([410, "lease_expired", "host_memory_exhausted"]);
  expect((await modest.op("snapshot")).body.value.tree).toContain("hello");
}, 60_000);

test("when many sessions of one customer fill the memory, another keeps its only one, though it is the largest", async () => {
  const follow = async (who: string, key: string) => {
    const session = await open(key);
    expect((await session.op("goto", { url: `${origin}/follow?${who}` })).status).toBe(200);
    return session;
  };
  const one = await follow("one", OTHER_KEY);
  const many = [await follow("many", KEY), await follow("many", KEY), await follow("many", KEY)];
  const lost = async () => {
    const all = await Promise.all(many.map(async ({ status }) => (await status()).retirement));
    return all.filter(Boolean).length;
  };
  wantedMiB.one = 500;
  // Never as much as the one session has.
  for (let mib = 0; mib < 480 && !(await lost()); mib += 20) {
    wantedMiB.many = mib;
    await Bun.sleep(400);
  }
  wantedMiB.many = 0;
  await until(lost, 5_000);
  expect((await one.op("snapshot")).body.value.tree).toContain("hello");
  expect(await lost()).toBeLessThan(many.length);
}, 90_000);
