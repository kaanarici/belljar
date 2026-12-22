// SPDX-License-Identifier: Apache-2.0
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  AUDIT_GENESIS_HASH,
  AUDIT_POSTGRES_ADVISORY_LOCK_KEY,
  AuditCli,
  type AuditEvent,
  type AuditEventInput,
  AuditHttp,
  AuditService,
  type AuditSqlCheckedOutClient,
  type AuditSqlClient,
  type AuditStore,
  auditExportArchiveKey,
  auditExportManifestKey,
  computeAuditEventHash,
  createBridgedAccessAuditLog,
  decodeAuditCursor,
  encodeAuditCursor,
  exportAuditLogsToArtifactStore,
  MemoryAuditStore,
  PostgresAuditStore,
  REDACTED,
  SiemWebhookDispatcher,
  SqliteAuditStore,
  sanitizeAuditEventInput,
  verifyAuditChain,
  verifyAuditExportArchive,
} from "../src/audit.ts";
import {
  ArtifactHttp,
  type ArtifactStore,
  LocalArtifactStore,
  MemoryArtifactStore,
  S3ArtifactStore,
  verifyWebhookSignature,
  WebhookRegistry,
} from "../src/index.ts";

const tmpRoots: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "belljar-audit-"));
  tmpRoots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

const ev = (over: Partial<AuditEventInput> = {}): AuditEventInput => ({
  event: "lease.created",
  nodeId: "node-a",
  principalId: "alice",
  outcome: "ok",
  ...over,
});

async function fill(
  store: AuditStore,
  n: number,
  over: (i: number) => Partial<AuditEventInput> = () => ({}),
) {
  const out: AuditEvent[] = [];
  for (let i = 0; i < n; i++) out.push(await store.append(ev({ tsMs: 1000 + i, ...over(i) })));
  return out;
}

const reseal = (e: AuditEvent): AuditEvent => {
  const { hash: _, ...body } = e;
  return { ...e, hash: computeAuditEventHash(body) };
};

describe("hash chain", () => {
  test("verifies an intact chain from genesis and pinpoints every kind of tampering", async () => {
    const events = await fill(new MemoryAuditStore(), 5, (i) => ({ leaseId: `l${i}` }));
    expect(events[0]?.prevHash).toBe(AUDIT_GENESIS_HASH);
    expect(verifyAuditChain(events)).toMatchObject({ ok: true, count: 5, firstSeq: 1, lastSeq: 5 });

    const modified = events.map((e, i) => (i === 2 ? { ...e, outcome: "denied" as const } : e));
    expect(verifyAuditChain(modified)).toMatchObject({ ok: false, index: 2, reason: "hash_mismatch" });

    const deleted = events.filter((_, i) => i !== 2);
    expect(verifyAuditChain(deleted)).toMatchObject({ ok: false, index: 2, reason: "seq_gap" });
    expect(verifyAuditChain(deleted, { requireContiguous: false })).toMatchObject({
      ok: false,
      reason: "prev_hash_mismatch",
    });

    const reordered = [events[0], events[1], events[3], events[2]] as AuditEvent[];
    expect(verifyAuditChain(reordered)).toMatchObject({ ok: false, index: 2, reason: "seq_gap" });
    const replayed = [events[0], events[1], events[2], events[1]] as AuditEvent[];
    expect(verifyAuditChain(replayed, { requireContiguous: false })).toMatchObject({
      ok: false,
      index: 3,
      reason: "seq_not_increasing",
    });

    // An attacker who rewrites an event and recomputes its hash still breaks the next link.
    const forged = events.map((e, i) => (i === 1 ? reseal({ ...e, principalId: "mallory" }) : e));
    expect(verifyAuditChain(forged)).toMatchObject({ ok: false, index: 2, reason: "prev_hash_mismatch" });
    const forgedGenesis = [reseal({ ...(events[0] as AuditEvent), prevHash: "f".repeat(64) })];
    expect(verifyAuditChain(forgedGenesis)).toMatchObject({ ok: false, reason: "genesis_mismatch" });
    expect(verifyAuditChain(events.slice(2), { expectedFirstPrevHash: "a".repeat(64) })).toMatchObject({
      ok: false,
      reason: "prev_hash_mismatch",
    });
    expect(verifyAuditChain(events.slice(2), { expectedFirstPrevHash: events[1]?.hash })).toMatchObject({
      ok: true,
      firstSeq: 3,
    });
  });
});

const SECRETS = [
  "s3cr3t-value",
  "hunter2",
  "tok-123",
  "sid=abc",
  "belljar_sk_live_deadbeef",
  "Bearer eyJhbGciOi",
  "BEGIN PRIVATE KEY",
  "Basic dXNlcjpwYXNz",
  "belljar_adm_x",
];

