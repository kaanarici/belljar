// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessAuditLog, formatGenerationEtag, verifyWebhookSignature } from "@belljar/contracts";
import { startDaemon } from "../src/factory.ts";
import { loadFdPass } from "../src/fdpass.ts";
import { readOwnerRecords } from "../src/owner-process.ts";
import { OwnerRegistry } from "../src/owner-registry.ts";
import {
  connectUpstream,
  type FdChannel,
  Relay,
  type RelayData,
  relayHandlers,
  serveControl,
} from "../src/owner-wire.ts";

const src = join(import.meta.dir, "../src");
const agentScript = `
import {startAgent} from "./agent-front.ts";
const {DIR: dir, KEY: key, OTHER: other, SCRIPT: script} = process.env;
const agent = await startAgent({
  dir, hostname:"127.0.0.1", port:0, maxOwners:process.env.HOLD_EXPORTS?3:2, drainGraceMs:0, onExit:()=>process.exit(0),
  ownerCommand:[process.execPath,"-e",script,"--"], ownerEnv:process.env,
  daemon:{allowLoopbackWebhooks:true,apiKeys:[{key, principalId:"one",allowAnyLoopback:true},{key:other,principalId:"two"}],
    capacityReaderKeys:[key], adminTokens:[key],localProviderOptions:{warmPoolSize:0}},
});
await Bun.write(dir+"/origin",agent.origin);
`;

// Exercise the real subprocess, lease manager, private HTTP socket and relay. Only the provider
// and a byte echo route are fixtures, so no browser is needed for transport or retirement.
const ownerScript = `
import {runOwner} from "./owner-process.ts";
import {RuntimeSession} from "@belljar/runtime";
// A delayed encoder exercises Bun's real HTTP idle timer without invoking ffmpeg.
RuntimeSession.prototype.exportRecordingVideo=async function(path) {
  if (process.env.HOLD_EXPORTS) {
    await Bun.write(process.env.DIR+"/encoding-"+process.pid,"");
    while (!(await Bun.file(process.env.DIR+"/release").exists())) {
      if ((await import("node:fs")).readdirSync(process.env.DIR).filter(n=>n.startsWith("encoding-")).length===3) break;
      await Bun.sleep(5);
    }
  } else await Bun.sleep(12000);
  const bytes=await Bun.write(path,"delayed export");
  return {path,bytes};
};
import {DaemonGraduatedReadStore} from "./graduated-reads.ts";
const arg = name => process.argv[process.argv.indexOf(name)+1];
const reads = new DaemonGraduatedReadStore();
const handle = reads.handle.bind(reads);
reads.handle = async (req,...args) => req.url.endsWith("/echo")
  ? new Response(await req.arrayBuffer()) : handle(req,...args);
const customBackend = {
  capacity:()=>({isolation:"process_single_use",renderModes:["headless-new"],engineDigest:"fixture"}),
  status:()=>undefined, stopRefill(){}, async close(){},
  provider:{
    async acquire(spec,requestId,deadlineMs) {
      return {ok:true,leaseId:crypto.randomUUID(),requestId,principalId:spec.principalId,
        acquiredAtMs:Date.now(),deadlineMs,generation:1,state:"pending"};
    },
    async ready(pending){return {lease:{...pending,readyAtMs:Date.now()},receipt:{},controlToken:{token:crypto.randomUUID()}}},
    async openControl(){return {bytesByResourceType:()=>({}),async close(){}}},
    async end(leaseId,generation,reason){return {leaseId,generation,reason,outcome:"ok",
      revokedAtMs:Date.now(),reapedAtMs:Date.now(),idempotentReplay:false}}
  }
};
process.exit(await runOwner({dir:arg("--owner-dir"), slot:arg("--owner-slot"),
  origin:arg("--public-origin"),maxLingerMs:1000,
  daemon:{apiKeys:[{key:process.env.KEY,principalId:"one"}],customBackend,graduatedReads:reads}}));
`;

async function until(check: () => boolean, ms = 1500) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  expect(check()).toBe(true);
}

