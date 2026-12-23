// SPDX-License-Identifier: Apache-2.0
// Real Chrome and a page that never stops growing: it is ended, and the others live on.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { formatGenerationEtag } from "@belljar/contracts";
import { Daemon, refusal, until } from "./harness.ts";

const GROW = `<script>const kept = []; setInterval(() => {
  const more = new Uint32Array(20 * 2 ** 18);
  for (let i = 0; i < more.length; i++) more[i] = i * 2654435761;
  if (kept.length < 200) kept.push(more);
}, 10)</script>`;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: ({ url }) =>
    new Response(`<h1>hello</h1>${url.endsWith("/grow") ? GROW : ""}`, {
      headers: { "content-type": "text/html" },
    }),
});
const origin = `http://127.0.0.1:${site.port}`;
const daemon = new Daemon({ backend: undefined, admission: { maxMemoryMiB: 3_000 } });
beforeAll(() => daemon.server.ready);
afterAll(async () => {
  await daemon.server.close();
  site.stop(true);
});

const create = () => daemon.create(undefined, { ttlMs: 60_000, egress: { allowLoopbackOrigins: [origin] } });
async function open() {
  const at = `/v1/leases/${(await create()).body.handle}`;
  const status = async () => (await daemon.ask(`${at}?include=owner`)).body;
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