describe("zero-secret redaction", () => {
  test("drops secret-named keys and secret-shaped values from stored events and exports", async () => {
    const store = new MemoryAuditStore();
    const event = await store.append(
      ev({
        principalId: "alice\nbelljar_sk_live_deadbeef",
        credentialId: "belljar_adm_x",
        leaseId: "lease\r\n1",
        reason: "upstream said Bearer eyJhbGciOi",
        meta: {
          secret: "s3cr3t-value",
          password: "hunter2",
          sessionToken: "tok-123",
          cookie: "sid=abc",
          authorization: "Basic dXNlcjpwYXNz",
          api_key: "k",
          note: "belljar_sk_live_deadbeef",
          header: "Bearer eyJhbGciOi",
          pem: "-----BEGIN PRIVATE KEY-----\nMIIE",
          ok: "fine\nline",
          n: 3,
          nan: Number.NaN,
          nested: { secret: "s3cr3t-value" },
          flag: true,
        },
      }),
    );
    const stored = JSON.stringify(event);
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
    expect(event.principalId).toBe("[redacted]");
    expect(event.credentialId).toBe("[redacted]");
    expect(event.leaseId).toBe("lease 1");
    expect(event.reason).toBe("[redacted]");
    expect(event.meta).toEqual({
      flag: true,
      header: "[redacted]",
      n: 3,
      note: "[redacted]",
      ok: "fine line",
      pem: "[redacted]",
    });

    const many = await store.append(
      ev({
        meta: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i])),
      }),
    );
    expect(Object.keys(many.meta ?? {})).toEqual(
      Array.from({ length: 16 }, (_, i) => `k${String(i).padStart(2, "0")}`),
    );
    const long = await store.append(
      ev({ reason: "x".repeat(500), resourceId: "r".repeat(500), meta: { s: "y".repeat(900) } }),
    );
    expect(long.reason?.length).toBe(96);
    expect(long.resourceId?.length).toBe(128);
    expect(String(long.meta?.s).length).toBe(256);

    const artifactStore = new MemoryArtifactStore();
    const reply = await exportAuditLogsToArtifactStore({ nodeId: "node-a", store, artifactStore });
    if (!reply.exported) throw new Error("expected export");
    const archive = await artifactStore.get(reply.manifest.archiveKey);
    const text = gunzipSync(archive?.body ?? new Uint8Array()).toString("utf8");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  test("rejects unknown events, outcomes and timestamps", async () => {
    const store = new MemoryAuditStore();
    await expect(store.append(ev({ event: "lease.bogus" as AuditEventInput["event"] }))).rejects.toThrow(
      "invalid_audit_event",
    );
    await expect(store.append(ev({ outcome: "maybe" as AuditEventInput["outcome"] }))).rejects.toThrow(
      "invalid_audit_outcome",
    );
    await expect(store.append(ev({ tsMs: Number.NaN }))).rejects.toThrow("invalid_audit_timestamp");
  });
});

test("an id already in the store is recorded once and the chain stays valid, on every backend", async () => {
  for (const store of [
    new MemoryAuditStore(),
    new SqliteAuditStore(":memory:"),
    new PostgresAuditStore({ client: fakePostgres().client }),
  ]) {
    const first = await store.append(ev({ id: "lease-1-created", nodeId: "router-a" }));
    expect(await store.append(ev({ id: "lease-1-created", nodeId: "router-b" }))).toEqual(first);
    await store.append(ev({ id: "lease-2-created" }));
    const { events } = await store.query({});
    expect(events.map((e) => [e.seq, e.id, e.nodeId])).toEqual([
      [1, "lease-1-created", "router-a"],
      [2, "lease-2-created", "node-a"],
    ]);
    expect(verifyAuditChain(events).ok).toBe(true);
    await store.close();
  }
});

async function exerciseQueries(store: AuditStore) {
  await fill(store, 9, (i) => ({
    principalId: i % 3 === 0 ? null : i % 3 === 1 ? "alice" : "bob",
    event: i % 2 ? "lease.ended" : "lease.created",
    leaseId: `lease-${i % 2}`,
  }));
  const seqs = (page: { events: readonly AuditEvent[] }) => page.events.map((e) => e.seq);
  expect(seqs(await store.query({ principalId: "alice" }))).toEqual([2, 5, 8]);
  expect(seqs(await store.query({ principalId: null }))).toEqual([1, 4, 7]);
  expect(seqs(await store.query({}))).toHaveLength(9);
  expect(seqs(await store.query({ event: "lease.ended" }))).toEqual([2, 4, 6, 8]);
  expect(seqs(await store.query({ leaseId: "lease-0", principalId: "bob" }))).toEqual([3, 9]);
  expect(seqs(await store.query({ sinceMs: 1002, untilMs: 1005 }))).toEqual([3, 4, 5]);
  const first = await store.query({ limit: 4 });
  expect(seqs(first)).toEqual([1, 2, 3, 4]);
  expect(decodeAuditCursor(first.nextCursor ?? "")).toBe(4);
  const second = await store.query({ limit: 4, cursor: first.nextCursor });
  expect(seqs(second)).toEqual([5, 6, 7, 8]);
  const third = await store.query({ limit: 4, cursor: second.nextCursor });
  expect(seqs(third)).toEqual([9]);
  expect(third.nextCursor).toBeUndefined();
  await expect(store.query({ cursor: "!!" })).rejects.toThrow("invalid_audit_cursor");
  const run = await store.exportRange({ sinceMs: 1003, untilMs: 1006 });
  expect(run.map((e) => e.seq)).toEqual([4, 5, 6]);
  expect((await store.exportRange({ fromSeq: 2, maxEvents: 3 })).map((e) => e.seq)).toEqual([2, 3, 4]);
  expect(await store.exportRange({ fromSeq: 100 })).toEqual([]);
}