async function fixture(holdExports = false) {
  const dir = mkdtempSync(join(tmpdir(), "bj-hard-"));
  const [key, other] = [randomUUID(), randomUUID()];
  const start = async () => {
    const child = Bun.spawn([process.execPath, "-e", agentScript], {
      cwd: src,
      stderr: "inherit",
      stdout: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        DIR: dir,
        KEY: key,
        OTHER: other,
        SCRIPT: ownerScript,
        HOLD_EXPORTS: holdExports ? "1" : undefined,
      },
    });
    try {
      await until(() => existsSync(join(dir, "origin")), 4000);
      return { child, origin: await Bun.file(join(dir, "origin")).text() };
    } catch (error) {
      child.kill();
      await child.exited;
      throw error;
    }
  };
  let agent = await start();
  const request = (path: string, method = "GET", body?: BodyInit, token: string = key, generation = 1) =>
    fetch(agent.origin + path, {
      method,
      body,
      keepalive: false,
      signal: AbortSignal.timeout(4000),
      headers: {
        authorization: `Bearer ${token}`,
        "if-match": formatGenerationEtag(generation),
        "idempotency-key": randomUUID(),
        "content-type": "application/json",
      },
    });
  const create = () => request("/v1/leases", "POST", JSON.stringify({ ttlMs: 30000 }));
  return {
    dir,
    get origin() {
      return agent.origin;
    },
    request,
    create,
    other,
    async restart() {
      agent.child.kill("SIGTERM");
      await agent.child.exited;
      rmSync(join(dir, "origin"));
      agent = await start();
    },
    async [Symbol.asyncDispose]() {
      agent.child.kill("SIGTERM");
      await agent.child.exited;
      for (const rec of readOwnerRecords(dir)) {
        try {
          process.kill(rec.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function lease(f: Awaited<ReturnType<typeof fixture>>) {
  const created = await f.create();
  const reply = (await created.json()) as { handle: string };
  expect(created.status, JSON.stringify(reply)).toBe(201);
  return `/v1/leases/${reply.handle}`;
}

test("64 KiB POST crosses the agent and owner fd handoff byte-exactly", async () => {
  await using f = await fixture();
  const path = await lease(f);
  const sample = randomBytes(64 * 1024);
  const first = await f.request(`${path}/echo`, "POST", sample);
  expect(first.status).toBe(200);
  expect(Buffer.from(await first.arrayBuffer()).equals(sample)).toBe(true);
  // One burst crosses the eight-in-flight window and the private listener backlog.
  await Promise.all(
    Array.from({ length: 300 }, async () => {
      const body = randomBytes(64 * 1024);
      const echo = await f.request(`${path}/echo`, "POST", body);
      expect(echo.status).toBe(200);
      expect(Buffer.from(await echo.arrayBuffer()).equals(body)).toBe(true);
    }),
  );
}, 10000);

test("12 MiB POST survives a slow owner relay upstream byte-exactly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-relay-"));
  const unix = join(dir, "u");
  const up = Bun.serve({
    unix,
    async fetch(req) {
      return new Response(await req.arrayBuffer());
    },
  });
  const relay = new Relay();
  let beforeConnect = 0;
  let connected = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const front = Bun.listen<RelayData>({
    hostname: "127.0.0.1",
    port: 0,
    data: { relay, side: 0 },
    socket: {
      ...relayHandlers,
      data(_s, chunk) {
        if (!connected) beforeConnect += chunk.byteLength;
        relay.push(0, chunk);
      },
      open(s) {
        relay.attach(0, s);
        timer = setTimeout(() => {
          connected = true;
          connectUpstream(relay, unix);
        }, 250);
      },
    },
  });
  try {
    const body = randomBytes(12 * 1024 * 1024);
    const res = await fetch(`http://127.0.0.1:${front.port}/echo`, {
      method: "POST",
      body,
      keepalive: false,
      signal: AbortSignal.timeout(6000),
    });
    expect(beforeConnect).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    expect(beforeConnect).toBeLessThan(9 * 1024 * 1024);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
  } finally {
    clearTimeout(timer);
    relay.shut();
    front.stop(true);
    up.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 8000);

test("failed transfer disconnects the bell and the registry reconnects to the live owner", async () => {
  const fp = await loadFdPass();
  const dir = mkdtempSync(join(tmpdir(), "bj-fail-"));
  const record = { slot: "abc12345", pid: process.pid, leaseId: "lease", createKey: "key" };
  const base = join(dir, record.slot);
  writeFileSync(`${base}.json`, JSON.stringify(record));
  const raw: FdChannel[] = [];
  let closed = 0;
  const control = await serveControl(base, {
    onRaw: (ch) => void raw.push(ch),
    onBell(b, msg) {
      if (msg.t === "hello") b.send({ t: "hello", ...record });
    },
    onBellClose: () => closed++,
  });
  const registry = new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 2);
  const [peer, fd] = fp.socketpair();
  try {
    await registry.scan();
    const first = registry.keyOwner("key");
    if (!first) throw Error("missing owner");
    await until(() => raw.length === 1);
    raw[0]?.close();
    expect(first.client.canHandoff(0)).toBe(true);
    first.client.handoff("", fd);
    await until(() => closed > 0);
    const next = await registry.find("lease");
    expect(next).toBeDefined();
    expect(next).not.toBe(first);
    expect(next?.client.canHandoff(32)).toBe(true);
    expect(registry.keyOwner("key")).toBe(next);
    const [reader, client] = fp.socketpair();
    try {
      next?.client.handoff("", client);
      await until(() => raw.length === 2);
      const [frame] = raw[1]?.read(100) ?? [];
      const received = frame?.fds[0];
      if (received === undefined) throw Error("no fd on replacement channel");
      try {
        fp.send(received, Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
        expect(Buffer.from(fp.recv(reader, 128, 100)?.payload ?? []).toString()).toStartWith("HTTP/1.1 200");
      } finally {
        fp.close(received);
      }
    } finally {
      fp.close(reader);
    }
    expect(existsSync(`${base}.json`)).toBe(true);
  } finally {
    registry.detachAll();
    fp.close(peer);
    for (const ch of raw) ch.close();
    control.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retired owner exits within its hard cap even when polled every 200 ms", async () => {
  await using f = await fixture();
  const path = await lease(f);
  const [owner] = readOwnerRecords(f.dir);
  if (!owner) throw Error("missing owner");
  const deleted = await f.request(path, "DELETE");
  expect(deleted.status).toBe(200);
  const receipt = await deleted.json();
  const start = Date.now();
  let polls = 0;
  while (existsSync(join(f.dir, `${owner.slot}.json`)) && Date.now() - start < 1600) {
    const status = await f.request(path);
    expect(await status.json()).toMatchObject({ state: "reaped" });
    polls++;
    await Bun.sleep(200);
  }
  expect(polls).toBeGreaterThanOrEqual(4);
  await until(() => {
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }, 150);
  expect(Date.now() - start).toBeLessThan(1600);
  await verifyReplay(f, path, receipt);
  await f.restart();
  await verifyReplay(f, path, receipt);
}, 10000);

async function verifyReplay(f: Awaited<ReturnType<typeof fixture>>, path: string, receipt: unknown) {
  expect(await (await f.request(path)).json()).toMatchObject({ state: "reaped", retirement: receipt });
  const replay = await f.request(path, "DELETE");
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ ...Object(receipt), idempotentReplay: true });
  expect((await f.request(path, "GET", undefined, f.other)).status).toBe(404);
  expect((await f.request(path, "DELETE", undefined, f.other)).status).toBe(404);
  expect((await f.request(`${path}/ops`, "POST")).status).toBe(410);
  expect((await f.request(path, "DELETE", undefined, undefined, 2)).status).toBe(409);
}

test("owner capacity and metrics follow active leases", async () => {
  await using f = await fixture();
  const path = await lease(f);
  for (const count of [1, 0]) {
    expect(await (await f.request("/v1/capacity")).json()).toMatchObject({
      activeSlots: count,
      maxActiveSlots: 2,
    });
    expect(await (await f.request("/metrics")).text()).toContain(
      `belljar_daemon_leases{state="active"} ${count}`,
    );
    if (count) expect((await f.request(path, "DELETE")).status).toBe(200);
  }
});

test("agent draining refuses owner creates before spawning", async () => {
  await using f = await fixture();
  expect((await f.request("/v1/admin/drain?graceMs=0", "POST")).status).toBe(202);
  expect((await f.create()).status).toBe(503);
  expect(readOwnerRecords(f.dir)).toHaveLength(0);
});

test("oversized request heads are rejected by the front", async () => {
  await using f = await fixture();
  expect((await f.request(`/v1/health?${"x".repeat(17000)}`)).status).toBe(413);
});

test("concurrent misses share one scan and do not remove a live starting owner's files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-scan-"));
  const base = join(dir, "abc12345");
  writeFileSync(`${base}.json`, JSON.stringify({ slot: "abc12345", pid: process.pid, leaseId: "starting" }));
  let misses = 0;
  const registry = new OwnerRegistry(dir, () => misses++, { command: [], env: {} }, 2);
  try {
    await Promise.all(Array.from({ length: 100 }, (_, i) => registry.find(`unknown-${i}`)));
    await registry.find("another");
    expect(misses).toBe(1);
    expect(existsSync(`${base}.json`)).toBe(true);
    expect(registry.gone("starting")).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live-view denials retain authenticated audit identity with the original wire statuses", async () => {
  const records: unknown[] = [];
  const auditLog = new AccessAuditLog({ nodeId: "fixture", sink: (r) => void records.push(r) });
  const daemon = startDaemon({ apiKeys: [], auditLog, localProviderOptions: { warmPoolSize: 0 } });
  try {
    const grant = daemon.auth.issueGrant({
      leaseId: "lease",
      generation: 1,
      principalId: "one",
      scope: "cdp_observer",
      capability: "read",
      expiresAtMs: Date.now() + 60000,
      creatorKeyId: "key",
      creatorKeyVersion: 1,
    });
    for (const [path, status] of [
      ["live/frame", 401],
      ["control", 403],
      ["downloads", 403],
    ] as const) {
      const res = await fetch(`${daemon.origin}/v1/leases/lease/${path}`, {
        method: path === "control" ? "POST" : "GET",
        headers: { authorization: `Bearer ${grant.token}` },
        keepalive: false,
      });
      expect(res.status).toBe(status);
      expect(records.at(-1)).toMatchObject({ principalId: "one", status });
    }
  } finally {
    await daemon.close();
  }
});

test("recording export can remain idle past Bun's HTTP timeout", async () => {
  await using f = await fixture();
  const reply = (await (await f.create()).json()) as { handle: string; status: { owner: { token: string } } };
  const response = await fetch(`${f.origin}/v1/leases/${reply.handle}/live/recording/export`, {
    headers: { authorization: `Bearer ${reply.status.owner.token}` },
    keepalive: false,
    signal: AbortSignal.timeout(15000),
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("delayed export");
}, 18000);

test("a stale owner snapshot cannot replace a confirmed receipt with a loss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-final-"));
  const base = join(dir, "abc12345");
  const record = { slot: "abc12345", leaseId: "lease", principalId: "one", pid: 2_000_000_000 };
  const retirement = {
    leaseId: "lease",
    generation: 1,
    reason: "client_ended",
    outcome: "ok",
    revokedAtMs: Date.now(),
    reapedAtMs: Date.now(),
    idempotentReplay: false,
    ok: true,
    reaping: false,
  } as const;
  writeFileSync(`${base}.json`, JSON.stringify(record));
  writeFileSync(`${base}.tomb`, JSON.stringify({ ...record, retirement, reason: "ended", atMs: Date.now() }));
  const registry = new OwnerRegistry(dir, () => {}, { command: [], env: {} }, 2);
  try {
    await registry.scan();
    expect(registry.terminal("lease", "one")).toEqual(retirement);
    expect(await Bun.file(`${base}.tomb`).json()).toMatchObject({ reason: "ended", retirement });
    expect(existsSync(`${base}.json`)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two acknowledged exports block a third owner until the response completes", async () => {
  await using f = await fixture(true);
  const requests: (() => Promise<Response>)[] = [];
  for (let i = 0; i < 3; i++) {
    const r = (await (await f.create()).json()) as { handle: string; status: { owner: { token: string } } };
    requests.push(() =>
      f.request(`/v1/leases/${r.handle}/live/recording/export`, "GET", undefined, r.status.owner.token),
    );
  }
  const running = requests.slice(0, 2).map((run) => run());
  try {
    await until(
      () => readOwnerRecords(f.dir).filter((r) => existsSync(join(f.dir, `encoding-${r.pid}`))).length === 2,
    );
    const third = await requests[2]?.();
    expect(third?.status).toBe(429);
    expect(await third?.json()).toMatchObject({
      error: { code: "capacity_refused", reason: "recording_export_busy" },
    });
  } finally {
    writeFileSync(join(f.dir, "release"), "");
    await Promise.allSettled(running);
  }
  for (const res of await Promise.all(running)) expect(await res.text()).toBe("delayed export");
  expect((await requests[2]?.())?.status).toBe(200);
}, 10000);

test("the agent signs a loss when the owner dies without a retirement", async () => {
  await using f = await fixture();
  const hits: string[] = [];
  const secret = randomUUID();
  using receiver = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.text();
      if (verifyWebhookSignature(body, req.headers.get("x-belljar-signature-256") ?? "", secret))
        hits.push(JSON.parse(body).leaseId);
      return new Response(null, { status: 204 });
    },
  });
  const body = JSON.stringify({ url: receiver.url.href, secret, events: ["lease.lost"] });
  expect((await f.request("/v1/webhooks", "POST", body)).status).toBe(201);
  const path = await lease(f);
  const [owner] = readOwnerRecords(f.dir);
  if (!owner?.leaseId) throw Error("missing owner lease");
  process.kill(owner.pid, "SIGKILL");
  await until(() => hits.length === 1);
  expect((await f.request(path)).status).toBe(410);
  expect(hits).toEqual([owner.leaseId]);
});
