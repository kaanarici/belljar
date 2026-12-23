// SPDX-License-Identifier: Apache-2.0
// `--owner-dir` with real processes and real Chrome: sessions outlive the daemon in front of them, and end
// when they should.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenerationEtag } from "@belljar/contracts";
import { type Ask, ask, refusal, until } from "./harness.ts";

const KEY = "belljar_sk_owners_0123456789";
const dir = mkdtempSync(join(tmpdir(), "belljar-owners-test-"));
const ownerDir = join(dir, "o");
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) =>
    new Response(`<h1>cookie: ${req.headers.get("cookie") ?? "none"}</h1>`, {
      headers: { "content-type": "text/html", "set-cookie": "who=ada" },
    }),
});
const origin = `http://127.0.0.1:${site.port}`;
let front: ChildProcess;
let at = "";

async function start(env: Record<string, string> = {}): Promise<void> {
  const locator = join(dir, "locator.json");
  rmSync(locator, { force: true });
  const flags = ["--port=0", `--owner-dir=${ownerDir}`, "--max-concurrent=2", "--allow-loopback-egress"];
  const main = join(import.meta.dir, "../src/main.ts");
  front = spawn(process.execPath, [main, ...flags, `--locator-file=${locator}`], {
    env: { ...process.env, BELLJAR_DAEMON_API_KEY: KEY, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await until(async () => {
    try {
      at = JSON.parse(readFileSync(locator, "utf8")).url;
      return (await fetch(`${at}/livez`)).ok;
    } catch {
      return false;
    }
  }, 10_000);
}
async function stop(signal: NodeJS.Signals): Promise<void> {
  const isGone = once(front, "exit");
  front.kill(signal);
  await isGone;
}
beforeAll(() => start(), 20_000);
afterAll(async () => {
  await stop("SIGTERM");
  site.stop(true);
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const call = (path: string, method?: string, options: Ask = {}) =>
  ask(`${at}${path}`, method, { token: KEY, ...options });
async function create(key: string, ttlMs = 60_000) {
  const answer = await call("/v1/leases?waitMs=20000", "POST", {
    headers: { "idempotency-key": key },
    body: { ttlMs, egress: { allowLoopbackOrigins: [origin] } },
  });
  return { ...answer, path: `/v1/leases/${answer.body.handle}` };
}
async function open(key: string, ttlMs?: number) {
  const { body, path } = await create(key, ttlMs);
  let lease = body.status;
  while (!lease?.ready) lease = (await call(`${path}?waitMs=2000&include=owner`)).body;
  const headers = { "if-match": formatGenerationEtag(lease.generation) };
  const attached = await call(`${path}/control`, "POST", {
    token: lease.owner.token,
    headers,
    body: { op: "attach", capability: "full" },
  });
  const { token } = attached.body.grant;
  const as = (route: string, method: string, given: unknown) =>
    call(`${path}${route}`, method, { token, headers, body: given });
  return {
    path,
    handle: body.handle as string,
    op: (op: string, args: object = {}) => as("/ops", "POST", { op, args }),
    issue: (more: object) => as("/control", "POST", { op: "issue", ...more }),
    upload: (bytes: Uint8Array) => as("/uploads?filename=big.bin", "POST", bytes),
    end: () => call(path, "DELETE", { headers }),
  };
}
const owners = () =>
  readdirSync(ownerDir)
    .filter((name) => /^[0-9a-f]{16}\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(ownerDir, name), "utf8")).pid as number);
const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const events = async (event: string) =>
  (await call(`/v1/audit?event=${event}`)).body.events.map(({ leaseId }: { leaseId: string }) => leaseId);

test("a session survives a crash of the daemon in front of it, with its page and its key", async () => {
  const session = await open("one");
  expect((await session.op("goto", { url: origin })).status).toBe(200);
  const big = new Uint8Array(12 * 1024 * 1024).fill(7);
  expect((await session.upload(big)).body).toMatchObject({ bytes: big.byteLength });
  const { endpoint } = (await session.issue({ scope: "live_view" })).body;
  expect(endpoint.url).toBe(`${at}${session.path}/live`);
  const { ticket } = (await session.issue({ scope: "cdp_owner", ticketTtlMs: 30_000 })).body;
  const socket = new WebSocket(ticket.wsUrl);
  await once(socket as never, "open");
  const answer = once(socket as never, "message");
  socket.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  expect(String((await answer)[0].data)).toContain("Chrome/");

  await stop("SIGKILL");
  await start();
  expect((await session.op("snapshot")).body.value.tree).toContain("cookie: none");
  expect((await session.op("goto", { url: origin })).status).toBe(200);
  expect((await session.op("snapshot")).body.value.tree).toContain("who=ada");
  expect((await create("one")).body.handle).toBe(session.handle);
  expect((await call("/v1/leases")).body.leases).toHaveLength(1);
  expect((await session.end()).status).toBe(200);
  expect((await call(session.path)).body.state).toBe("reaped");
  expect((await create("one")).body.status.state).toBe("reaped");
}, 60_000);

test("there is room for as many sessions as the daemon was told", async () => {
  const [first, second] = [await open("a"), await open("b")];
  expect(refusal(await create("c"))).toEqual([429, "capacity_refused", "max_active_slots_reached"]);
  await Promise.all([first.end(), second.end()]);
  await until(() => owners().length === 0, 15_000);
}, 60_000);

test("nothing stays of a session that ended, nor of a process that came and went while the daemon was frozen", async () => {
  const slots = () => readdirSync(ownerDir).filter((name) => /^[0-9a-f]{16}\./.test(name));
  const before = new Set(slots());
  const fresh = (kind: string) => slots().find((name) => name.endsWith(kind) && !before.has(name));
  await (await open("ended")).end();
  await until(() => !fresh("json") && !fresh("log"), 20_000);
  const asked = create("frozen");
  await until(() => fresh("log"), 10_000);
  front.kill("SIGSTOP");
  try {
    await until(() => fresh("json"), 15_000);
    // It goes after five seconds without a session. Until its parent wakes, its id stays taken.
    await Bun.sleep(8_000);
  } finally {
    front.kill("SIGCONT");
  }
  expect((await asked).status).toBe(503);
  expect(fresh("json")).toBeUndefined();
}, 60_000);

test("one whose process dies is reported lost, once, and makes room", async () => {
  const session = await open("doomed");
  const [pid = 0] = owners();
  process.kill(pid, "SIGKILL");
  await until(async () => (await events("lease.lost")).includes(session.handle), 10_000);
  expect(refusal(await call(session.path))).toEqual([410, "lease_lost", "owner_boot_lost"]);
  expect((await call("/v1/leases")).body.leases).toEqual([]);
  expect((await events("lease.lost")).filter((id: string) => id === session.handle)).toHaveLength(1);
  await (await open("next")).end();
}, 60_000);

test("a day-long session nobody uses gives its place back, also behind a daemon that did not start it", async () => {
  const idle = { BELLJAR_TEST_IDLE_MS: "4000" };
  const day = 24 * 60 * 60_000;
  await stop("SIGTERM");
  await start(idle);
  const [before, after] = [await open("before", day), await open("after", day)];
  // Its own process keeps the clock.
  await stop("SIGKILL");
  await start(idle);
  expect(refusal(await create("early"))).toEqual([429, "capacity_refused", "max_active_slots_reached"]);
  let next = await create("late-0", day);
  for (let i = 1; next.status === 429 && i < 60; i++) {
    await Bun.sleep(250);
    next = await create(`late-${i}`, day);
  }
  expect(next.status).toBe(201);
  for (const { path } of [before, after])
    expect((await call(path)).body).toMatchObject({
      state: "reaped",
      retirement: { reason: "idle_expired" },
    });
  expect(refusal(await before.op("snapshot"))).toEqual([410, "lease_expired", "idle_expired"]);
  await stop("SIGTERM");
  await start();
}, 90_000);

test("stopping the daemon ends every session and leaves no process behind", async () => {
  await open("last");
  const pids = owners();
  expect(pids.every(isRunning)).toBe(true);
  await stop("SIGTERM");
  await until(() => !pids.some(isRunning), 15_000);
  await start();
  expect((await call("/v1/leases")).body.leases).toEqual([]);
}, 60_000);