describe("MemoryAuditStore", () => {
  test("cursor pagination, filters and exact principal isolation", async () => {
    await exerciseQueries(new MemoryAuditStore());
    expect(decodeAuditCursor(encodeAuditCursor(42))).toBe(42);
    expect(decodeAuditCursor("17")).toBe(17);
    for (const bad of ["0", "-1", "abc", encodeAuditCursor(-3), Buffer.from("{").toString("base64url")])
      expect(decodeAuditCursor(bad)).toBeNull();
  });

  test("evicts the oldest events but keeps the chain unbroken", async () => {
    const store = new MemoryAuditStore({ maxEvents: 3 });
    const all = await fill(store, 6);
    const kept = (await store.query({})).events;
    expect(kept.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(await store.latest()).toEqual({ seq: 6, hash: all[5]?.hash ?? "" });
    expect(verifyAuditChain(all).ok).toBe(true);
    expect(verifyAuditChain(kept, { expectedFirstPrevHash: all[2]?.hash }).ok).toBe(true);
  });
});

describe("SqliteAuditStore", () => {
  test("creates a 0600 file, survives reopen with an unbroken chain, filters and paginates", async () => {
    const path = join(tmp(), "nested", "audit.db");
    const first = new SqliteAuditStore(path);
    const before = await fill(first, 3);
    await first.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);

    const reopened = new SqliteAuditStore(path);
    expect(await reopened.latest()).toEqual({ seq: 3, hash: before[2]?.hash ?? "" });
    const after = await reopened.append(ev({ event: "lease.ended" }));
    expect(after.prevHash).toBe(before[2]?.hash ?? "");
    const all = await reopened.exportRange({});
    expect(all).toEqual([...before, after]);
    expect(verifyAuditChain(all)).toMatchObject({ ok: true, count: 4 });
    await reopened.close();

    await exerciseQueries(new SqliteAuditStore(":memory:"));
  });
});

/** Postgres stand-in over SQLite: `$n` placeholders, async hops between statements, a real advisory mutex. */
function fakePostgres() {
  const db = new Database(":memory:");
  const calls = { locks: 0, inserts: 0, releases: 0 };
  let holder: object | undefined;
  let waiters: Array<() => void> = [];
  const hop = () => new Promise((r) => setTimeout(r, Math.random() * 2));
  const run = (sql: string, params: readonly unknown[] = []) => {
    const stmt = db.query(sql.replace(/\$(\d+)/g, "?$1"));
    const args = params as never[];
    if (/^\s*(SELECT|WITH)/i.test(sql)) return { rows: stmt.all(...args) as Record<string, unknown>[] };
    const info = stmt.run(...args);
    return { rows: [], rowCount: info.changes };
  };
  const release = (owner: object) => {
    if (holder !== owner) return;
    holder = undefined;
    const next = waiters;
    waiters = [];
    for (const wake of next) wake();
  };
  const client: AuditSqlClient = {
    async query(sql, params) {
      await hop();
      if (/^\s*INSERT/i.test(sql)) throw new Error("insert outside a locked transaction");
      return run(sql, params) as never;
    },
    async connect(): Promise<AuditSqlCheckedOutClient> {
      const me = {};
      return {
        async query(sql, params) {
          await hop();
          if (sql === "BEGIN") return { rows: [] };
          if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
            expect(params).toEqual([AUDIT_POSTGRES_ADVISORY_LOCK_KEY]);
            while (holder) await new Promise<void>((r) => waiters.push(r));
            holder = me;
            calls.locks += 1;
            db.exec("BEGIN");
            return { rows: [] };
          }
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            if (holder === me) db.exec(sql);
            release(me);
            return { rows: [] };
          }
          if (holder !== me) throw new Error(`statement outside the advisory lock: ${sql.slice(0, 40)}`);
          if (/^\s*INSERT/i.test(sql)) calls.inserts += 1;
          return run(sql, params) as never;
        },
        release() {
          calls.releases += 1;
          release(me);
        },
      };
    },
  };
  return { client, calls, db };
}

describe("PostgresAuditStore", () => {
  test("concurrent appends from several nodes take the advisory lock and stay strictly contiguous", async () => {
    const { client, calls } = fakePostgres();
    const stores = ["node-a", "node-b", "node-c"].map(() => new PostgresAuditStore({ client }));
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        stores[i % 3]?.append(ev({ nodeId: `node-${i % 3}`, tsMs: 1000 + i })),
      ),
    );
    expect(calls.inserts).toBe(60);
    expect(calls.locks).toBeGreaterThanOrEqual(61);
    const all = await (stores[0] as PostgresAuditStore).exportRange({ maxEvents: 1000 });
    expect(all.map((e) => e.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(verifyAuditChain(all)).toMatchObject({ ok: true, count: 60 });
    expect((await (stores[1] as PostgresAuditStore).latest()).seq).toBe(60);
  });

  test("filters, paginates and exports like the other stores; rejects unsafe table names", async () => {
    await exerciseQueries(new PostgresAuditStore({ client: fakePostgres().client, tableName: "audit_x" }));
    expect(() => new PostgresAuditStore({ client: fakePostgres().client, tableName: "x; DROP" })).toThrow(
      "invalid_audit_table_name",
    );
  });
});

