// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenerationEtag } from "@belljar/contracts";
import { loadFdPass } from "../src/fdpass.ts";
import { readOwnerRecords } from "../src/owner-process.ts";
import { connectControl, type FdChannel, serveControl } from "../src/owner-wire.ts";

const src = join(import.meta.dir, "../src");

const agentScript = `
import {startAgent} from "./agent-front.ts";
const {DIR: dir, KEY: key, SCRIPT: script} = process.env;
const customBackend = {
  capacity: () => ({ isolation: "process_single_use", renderModes: ["headless-new"], engineDigest: "fixture" }),
  status: () => undefined,
  stopRefill() {},
  async close() {},
  provider: {
    async acquire() { throw new Error("agent_refuses_creates"); },
    async ready() { throw new Error("agent_refuses_creates"); },
    async openControl() { throw new Error("agent_refuses_creates"); },
    async end() { throw new Error("agent_refuses_creates"); },
  },
};
const agent = await startAgent({
  dir,
  hostname: "127.0.0.1",
  port: 0,
  maxOwners: 2,
  drainGraceMs: 0,
  onExit: () => process.exit(0),
  ownerCommand: [process.execPath, "-e", script, "--"],
  ownerEnv: process.env,
  daemon: {
    apiKeys: [{ key, keyId: "k1", principalId: "one", allowAnyLoopback: true }],
    customBackend,
  },
});
await Bun.write(dir + "/origin", agent.origin);
`;

const ownerScript = `
import {runOwner} from "./owner-process.ts";
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const customBackend = {
  capacity: () => ({ isolation: "process_single_use", renderModes: ["headless-new"], engineDigest: "fixture" }),
  status: () => undefined,
  stopRefill() {},
  async close() {},
  provider: {
    async acquire(spec, requestId, deadlineMs) {
      return {
        ok: true,
        leaseId: crypto.randomUUID(),
        requestId,
        principalId: spec.principalId,
        acquiredAtMs: Date.now(),
        deadlineMs,
        generation: 1,
        state: "pending",
      };
    },
    async ready(pending) {
      return {
        lease: { ...pending, readyAtMs: Date.now() },
        receipt: {},
        controlToken: { token: crypto.randomUUID() },
      };
    },
    async openControl() {
      return { bytesByResourceType: () => ({}), async close() {} };
    },
    async end(leaseId, generation, reason) {
      return {
        leaseId,
        generation,
        reason,
        outcome: "ok",
        revokedAtMs: Date.now(),
        reapedAtMs: Date.now(),
        idempotentReplay: false,
      };
    },
  },
};
process.exit(
  await runOwner({
    dir: arg("--owner-dir"),
    slot: arg("--owner-slot"),
    origin: arg("--public-origin"),
    maxLingerMs: 250,
    daemon: { apiKeys: [{ key: process.env.KEY, keyId: "k1", principalId: "one" }], customBackend },
  }),
);
`;

async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  expect(check()).toBe(true);
}

