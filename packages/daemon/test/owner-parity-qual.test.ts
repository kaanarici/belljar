// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  formatGenerationEtag,
  type RegisteredWebhook,
  verifyWebhookSignature,
  type WebhookPayload,
} from "@belljar/contracts";
import { parseProcStat, readOwnerRecords, readProcessStart } from "../src/owner-process.ts";
import { OwnerRegistry, sameProcess } from "../src/owner-registry.ts";
import { type FdChannel, serveControl } from "../src/owner-wire.ts";

const src = join(import.meta.dir, "../src");
const main = join(src, "main.ts");
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "qual-"));
  const key = randomUUID();
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    CODEX_HOME: dir,
    CLAUDE_CONFIG_DIR: dir,
    BELLJAR_DAEMON_API_KEY: key,
    BELLJAR_RUNTIME_DIR: dir,
  };
  return {
    dir,
    key,
    env,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
async function waitFor(predicate: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}

// Only the test server enables loopback webhook receivers. The subprocess uses real local Chrome.
const serverScript = `
import {startDaemon} from "./factory.ts";
import {startAgent} from "./agent-front.ts";
const {HOME:dir,BELLJAR_DAEMON_API_KEY:key}=process.env;
const daemon={apiKeys:[{key,keyId:"default",principalId:"local-user",allowAnyLoopback:true,allowPublicInternet:true,capabilityCeiling:"full"}],
  localProviderOptions:{warmPoolSize:0,maxConcurrent:1},allowLoopbackWebhooks:true};
const exit=()=>process.exit(0);
const server=process.env.OWNERS==="1"
 ? await startAgent({dir:dir+"/o",hostname:"127.0.0.1",port:0,maxOwners:1,ownerCommand:[process.execPath,"main.ts","--warm-pool","0","--max-concurrent","1"],ownerEnv:process.env,daemon,drainGraceMs:0,onExit:exit})
 : startDaemon({...daemon,handleSignals:true,onSignalExit:exit,drainGraceMs:0});
await Bun.write(dir+"/daemon.json",JSON.stringify({url:server.origin,pid:process.pid}));
`;

async function run(mode: "single" | "owners" | "cli") {
  const root = scratch();
  const { key, env } = root;
  const dir = join(root.dir, "o");
  mkdirSync(dir);
  const locator = join(root.dir, "daemon.json");
  const argv =
    mode === "cli"
      ? [
          main,
          "--owner-dir",
          dir,
          "--port",
          "0",
          "--warm-pool",
          "0",
          "--max-concurrent",
          "1",
          "--locator-file",
          locator,
        ]
      : ["-e", serverScript];
  const child = Bun.spawn([process.execPath, ...argv], {
    cwd: src,
    env: { ...env, OWNERS: mode === "owners" ? "1" : "0" },
    stderr: "inherit",
    stdout: "ignore",
    detached: true,
  });
  const dispose = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await child.exited;
    for (const record of readOwnerRecords(dir)) {
      try {
        process.kill(record.pid, "SIGTERM");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
    }
    await waitFor(() => readOwnerRecords(dir).length === 0, 8000);
    root[Symbol.dispose]();
  };
  try {
    await waitFor(() => existsSync(locator) && readFileSync(locator).length > 0);
    const { url } = (await Bun.file(locator).json()) as { url: string };
    let generation = 0;
    const call = (
      path: string,
      method = "GET",
      body?: unknown,
      idem: string = randomUUID(),
      token: string = key,
    ) =>
      fetch(`${url}/v1/${path}`, {
        method,
        keepalive: false,
        signal: AbortSignal.timeout(8000),
        headers: {
          authorization: `Bearer ${token}`,
          [CATALOG_VERSION_HEADER]: CATALOG_VERSION,
          "idempotency-key": idem,
          ...(generation ? { "if-match": formatGenerationEtag(generation) } : {}),
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const create = async (id: string = randomUUID()) => {
      const res = await call("leases?waitMs=1000", "POST", { ttlMs: 60000, labels: { job: "qual" } }, id);
      expect([201, 202]).toContain(res.status);
      const { handle } = (await res.json()) as { handle: string };
      expect(handle).toBeTruthy();
      const statusOf = async () =>
        (await (await call(`leases/${handle}?waitMs=1000`)).json()) as {
          state: string;
          generation: number;
        };
      let status = await statusOf();
      for (let tries = 0; tries < 5 && status.state !== "leased"; tries++) status = await statusOf();
      expect(status).toMatchObject({
        leaseId: handle,
        state: "leased",
        ready: { lease: { leaseId: handle } },
      });
      generation = status.generation;
      return handle;
    };
    return { call, create, dir, child, env, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

for (const mode of ["single", "owners"] as const)
  test(`${mode} signs lease transitions once across create, directory and receipt replay`, async () => {
    await using d = await run(mode);
    const hits: { body: string; sig: string; payload: WebhookPayload }[] = [];
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.text();
        hits.push({ body, sig: req.headers.get("x-belljar-signature-256") ?? "", payload: JSON.parse(body) });
        return new Response(null, { status: 204 });
      },
    });
    try {
      const reg = await d.call("webhooks", "POST", {
        url: receiver.url.href,
        events: ["lease.created", "lease.ended", "lease.lost", "handoff.paused", "handoff.resumed"],
      });
      expect(reg.status).toBe(201);
      const { secret, webhook } = (await reg.json()) as RegisteredWebhook;
      expect(await (await d.call("webhooks")).json()).toEqual({ webhooks: [webhook] });
      const id = randomUUID();
      const lease = await d.create(id);
      expect(await d.create(id)).toBe(lease);
      const path = `leases/${lease}`;
      expect(await (await d.call("leases")).json()).toMatchObject({
        leases: [{ leaseId: lease, state: "active", labels: { job: "qual" } }],
      });
      await waitFor(() => hits.length >= 1);
      const { owner } = (await (await d.call(`${path}?include=owner`)).json()) as {
        owner: { token: string };
      };
      const attached = await d.call(
        `${path}/control`,
        "POST",
        { op: "attach", capability: "full" },
        randomUUID(),
        owner.token,
      );
      expect(attached.status).toBe(200);
      const { grant } = (await attached.json()) as { grant: { token: string } };
      for (const op of ["handoffPause", "handoffResume"]) {
        const args = op === "handoffPause" ? { reason: "manual" } : {};
        const res = await d.call(`${path}/ops`, "POST", { op, args }, randomUUID(), grant.token);
        expect(res.status).toBe(200);
        await waitFor(() => hits.length >= (op === "handoffPause" ? 2 : 3));
      }
      const deleted = await d.call(path, "DELETE");
      expect(deleted.status).toBe(200);
      const receipt = (await deleted.json()) as Record<string, unknown>;
      expect(receipt).toMatchObject({ leaseId: lease, ok: true, reaping: false });
      expect(await (await d.call(path, "DELETE")).json()).toEqual({ ...receipt, idempotentReplay: true });
      expect(await (await d.call(path)).json()).toMatchObject({ state: "reaped", retirement: receipt });
      expect(await (await d.call("leases")).json()).toEqual({ leases: [] });
      await waitFor(() => hits.length >= 4);
      expect(hits.map((h) => h.payload.event)).toEqual([
        "lease.created",
        "handoff.paused",
        "handoff.resumed",
        "lease.ended",
      ]);
      for (const { body, sig, payload } of hits) {
        expect(payload.leaseId).toBe(lease);
        expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
        expect(verifyWebhookSignature(`${body} `, sig, secret)).toBe(false);
      }
    } finally {
      await receiver.stop(true);
    }
  }, 20000);

test("retired capacity refuses new owners until exit and keeps the receipt", async () => {
  await using d = await run("cli");
  const path = `leases/${await d.create()}`;
  const deleted = await d.call(path, "DELETE");
  expect(deleted.status).toBe(200);
  const receipt = await deleted.json();
  const refused = await d.call("leases", "POST", { ttlMs: 30000 });
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ error: { code: "capacity_refused" } });
  expect(readOwnerRecords(d.dir)).toHaveLength(1);
  await waitFor(() => !readOwnerRecords(d.dir).length, 6500);
  expect(await (await d.call(path)).json()).toMatchObject({ state: "reaped", retirement: receipt });
  const next = await d.create();
  expect((await d.call(`leases/${next}`, "DELETE")).status).toBe(200);
}, 25000);

test("default retired linger expires despite continuous polling", async () => {
  await using d = await run("cli");
  const path = `leases/${await d.create()}`;
  expect((await d.call(path, "DELETE")).status).toBe(200);
  const until = Date.now() + 6500;
  while (readOwnerRecords(d.dir).length && Date.now() < until) {
    expect((await d.call(path)).status).toBe(200);
    await Bun.sleep(150);
  }
  expect(readOwnerRecords(d.dir)).toHaveLength(0);
}, 18000);

test("CLI stop allows the active owner to drain and exit without escalation", async () => {
  await using d = await run("cli");
  await d.create();
  const stop = Bun.spawn([process.execPath, join(src, "../../cli/src/cli.ts"), "daemon", "stop", "--json"], {
    env: d.env,
    stdout: "pipe",
    stderr: "inherit",
  });
  expect(await stop.exited).toBe(0);
  expect(await new Response(stop.stdout).json()).toMatchObject({ stopped: true, forced: false });
  expect(await d.child.exited).toBe(0);
  expect(readOwnerRecords(d.dir)).toHaveLength(0);
}, 22000);

test("fleet and owner mode fail before reading the router token or capacity key", async () => {
  using root = scratch();
  for (const [args, env] of [
    [["--owner-dir", root.dir, "--router-service-token-file", join(root.dir, "absent")], root.env],
    [["--owner-dir", root.dir, "--capacity-key-file", join(root.dir, "absent")], root.env],
    [["--owner-dir", root.dir], { ...root.env, BELLJAR_DAEMON_CAPACITY_KEY: "belljar_cap_test" }],
  ] as const) {
    const child = Bun.spawn([process.execPath, main, ...args], { env, stderr: "pipe" });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("fleet_owners_unsupported");
  }
});

function registry(dir: string) {
  return new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 1);
}

test("a different process with a recycled PID does not reserve a lost lease", async () => {
  using root = scratch();
  const record = {
    slot: "abc12345",
    leaseId: "old",
    createKey: "key",
    pid: process.pid,
    startedAtMs: 1,
    incarnation: randomUUID(),
  };
  writeFileSync(join(root.dir, `${record.slot}.json`), JSON.stringify(record));
  const owners = registry(root.dir);
  await owners.scan();
  expect(owners.occupied).toBe(0);
  expect(owners.gone(record.leaseId)).toBe("lost");
  expect(owners.keyEnded(record.createKey)).toBe(true);
});

test("a live owner whose identity cannot be read (no ps) stays reserved instead of being buried", async () => {
  using root = scratch();
  const record = {
    slot: "def12345",
    leaseId: "live",
    createKey: "k2",
    pid: process.pid,
    startedAtMs: Date.now(),
  };
  writeFileSync(join(root.dir, `${record.slot}.json`), JSON.stringify(record));
  const noPs = (pid: number) =>
    readProcessStart(pid, { platform: "darwin", ps: join(root.dir, "missing-ps") });
  expect(await noPs(process.pid)).toBe("unknown");
  const owners = new OwnerRegistry(root.dir, () => {}, { command: [], env: {} }, 1, noPs);
  await owners.scan();
  expect([owners.occupied, owners.gone(record.leaseId), owners.keyEnded(record.createKey)]).toEqual([
    1,
    undefined,
    false,
  ]);
  expect(existsSync(join(root.dir, `${record.slot}.json`))).toBe(true);
});

test("Linux identity comes from /proc/<pid>/stat starttime plus btime, with no ps", async () => {
  using root = scratch();
  const proc = join(root.dir, "proc");
  const btime = 1_700_000_000;
  const stat = (state: string, ticks: number) =>
    `${process.pid} (bun (worker) x) ${state} 1 2 2 0 -1 4194560 10 0 0 0 5 1 0 0 20 0 8 0 ${ticks} 1 2 3\n`;
  mkdirSync(join(proc, String(process.pid)), { recursive: true });
  writeFileSync(join(proc, "stat"), `cpu  1 2 3\nbtime ${btime}\nprocesses 9\n`);
  const probe = (pid: number) => readProcessStart(pid, { platform: "linux", procRoot: proc });
  const ownerAt = (startedAtMs: number) =>
    ({ slot: "a1", pid: process.pid, incarnation: "i", origin: "http://127.0.0.1:1", startedAtMs }) as const;
  const writeStat = (state: string, ticks: number) =>
    writeFileSync(join(proc, String(process.pid), "stat"), stat(state, ticks));

  writeStat("S", 12_345);
  expect(parseProcStat(stat("S", 12_345), btime * 1000)).toEqual({
    zombie: false,
    startedMs: btime * 1000 + 123_450,
  });
  const born = btime * 1000 + 123_450;
  expect(await sameProcess(root.dir, ownerAt(born + 200), probe)).toBe(true);
  // A recycled pid started 60 s after the record was written.
  writeStat("S", 12_345 + 6_000);
  expect(await sameProcess(root.dir, ownerAt(born + 200), probe)).toBe(false);
  writeStat("Z", 12_345);
  expect(await sameProcess(root.dir, ownerAt(born + 200), probe)).toBe(false);
  // A missing /proc entry for a pid that still answers kill(pid, 0) is uncertainty, not death.
  rmSync(join(proc, String(process.pid), "stat"));
  expect(await probe(process.pid)).toBe("unknown");
  expect(await sameProcess(root.dir, ownerAt(born + 200), probe)).toBe(true);
  const exited = (pid: number) =>
    readProcessStart(pid, { platform: "linux", procRoot: proc, exists: () => false });
  expect(await exited(process.pid)).toBe("gone");
  // An unreadable boot time keeps the live pid rather than burying it.
  writeStat("S", 12_345);
  writeFileSync(join(proc, "stat"), "cpu 1 2 3\n");
  expect(await probe(process.pid)).toBe("unknown");
  expect(await sameProcess(root.dir, ownerAt(born + 200), probe)).toBe(true);
  expect(parseProcStat("garbage", 0)).toBe("unknown");
});

test("cold boot bounds both tombstone indexes without allowing an evicted create to run twice", async () => {
  using root = scratch();
  for (let i = 0; i < 4100; i++) {
    const slot = i.toString(16).padStart(8, "0");
    writeFileSync(
      join(root.dir, `${slot}.tomb`),
      JSON.stringify({ slot, leaseId: `l${i}`, createKey: `k${i}`, reason: "ended", atMs: Date.now() }),
    );
  }
  const owners = registry(root.dir);
  await owners.scan();
  expect(owners).toHaveProperty("goneLeases.size", 4096);
  expect(owners).toHaveProperty("endedKeys.size", 4096);
  for (let i = 0; i < 4100; i++) {
    expect(owners.keyEnded(`k${i}`)).toBe(true);
    expect(owners.gone(`l${i}`)).toBe("ended");
  }
}, 12000);

test("a lookup miss cannot re-import a modified tombstone from disk", async () => {
  using root = scratch();
  const path = join(root.dir, "12345678.tomb");
  const t = { slot: "12345678", leaseId: "old", reason: "ended", atMs: Date.now() };
  writeFileSync(path, JSON.stringify(t));
  const owners = registry(root.dir);
  await owners.scan();
  expect(owners.gone("old")).toBe("ended");
  writeFileSync(path, JSON.stringify({ ...t, reason: "lost" }));
  await Bun.sleep(300);
  await owners.find("different");
  expect(owners.gone("old")).toBe("ended");
});

test("stop starts connected owners before waiting for silent peers", async () => {
  using root = scratch();
  const owners = registry(root.dir);
  const raw: FdChannel[] = [];
  const record = {
    slot: "11111111",
    leaseId: "active",
    pid: process.pid,
    startedAtMs: Date.now() - process.uptime() * 1000,
  };
  const missing = { ...record, slot: "22222222", leaseId: "silent" };
  for (const row of [record, missing]) writeFileSync(join(root.dir, `${row.slot}.json`), JSON.stringify(row));
  let ended = 0;
  const live = await serveControl(join(root.dir, record.slot), {
    onRaw: (ch) => void raw.push(ch),
    onBell(b, m) {
      if (m.t === "hello") b.send({ t: "hello", ...record });
      if (m.t === "end") {
        ended++;
        b.send({ t: "bye" });
        b.close();
      }
    },
  });
  try {
    expect(await owners.scan()).toBe(1);
    expect(owners.leaseUnavailable(missing.leaseId)).toBe(true);
    const silent = await serveControl(join(root.dir, missing.slot), {
      onRaw: (ch) => void raw.push(ch),
      onBell() {},
    });
    try {
      const stop = owners.endAll(100);
      await Bun.sleep(300);
      const early = ended;
      await stop;
      expect(early).toBe(1);
      expect(ended).toBe(1);
    } finally {
      silent.stop();
    }
  } finally {
    owners.detachAll();
    live.stop();
    for (const ch of raw) ch.close();
  }
}, 7000);