describe("createBridgedAccessAuditLog", () => {
  test("10,000 anonymous denials coalesce into one bucket event; authenticated denials write at once", async () => {
    const service = new AuditService({ nodeId: "node-a" });
    const legacy: string[] = [];
    const access = createBridgedAccessAuditLog({
      nodeId: "node-a",
      record: (input) => service.record(input),
      extraSink: (r) => legacy.push(r.kind),
    });
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 10_000; i++)
      access.recordAnonymousDenial(i % 2 ? "invalid_token" : "missing_credentials", t0 + (i % 9000));
    access.recordAuthenticatedDenial({
      principalId: "alice",
      op: "lease.create",
      code: "forbidden",
      reason: "scope",
      status: 403,
      tsMs: t0,
    });
    await service.flush();
    let events = (await service.query({})).events;
    expect(events.map((e) => e.event)).toEqual(["auth.denied"]);
    expect(events[0]).toMatchObject({
      principalId: "alice",
      outcome: "denied",
      meta: { op: "lease.create", status: 403 },
    });

    access.recordAnonymousDenial("other", t0 + 10_000);
    expect(access.flush(t0 + 25_000)).toBe(true);
    await service.flush();
    events = (await service.query({ event: "auth.anon_denied_bucket" })).events;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      principalId: null,
      outcome: "denied",
      meta: {
        total: 10_000,
        bucketStartMs: t0,
        bucketEndMs: t0 + 10_000,
        reasons: "invalid_token:5000,missing_credentials:5000",
      },
    });
    expect(access.sinkWrites).toBe(3);
    expect(legacy).toEqual(["auth_deny", "anon_deny_bucket", "anon_deny_bucket"]);
    await service.close();
  });
});

/** Path-style S3 in memory behind the real SigV4-signing S3ArtifactStore. */
function s3Store(): { store: S3ArtifactStore; objects: Map<string, { body: Uint8Array; headers: Headers }> } {
  const objects = new Map<string, { body: Uint8Array; headers: Headers }>();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256"))
      return new Response(null, { status: 403 });
    if (init?.method === "PUT") {
      const body = new Uint8Array(init.body as Uint8Array);
      const stored = new Headers({ etag: `"${objects.size}"`, "content-length": String(body.byteLength) });
      for (const [k, v] of headers) if (k.startsWith("x-amz-meta-") || k === "content-type") stored.set(k, v);
      objects.set(url.pathname, { body, headers: stored });
      return new Response(null, { status: 200, headers: { etag: stored.get("etag") ?? "" } });
    }
    const found = objects.get(url.pathname);
    if (!found) return new Response(null, { status: 404 });
    return new Response(init?.method === "HEAD" ? null : (found.body as Uint8Array<ArrayBuffer>), {
      headers: found.headers,
    });
  }) as typeof globalThis.fetch;
  const store = new S3ArtifactStore({
    bucket: "audit-bucket",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-example-key",
    endpoint: "http://127.0.0.1:9",
    allowLoopbackHttp: true,
    fetch,
  });
  return { store, objects };
}