async function spawnAgent(dir: string, key: string) {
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
      SCRIPT: ownerScript,
    },
  });
  try {
    await until(() => existsSync(join(dir, "origin")), 4000);
    const origin = await Bun.file(join(dir, "origin")).text();
    return {
      origin,
      async close() {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
        await child.exited;
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
}

test("EPIPE on a retiring owner raw channel falls back to local receipt replay without ECONNRESET", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-epipe-ret-"));
  const key = randomUUID();
  const leaseId = randomUUID();
  const slot = "a1b2c3d4";
  const now = Date.now();
  const retirement = {
    leaseId,
    generation: 1,
    reason: "client_ended",
    outcome: "ok",
    revokedAtMs: now - 5,
    reapedAtMs: now,
    idempotentReplay: false,
    ok: true,
    reaping: false,
  } as const;
  const record = {
    slot,
    pid: process.pid,
    incarnation: randomUUID(),
    origin: "http://127.0.0.1:1",
    leaseId,
    principalId: "one",
    retired: true,
    retirement,
    startedAtMs: now - process.uptime() * 1000,
  };
  const agent = await spawnAgent(dir, key);
  const raw: FdChannel[] = [];
  let helloCount = 0;
  const control = await serveControl(join(dir, slot), {
    onRaw: (ch) => void raw.push(ch),
    onBell(bell, msg) {
      if (msg.t === "hello") {
        helloCount += 1;
        bell.send({ t: "hello", ...record });
      }
    },
  });
  try {
    writeFileSync(join(dir, `${slot}.json`), JSON.stringify(record));
    // Wait past startAgent's 250ms scan cooldown so trigger-scan adopts this retired owner.
    await Bun.sleep(300);
    await fetch(`${agent.origin}/v1/leases/trigger-scan`, {
      headers: { authorization: `Bearer ${key}` },
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    await until(() => raw.length === 1 && helloCount === 1);
    // Simulate the owner closing its raw SCM_RIGHTS socket before sending `{ t: "bye" }`.
    raw[0]?.close();
    await Bun.sleep(15);

    const headers = {
      authorization: `Bearer ${key}`,
      "if-match": formatGenerationEtag(1),
      "idempotency-key": randomUUID(),
    };
    const res = await fetch(`${agent.origin}/v1/leases/${leaseId}`, {
      headers,
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ leaseId, state: "reaped", retirement });

    const del = await fetch(`${agent.origin}/v1/leases/${leaseId}`, {
      method: "DELETE",
      headers,
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ...retirement, idempotentReplay: true });

    const ops = await fetch(`${agent.origin}/v1/leases/${leaseId}/ops`, {
      method: "POST",
      headers,
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    expect(ops.status).toBe(410);
  } finally {
    await agent.close();
    for (const ch of raw) ch.close();
    control.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("EPIPE on an active owner raw channel returns 503 owner_unreachable without ECONNRESET or duplicate spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-epipe-act-"));
  const key = randomUUID();
  const leaseId = randomUUID();
  const idem = randomUUID();
  const slot = "b2c3d4e5";
  const record = {
    slot,
    pid: process.pid,
    incarnation: randomUUID(),
    origin: "http://127.0.0.1:1",
    leaseId,
    principalId: "one",
    createKey: `one\u0000k1\u0000${idem}`,
    startedAtMs: Date.now() - process.uptime() * 1000,
  };
  const agent = await spawnAgent(dir, key);
  const raw: FdChannel[] = [];
  let helloCount = 0;
  const control = await serveControl(join(dir, slot), {
    onRaw: (ch) => void raw.push(ch),
    onBell(bell, msg) {
      if (msg.t === "hello") {
        helloCount += 1;
        bell.send({ t: "hello", ...record });
      }
    },
  });
  try {
    writeFileSync(join(dir, `${slot}.json`), JSON.stringify(record));
    await Bun.sleep(300);
    await fetch(`${agent.origin}/v1/leases/trigger-scan`, {
      headers: { authorization: `Bearer ${key}` },
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    await until(() => raw.length === 1 && helloCount === 1);
    raw[0]?.close();
    await Bun.sleep(15);

    const res = await fetch(`${agent.origin}/v1/leases/${leaseId}`, {
      headers: { authorization: `Bearer ${key}` },
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      error: { code: "service_unavailable", reason: "owner_unreachable" },
    });

    // After recovery reconnects to the live owner, close its second raw socket and test keyed POST create replay.
    await until(() => raw.length >= 2 && helloCount >= 2, 2000);
    raw[1]?.close();
    await Bun.sleep(15);

    const createRes = await fetch(`${agent.origin}/v1/leases`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "idempotency-key": idem,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlMs: 30000 }),
      keepalive: false,
      signal: AbortSignal.timeout(4000),
    });
    expect(createRes.status).toBe(503);
    expect(await createRes.json()).toMatchObject({
      error: { code: "service_unavailable", reason: "owner_unreachable" },
    });
    // Must never have spawned a second owner for the same create key.
    expect(readOwnerRecords(dir).map((r) => r.slot)).toEqual([slot]);
  } finally {
    await agent.close();
    for (const ch of raw) ch.close();
    control.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("continuous rapid polling across real owner linger exit returns 200 with zero ECONNRESET", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-linger-race-"));
  const key = randomUUID();
  const agent = await spawnAgent(dir, key);
  try {
    for (let round = 0; round < 3; round++) {
      const created = await fetch(`${agent.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "idempotency-key": randomUUID(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlMs: 30000 }),
        keepalive: false,
        signal: AbortSignal.timeout(4000),
      });
      expect(created.status).toBe(201);
      const { handle } = (await created.json()) as { handle: string };
      const path = `${agent.origin}/v1/leases/${handle}`;
      const del = await fetch(path, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${key}`,
          "if-match": formatGenerationEtag(1),
          "idempotency-key": randomUUID(),
        },
        keepalive: false,
        signal: AbortSignal.timeout(4000),
      });
      expect(del.status).toBe(200);
      const receipt = await del.json();

      // Hammer GET continuously across the 250ms linger exit boundary with zero sleep.
      const untilMs = Date.now() + 2000;
      let polls = 0;
      while (readOwnerRecords(dir).length > 0 && Date.now() < untilMs) {
        const res = await fetch(path, {
          headers: { authorization: `Bearer ${key}` },
          keepalive: false,
          signal: AbortSignal.timeout(4000),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ state: "reaped", retirement: receipt });
        polls += 1;
      }
      expect(readOwnerRecords(dir)).toHaveLength(0);
      expect(polls).toBeGreaterThan(5);
    }
  } finally {
    await agent.close();
    for (const rec of readOwnerRecords(dir)) {
      try {
        process.kill(rec.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error(error);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("ControlClient.handoff returns false on unsent EPIPE, closes fds, and closeWhenIdle waits for in-flight ack", async () => {
  const fp = await loadFdPass();
  const dir = mkdtempSync(join(tmpdir(), "bj-ctrl-idle-"));
  const base = join(dir, "c");
  const raw: FdChannel[] = [];
  let bellClosed = 0;
  const server = await serveControl(base, {
    onRaw: (ch) => void raw.push(ch),
    onBell(bell, msg) {
      if (msg.t === "ack") bell.send({ t: "received", id: msg.id });
    },
    onBellClose: () => {
      bellClosed += 1;
    },
  });
  const [peerA, fdA] = fp.socketpair();
  const [peerB, fdB] = fp.socketpair();
  const [peerC, fdC] = fp.socketpair();
  const [permitPeer, permitFd] = fp.socketpair();
  try {
    // 1. EPIPE on first send returns false and closes both clientFd and permitFd without leaking.
    const c1 = await connectControl(
      base,
      () => {},
      () => {},
    );
    await until(() => raw.length === 1);
    raw[0]?.close();
    await Bun.sleep(10);
    expect(c1.handoff("", fdA, permitFd)).toBe(false);
    expect(fp.peek(peerA, 1)?.length).toBe(0);
    expect(fp.peek(permitPeer, 1)?.length).toBe(0);
    expect(c1.handoff("", fdB)).toBe(false);
    expect(fp.peek(peerB, 1)?.length).toBe(0);
    await until(() => bellClosed === 1);

    // 2. closeWhenIdle keeps the bell open until the in-flight transfer is acknowledged, then closes it.
    const beforeClosed = bellClosed;
    const c2 = await connectControl(
      base,
      () => {},
      () => {},
    );
    await until(() => raw.length === 2);
    expect(c2.handoff("", fdC)).toBe(true);
    expect(c2.pending).toBe(1);
    c2.closeWhenIdle();
    expect(c2.canHandoff(0)).toBe(false);
    await Bun.sleep(25);
    expect(bellClosed).toBe(beforeClosed);
    const frames = raw[1]?.read(100) ?? [];
    expect(frames).toHaveLength(1);
    for (const f of frames[0]?.fds ?? []) fp.close(f);
    c2.bell.send({ t: "ack", id: frames[0]?.msg.id });
    await until(() => bellClosed > beforeClosed && c2.pending === 0);
  } finally {
    for (const fd of [peerA, peerB, peerC, permitPeer]) fp.close(fd);
    for (const ch of raw) ch.close();
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 8000);