describe("export to BYO artifact stores", () => {
  const stores: Array<[string, () => ArtifactStore]> = [
    ["memory", () => new MemoryArtifactStore()],
    ["local", () => new LocalArtifactStore(tmp())],
    ["s3", () => s3Store().store],
  ];
  for (const [name, make] of stores) {
    test(`${name}: archive and manifest verify; tampering fails closed`, async () => {
      const artifactStore = make();
      const store = new MemoryAuditStore();
      await fill(store, 7, (i) => ({ leaseId: `l${i}` }));
      const nowMs = Date.UTC(2026, 11, 21, 12);
      const reply = await exportAuditLogsToArtifactStore({
        nodeId: "node/a b",
        store,
        artifactStore,
        request: { fromSeq: 3 },
        nowMs,
      });
      if (!reply.exported) throw new Error("expected export");
      const { manifest } = reply;
      expect(manifest).toMatchObject({
        fromSeq: 3,
        toSeq: 7,
        count: 5,
        compression: "gzip",
        format: "jsonl",
      });
      expect(manifest.archiveKey).toBe(auditExportArchiveKey(nowMs, "node/a b", 3, 7, manifest.lastHash));
      expect(manifest.archiveKey).toMatch(
        /^audit\/2026\/12\/21\/node_a_b-[0-9a-f]{12}-3-7-[0-9a-f]{12}\.jsonl\.gz$/,
      );
      const manifestObj = await artifactStore.get(
        auditExportManifestKey(nowMs, "node/a b", 3, 7, manifest.lastHash),
      );
      expect(JSON.parse(new TextDecoder().decode(manifestObj?.body))).toEqual(manifest);
      const gz = (await artifactStore.get(manifest.archiveKey))?.body ?? new Uint8Array();
      expect(verifyAuditExportArchive(gz, manifest)).toMatchObject({
        ok: true,
        count: 5,
        fromSeq: 3,
        toSeq: 7,
      });
      expect(verifyAuditExportArchive(gz)).toMatchObject({ ok: true });

      const flipped = Uint8Array.from(gz);
      flipped[flipped.length - 5] = (flipped[flipped.length - 5] ?? 0) ^ 0xff;
      expect(verifyAuditExportArchive(flipped, manifest)).toMatchObject({
        ok: false,
        reason: "archive_sha256_mismatch",
      });
      expect(verifyAuditExportArchive(flipped).ok).toBe(false);
      expect(verifyAuditExportArchive(gz, { ...manifest, archiveSha256: "0".repeat(64) })).toMatchObject({
        ok: false,
        reason: "archive_sha256_mismatch",
      });
      const lines = gunzipSync(gz).toString("utf8").trim().split("\n");
      lines[1] = (lines[1] ?? "").replace('"outcome":"ok"', '"outcome":"denied"');
      const edited = gzipSync(Buffer.from(`${lines.join("\n")}\n`));
      expect(verifyAuditExportArchive(edited)).toMatchObject({
        ok: false,
        reason: "chain_hash_mismatch:1",
        index: 1,
        seq: 4,
      });
      expect(verifyAuditExportArchive(gz, undefined, { maxInflatedBytes: 16 }).ok).toBe(false);
      expect(verifyAuditExportArchive(gzipSync(Buffer.from("{nope\n")))).toMatchObject({
        ok: false,
        reason: "invalid_json_line:1",
      });
      expect(verifyAuditExportArchive(new Uint8Array([1, 2, 3])).ok).toBe(false);
    });
  }

  test("an empty range writes nothing", async () => {
    const artifactStore = new MemoryArtifactStore();
    const reply = await exportAuditLogsToArtifactStore({
      nodeId: "n",
      store: new MemoryAuditStore(),
      artifactStore,
    });
    expect(reply).toEqual({ exported: false, count: 0 });
    expect((await artifactStore.list("")).items).toEqual([]);
  });

  test("scheduled exports advance a watermark and never duplicate ranges", async () => {
    const artifactStore = new MemoryArtifactStore();
    const service = new AuditService({ nodeId: "node-a", artifactStore, exportIntervalMs: 3_600_000 });
    for (let i = 0; i < 4; i++) await service.record(ev());
    const first = await service.scheduledExport();
    expect(first).toMatchObject({ exported: true, manifest: { fromSeq: 1, toSeq: 4 } });
    expect(await service.scheduledExport()).toEqual({ exported: false, count: 0 });
    await service.record(ev({ event: "lease.ended" }));
    const next = await service.scheduledExport();
    expect(next).toMatchObject({ exported: true, manifest: { fromSeq: 5, toSeq: 6 } });
    if (!next?.exported) throw new Error("expected export");
    const gz = (await artifactStore.get(next.manifest.archiveKey))?.body ?? new Uint8Array();
    const verified = verifyAuditExportArchive(gz, next.manifest);
    expect(verified.ok && verified.events.map((e) => e.event)).toEqual(["audit.exported", "lease.ended"]);
    await service.close();
  });
});

function siemServer(statuses: number[]) {
  const hits: Array<{ body: string; headers: Headers }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hits.push({ body: await req.text(), headers: req.headers });
      return new Response(null, { status: statuses[Math.min(hits.length - 1, statuses.length - 1)] ?? 200 });
    },
  });
  return { hits, server, url: `http://127.0.0.1:${server.port}/siem` };
}

const SIEM_SECRET = "siem-secret-0123456789";

describe("SiemWebhookDispatcher", () => {
  test("delivers signed, batched events through the audit service", async () => {
    const { hits, server, url } = siemServer([200]);
    const service = new AuditService({
      nodeId: "node-a",
      siem: {
        nodeId: "node-a",
        url,
        secret: SIEM_SECRET,
        allowLoopback: true,
        batchSize: 3,
        flushIntervalMs: 50,
      },
    });
    for (let i = 0; i < 7; i++) service.recordAsync(ev({ leaseId: `l${i}` }));
    await service.flush();
    const siem = service.siem as SiemWebhookDispatcher;
    expect(siem).toMatchObject({
      deliveredBatches: 3,
      deliveredEvents: 7,
      failedBatches: 0,
      droppedEvents: 0,
    });
    expect(siem.outstanding).toBe(0);
    const seqs: number[] = [];
    for (const hit of hits) {
      expect(verifyWebhookSignature(hit.body, hit.headers.get("x-belljar-signature-256"), SIEM_SECRET)).toBe(
        true,
      );
      expect(
        verifyWebhookSignature(hit.body, hit.headers.get("x-belljar-signature-256"), "wrong-secret-000000"),
      ).toBe(false);
      expect(hit.headers.get("x-belljar-event")).toBe("audit.batch");
      const payload = JSON.parse(hit.body) as {
        schema: string;
        batchId: string;
        nodeId: string;
        events: AuditEvent[];
      };
      expect(payload).toMatchObject({ schema: "belljar.audit.v1", nodeId: "node-a" });
      expect(hit.headers.get("x-belljar-delivery-id")).toBe(payload.batchId);
      seqs.push(...payload.events.map((e) => e.seq));
    }
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await service.close();
    server.stop(true);
  });

  test("refuses private and metadata destinations before any send", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      return new Response(null);
    }) as unknown as typeof globalThis.fetch;
    for (const url of ["https://169.254.169.254/latest", "https://10.0.0.1/hook", "http://127.0.0.1:1/x"]) {
      const siem = new SiemWebhookDispatcher({ nodeId: "n", url, secret: SIEM_SECRET, fetch });
      expect(await siem.validate()).toBe(false);
      siem.enqueue((await new MemoryAuditStore().append(ev())) as AuditEvent);
      await siem.close();
      expect(siem.failedBatches).toBe(1);
    }
    expect(calls).toBe(0);
  });

  test("retries 503 three times, never retries 400, and bounds the queue", async () => {
    const event = await new MemoryAuditStore().append(ev());
    for (const [status, attempts] of [
      [503, 3],
      [400, 1],
    ] as const) {
      const { hits, server, url } = siemServer([status]);
      const siem = new SiemWebhookDispatcher({ nodeId: "n", url, secret: SIEM_SECRET, allowLoopback: true });
      siem.enqueue(event);
      await siem.flush();
      expect(hits).toHaveLength(attempts);
      expect(siem).toMatchObject({ failedBatches: 1, deliveredBatches: 0 });
      await siem.close();
      server.stop(true);
    }
    const bounded = new SiemWebhookDispatcher({
      nodeId: "n",
      url: "https://10.0.0.1/x",
      secret: SIEM_SECRET,
      maxQueuedEvents: 2,
      batchSize: 10,
      flushIntervalMs: 60_000,
    });
    for (let i = 0; i < 5; i++) bounded.enqueue(event);
    expect(bounded).toMatchObject({ droppedEvents: 3, outstanding: 2 });
    await bounded.close();
  });
});

async function httpFixture(withArtifacts = true) {
  const service = new AuditService({
    nodeId: "node-a",
    ...(withArtifacts ? { artifactStore: new MemoryArtifactStore() } : {}),
  });
  for (const principalId of ["alice", "bob", null, "alice"]) await service.record(ev({ principalId }));
  const call = (
    path: string,
    ctx: Partial<Parameters<typeof AuditHttp.serveAuditRoute>[2]>,
    init?: RequestInit,
  ) => {
    const url = new URL(`http://node${path}`);
    return AuditHttp.serveAuditRoute(new Request(url, init), url, {
      service,
      isAdmin: false,
      adminConfigured: true,
      requestId: "req-1",
      ...ctx,
    });
  };
  return { service, call };
}

describe("AuditHttp", () => {
  test("tenants see only their own events; admins see the node", async () => {
    const { call } = await httpFixture();
    const read = async (res: Response) =>
      (await res.json()) as { events: AuditEvent[]; nextCursor?: string; error?: { reason: string } };
    const mine = await call("/v1/audit", { principalId: "alice" });
    expect(mine.status).toBe(200);
    expect(mine.headers.get("cache-control")).toBe("no-store");
    expect(mine.headers.get("x-request-id")).toBe("req-1");
    expect((await read(mine)).events.map((e) => e.principalId)).toEqual(["alice", "alice"]);
    const cross = await call("/v1/audit?principalId=bob", { principalId: "alice" });
    expect(cross.status).toBe(403);
    expect((await read(cross)).error?.reason).toBe("principal_mismatch");
    expect((await call("/v1/audit", {})).status).toBe(401);
    expect((await read(await call("/v1/audit", { isAdmin: true }))).events).toHaveLength(4);
    expect(
      (await read(await call("/v1/audit?principalId=bob", { isAdmin: true }))).events.map((e) => e.seq),
    ).toEqual([2]);
    const page = await read(await call("/v1/audit?limit=1", { principalId: "alice" }));
    expect(page.events.map((e) => e.seq)).toEqual([1]);
    const next = await read(
      await call(`/v1/audit?limit=1&cursor=${page.nextCursor}`, { principalId: "alice" }),
    );
    expect(next.events.map((e) => e.seq)).toEqual([4]);
    expect((await call("/v1/audit", { principalId: "a", service: undefined })).status).toBe(400);
  });

  test("invalid query parameters are 400s", async () => {
    const { call } = await httpFixture();
    for (const q of [
      "event=lease.bogus",
      "limit=0",
      "limit=501",
      "cursor=!!",
      "sinceMs=abc",
      "untilMs=-1",
      "foo=1",
      "limit=1&limit=2",
    ]) {
      const res = await call(`/v1/audit?${q}`, { isAdmin: true });
      expect(res.status, q).toBe(400);
    }
  });

  test("export is admin-only, fails closed without admin tokens, and writes a verifiable archive", async () => {
    const { call, service } = await httpFixture();
    const post = (body?: unknown) => ({
      method: "POST",
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const reason = async (res: Response) =>
      ((await res.json()) as { error: { reason: string } }).error.reason;
    const disabled = await call("/v1/audit/export", { isAdmin: true, adminConfigured: false }, post());
    expect([disabled.status, await reason(disabled)]).toEqual([403, "admin_audit_export_disabled"]);
    const tenant = await call("/v1/audit/export", { principalId: "alice" }, post());
    expect([tenant.status, await reason(tenant)]).toEqual([401, "invalid_admin_credential"]);
    expect((await call("/v1/audit/export", { isAdmin: true }, post({ bogus: 1 }))).status).toBe(400);
    expect((await call("/v1/audit/export", { isAdmin: true }, post({ maxEvents: "5" }))).status).toBe(400);
    const created = await call("/v1/audit/export", { isAdmin: true }, post({ fromSeq: 2 }));
    expect(created.status).toBe(201);
    const reply = (await created.json()) as { exported: true; manifest: { fromSeq: number; toSeq: number } };
    expect(reply.manifest).toMatchObject({ fromSeq: 2, toSeq: 4 });
    await service.flush();
    const recorded = (await service.query({ event: "audit.exported" })).events;
    expect(recorded).toHaveLength(1);
    const none = await call("/v1/audit/export", { isAdmin: true }, post({ fromSeq: 99 }));
    expect([none.status, await none.json()]).toEqual([200, { exported: false, count: 0 }]);
    const { call: bare } = await httpFixture(false);
    const unavailable = await bare("/v1/audit/export", { isAdmin: true }, post());
    expect([unavailable.status, await reason(unavailable)]).toEqual([400, "artifact_store_unavailable"]);
  });
});

describe("AuditCli", () => {
  test("refuses raw secrets on argv", () => {
    for (const flag of ["--audit-siem-secret", "--audit-siem-token=x", "--audit-siem-key"])
      expect(AuditCli.refuseSecretArgv(["--audit-db", "/x", flag, "v"])).toContain(
        "Refusing secret on CLI argv",
      );
    expect(AuditCli.refuseSecretArgv(["--audit-siem-secret-file", "/x"])).toBeUndefined();
  });

  test("loads the SIEM secret from a file or env and validates the combination", async () => {
    const { server, url, hits } = siemServer([200]);
    const dir = tmp();
    const file = join(dir, "siem.secret");
    writeFileSync(file, `${SIEM_SECRET}\n`, { mode: 0o600 });
    const fromFile = AuditCli.readSettings(
      { "audit-siem-url": url, "audit-siem-secret-file": file, "audit-db": join(dir, "a.db") },
      {},
    );
    const opened = await AuditCli.openService(fromFile, {}, { nodeId: "n", allowLoopbackWebhooks: true });
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.service.store.kind).toBe("sqlite");
    await opened.service.record(ev());
    await opened.service.close();
    expect(
      verifyWebhookSignature(
        hits[0]?.body ?? "",
        hits[0]?.headers.get("x-belljar-signature-256"),
        SIEM_SECRET,
      ),
    ).toBe(true);

    const env = { BELLJAR_AUDIT_SIEM_URL: url, BELLJAR_AUDIT_SIEM_SECRET: SIEM_SECRET };
    const fromEnv = await AuditCli.openService(AuditCli.readSettings({}, env), env, {
      nodeId: "n",
      allowLoopbackWebhooks: true,
    });
    expect(fromEnv.ok && fromEnv.service.siem !== undefined && fromEnv.service.store.kind).toBe("memory");
    if (fromEnv.ok) await fromEnv.service.close();

    const fails = async (settings: Record<string, string>, envVars: Record<string, string> = {}) => {
      const res = await AuditCli.openService(AuditCli.readSettings(settings, envVars), envVars, {
        nodeId: "n",
      });
      return res.ok ? "ok" : res.error;
    };
    expect(await fails({ "audit-siem-url": url })).toContain("needs --audit-siem-secret-file");
    expect(await fails({ "audit-siem-secret-file": file })).toContain("needs --audit-siem-url");
    expect(await fails({ "audit-siem-url": url }, { BELLJAR_AUDIT_SIEM_SECRET: "short" })).toContain(
      "too short",
    );
    expect(await fails({ "audit-siem-url": url }, { BELLJAR_AUDIT_SIEM_SECRET: SIEM_SECRET })).toContain(
      "refused",
    );
    expect(await fails({ "audit-export-interval-ms": "5000" })).toContain("needs an artifact store");
    expect(await fails({ "audit-export-interval-ms": "10" })).toContain(">= 1000");
    server.stop(true);
  });
});

describe("audit hooks on shared routes", () => {
  test("workspace PUT and DELETE report to onAudit", async () => {
    const store = new MemoryArtifactStore();
    const seen: unknown[] = [];
    const hook = (event: string, info: object) => seen.push({ event, ...info });
    const base = "http://node/v1/workspaces/ws1";
    const put = new Request(`${base}/files/a.txt`, { method: "PUT", body: "hello" });
    expect(
      (
        await ArtifactHttp.serveWorkspaceRoute(
          put,
          "/v1/workspaces/ws1/files/a.txt",
          store,
          "alice",
          "r",
          hook,
        )
      ).status,
    ).toBe(201);
    const del = new Request(base, { method: "DELETE" });
    expect(
      (await ArtifactHttp.serveWorkspaceRoute(del, "/v1/workspaces/ws1", store, "alice", "r", hook)).status,
    ).toBe(200);
    expect(seen).toEqual([
      { event: "workspace.put", principalId: "alice", workspaceId: "ws1", filename: "a.txt", bytes: 5 },
      { event: "workspace.deleted", principalId: "alice", workspaceId: "ws1", deletedFiles: 1 },
    ]);
  });

  test("webhook create and delete report to onMutation with the URL origin only", async () => {
    const seen: unknown[] = [];
    const registry = new WebhookRegistry({
      allowLoopbackWebhooks: true,
      onMutation: (event, info) => seen.push({ event, ...info }),
    });
    const create = new Request("http://node/v1/webhooks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: "http://127.0.0.1:9/hooks/T000/secret-path?token=x",
        events: ["lease.created"],
      }),
    });
    const created = (await (await registry.handle(create, "alice", "r")).json()) as {
      webhook: { id: string };
    };
    await registry.handle(
      new Request(`http://node/v1/webhooks/${created.webhook.id}`, { method: "DELETE" }),
      "alice",
      "r",
    );
    expect(seen).toEqual([
      {
        event: "webhook.created",
        principalId: "alice",
        webhookId: created.webhook.id,
        url: "http://127.0.0.1:9",
      },
      { event: "webhook.deleted", principalId: "alice", webhookId: created.webhook.id },
    ]);
    await registry.close();
  });
});

describe("Phase 1B review regressions (WORM, redaction, SIEM URL/shutdown)", () => {
  test("distinct normalized nodeIds never collide and reset stores never overwrite WORM archives", async () => {
    const k1 = auditExportArchiveKey(Date.UTC(2026, 11, 21), "node/a b", 1, 2, "a".repeat(64));
    const k2 = auditExportArchiveKey(Date.UTC(2026, 11, 21), "node_a_b", 1, 2, "a".repeat(64));
    expect(k1).not.toBe(k2);

    const artifactStore = new MemoryArtifactStore();
    const store1 = new MemoryAuditStore();
    await store1.append({ event: "lease.created", nodeId: "n1", principalId: "p1", outcome: "ok" });
    const exp1 = await exportAuditLogsToArtifactStore({
      nodeId: "n1",
      store: store1,
      artifactStore,
      nowMs: Date.UTC(2026, 11, 21),
    });
    // Idempotent re-export of the exact same immutable range succeeds without error.
    const exp1Again = await exportAuditLogsToArtifactStore({
      nodeId: "n1",
      store: store1,
      artifactStore,
      nowMs: Date.UTC(2026, 11, 21),
    });
    expect(
      exp1.exported && exp1Again.exported && exp1.manifest.archiveKey === exp1Again.manifest.archiveKey,
    ).toBe(true);

    // Fresh DB restarting at seq=1 produces a distinct content-anchored archive and leaves exp1 intact.
    const store2 = new MemoryAuditStore();
    await store2.append({ event: "admin.drain", nodeId: "n1", principalId: null, outcome: "ok" });
    const exp2 = await exportAuditLogsToArtifactStore({
      nodeId: "n1",
      store: store2,
      artifactStore,
      nowMs: Date.UTC(2026, 11, 21),
    });
    expect(exp1.exported && exp2.exported).toBe(true);
    if (exp1.exported && exp2.exported) {
      expect(exp2.manifest.archiveKey).not.toBe(exp1.manifest.archiveKey);
      const firstArchive = await artifactStore.get(exp1.manifest.archiveKey);
      expect(firstArchive && verifyAuditExportArchive(firstArchive.body, exp1.manifest).ok).toBe(true);
    }
  });

  test("redacts belljar_g1_, belljar_t1_, belljar_local_ tokens and URL userinfo", () => {
    for (const leaked of [
      "belljar_g1_secretgrant0123456789",
      "belljar_t1_secretticket012345678",
      "belljar_local_devkey0123456789ab",
      "https://alice:s3cr3t@example.test/hook",
    ]) {
      const clean = sanitizeAuditEventInput({
        event: "auth.denied",
        nodeId: "n1",
        principalId: "p1",
        outcome: "denied",
        reason: leaked,
        meta: { detail: leaked },
      });
      expect(clean.reason).toBe(REDACTED);
      expect(clean.meta?.detail).toBe(REDACTED);
    }
  });

  test("SIEM refuses embedded URL credentials and enforces bounded close deadline on blackholed receiver", async () => {
    const bad = new SiemWebhookDispatcher({
      nodeId: "n1",
      url: "http://user:pass@127.0.0.1:9999/siem",
      secret: "0123456789abcdef",
      allowLoopback: true,
    });
    expect(await bad.validate()).toBe(false);

    const blackhole = new SiemWebhookDispatcher({
      nodeId: "n1",
      url: "http://127.0.0.1:9999/siem",
      secret: "0123456789abcdef",
      allowLoopback: true,
      timeoutMs: 10_000,
      fetch: ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as typeof globalThis.fetch,
    });
    const store = new MemoryAuditStore();
    const ev = await store.append({ event: "admin.drain", nodeId: "n1", principalId: null, outcome: "ok" });
    blackhole.enqueue(ev);
    const start = Date.now();
    await blackhole.close(100);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(blackhole.failedBatches).toBe(0);
  });
});
