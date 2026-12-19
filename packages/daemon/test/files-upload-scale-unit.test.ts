// SPDX-License-Identifier: Apache-2.0
// Streamed uploads at the 100 MiB limit through the daemon and the FleetRouter. A synthetic provider stands
// in for Chrome: only lease custody and the file routes run, so no browser starts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  type ControlAttachReply,
  type CreateReply,
  describeSessionCapabilities,
  formatGenerationEtag,
  type LeaseStatus,
  type LeaseUploadReceipt,
  sha256OfFile,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { startDaemon } from "../src/index.ts";

const API_KEY = "belljar_sk_upload_scale_secret_0123456789";
const CAP_KEY = "belljar_cap_upload_scale_0123456789abcdef";
const MIB = 1024 * 1024;
const ROUTER_ENTRY = resolve(import.meta.dir, "../../fleet/src/main.ts");
const enc = encodeURIComponent;

const syntheticBackend = {
  capacity: () => ({
    nodeId: "node-upload",
    bootId: "boot-upload",
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: "fixture",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 8,
    freeMemoryMiB: 8192,
    freeCores: 8,
    coldCost: { memoryMiB: 1, cores: 0.01 },
    warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
  }),
  status: () => undefined,
  stopRefill() {},
  async close() {},
  provider: {
    async acquire(spec: { principalId: string }, requestId: string, deadlineMs: number) {
      return {
        ok: true,
        leaseId: randomUUID(),
        requestId,
        principalId: spec.principalId,
        acquiredAtMs: Date.now(),
        deadlineMs,
        generation: 1,
        state: "pending",
      };
    },
    async ready(pending: Record<string, unknown>) {
      return {
        lease: { ...pending, readyAtMs: Date.now() },
        receipt: {},
        controlToken: { token: randomUUID() },
      };
    },
    async openControl() {
      return { bytesByResourceType: () => ({}), networkReceipts: () => [], async close() {} };
    },
    async end(leaseId: string, generation: number, reason: string) {
      const now = Date.now();
      return {
        leaseId,
        generation,
        reason,
        outcome: "ok",
        revokedAtMs: now,
        reapedAtMs: now,
        idempotentReplay: false,
      };
    },
  },
};

interface Lease {
  origin: string;
  handle: string;
  session: string;
}

async function openLease(origin: string, idem: string): Promise<Lease> {
  const created = (await (
    await fetch(`${origin}/v1/leases?waitMs=2000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "idempotency-key": idem,
      },
      body: JSON.stringify({ ttlMs: 120_000 }),
    })
  ).json()) as CreateReply;
  if (!created.status) throw new Error(`create failed: ${JSON.stringify(created)}`);
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    status = (await (
      await fetch(`${origin}/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, {
        headers: { authorization: `Bearer ${API_KEY}` },
      })
    ).json()) as LeaseStatus;
  }
  if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attach = await fetch(`${origin}/v1/leases/${enc(created.handle)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${status.owner.token}`,
      "if-match": formatGenerationEtag(status.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  const session = ((await attach.json()) as ControlAttachReply).grant.token;
  return { origin, handle: created.handle, session };
}

/** POSTs a raw `application/octet-stream` upload named by `?filename=`. */
async function upload(
  lease: Lease,
  filename: string,
  body: BodyInit,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(
    `${lease.origin}/v1/leases/${enc(lease.handle)}/uploads?filename=${enc(filename)}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${lease.session}`, "content-type": "application/octet-stream" },
      body,
    },
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** A chunked body with no Content-Length, so only the streamed byte counter can stop it. */
function chunked(totalBytes: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(MIB).fill(0x5a);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      const n = Math.min(chunk.byteLength, totalBytes - sent);
      sent += n;
      controller.enqueue(n === chunk.byteLength ? chunk : chunk.subarray(0, n));
    },
  });
}

describe("streamed uploads at the 100 MiB limit (no Chrome)", () => {
  let scratch = "";
  let file99 = "";
  let sha99 = "";
  let file101 = "";
  let daemon: ReturnType<typeof startDaemon>;
  let router: ChildProcess | undefined;
  let routerOrigin = "";

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "belljar-upload-scale-"));
    const block = Buffer.alloc(MIB);
    for (let i = 0; i < MIB; i++) block[i] = (i * 31 + 7) % 251;
    const hash = createHash("sha256");
    const parts: Buffer[] = [];
    for (let i = 0; i < 99; i++) {
      const part = Buffer.from(block);
      part.writeUInt32BE(i, 0);
      parts.push(part);
      hash.update(part);
    }
    file99 = join(scratch, "big-99.bin");
    writeFileSync(file99, Buffer.concat(parts));
    sha99 = hash.digest("hex");
    file101 = join(scratch, "big-101.bin");
    writeFileSync(file101, Buffer.concat([...parts, block, block]));

    daemon = startDaemon({
      nodeId: "node-upload",
      bootId: `boot-upload-${Date.now()}`,
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend as never,
      apiKeys: [{ keyId: "k", key: API_KEY, principalId: "tenant-upload" }],
      capacityReaderKeys: [CAP_KEY],
    });
    writeFileSync(join(scratch, "keys"), `tenant-upload:k:${API_KEY}\n`, { mode: 0o600 });
    writeFileSync(join(scratch, "cap"), `${CAP_KEY}\n`, { mode: 0o600 });
    const child = spawn(
      process.execPath,
      [
        ROUTER_ENTRY,
        "--port",
        "0",
        "--nodes",
        `node-upload=${daemon.origin}`,
        "--api-keys-file",
        join(scratch, "keys"),
        "--capacity-key-file",
        join(scratch, "cap"),
        "--allow-ephemeral-intents",
        "--allow-ephemeral-secret",
      ],
      { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, HOME: scratch } },
    );
    router = child;
    routerOrigin = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("router did not start")), 15_000);
      createInterface({ input: child.stdout }).on("line", (line) => {
        const parsed = JSON.parse(line) as { event?: string; url?: string };
        if (parsed.event === "router_listening" && parsed.url) {
          clearTimeout(timer);
          res(parsed.url);
        }
      });
    });
  }, 60_000);

  afterAll(async () => {
    router?.kill("SIGTERM");
    if (router && router.exitCode === null) await once(router, "exit");
    await daemon?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  for (const via of ["daemon", "router"] as const) {
    test(`${via}: 99 MiB streams to disk exactly; 101 MiB is 413 with no partial file left`, async () => {
      const lease = await openLease(via === "daemon" ? daemon.origin : routerOrigin, `scale-${via}`);
      const ok = await upload(lease, "big.bin", Bun.file(file99));
      expect(ok.status).toBe(201);
      const receipt = ok.json as unknown as LeaseUploadReceipt;
      expect(receipt).toMatchObject({ filename: "big.bin", bytes: 99 * MIB, sha256: sha99 });
      expect(statSync(receipt.path).size).toBe(99 * MIB);
      expect(statSync(receipt.path).mode & 0o777).toBe(0o600);
      expect(await sha256OfFile(receipt.path)).toBe(sha99);
      const uploadsDir = dirname(receipt.path);

      // Declared length over the limit: refused before a byte is written.
      const declared = await upload(lease, "too-big.bin", Bun.file(file101));
      expect(declared).toMatchObject({ status: 413, json: { error: { code: "payload_too_large" } } });
      // No Content-Length: the streamed counter stops it at 100 MiB.
      const streamed = await upload(lease, "too-big-chunked.bin", chunked(101 * MIB));
      expect(streamed).toMatchObject({ status: 413, json: { error: { code: "payload_too_large" } } });
      for (let i = 0; i < 50 && readdirSync(uploadsDir).length > 1; i++) await Bun.sleep(20);
      expect(readdirSync(uploadsDir)).toEqual(["big.bin"]);
    }, 120_000);
  }

  test("filenames are 1..255 UTF-8 bytes, JSON uploads still work, and the lease quota holds", async () => {
    const lease = await openLease(daemon.origin, "names");
    const small = new TextEncoder().encode("hello upload\n");
    const at255 = await upload(lease, `${"a".repeat(251)}.txt`, small);
    expect(at255.status).toBe(201);
    for (const bad of ["a".repeat(256), "é".repeat(128), "../x", ""]) {
      const res = await upload(lease, bad, small);
      expect({ name: bad.slice(0, 8), status: res.status, json: res.json }).toMatchObject({
        status: 400,
        json: { error: { reason: "invalid_filename" } },
      });
    }

    const legacy = await fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${lease.session}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "legacy.txt", contentBase64: Buffer.from(small).toString("base64") }),
    });
    expect(legacy.status).toBe(201);
    expect(await legacy.json()).toMatchObject({
      filename: "legacy.txt",
      bytes: small.byteLength,
      sha256: createHash("sha256").update(small).digest("hex"),
    });

    // 250 MiB per lease: two 99 MiB files fit, a third is refused and leaves nothing behind.
    expect((await upload(lease, "one.bin", Bun.file(file99))).status).toBe(201);
    expect((await upload(lease, "two.bin", Bun.file(file99))).status).toBe(201);
    const third = await upload(lease, "three.bin", Bun.file(file99));
    expect(third).toMatchObject({ status: 413, json: { error: { reason: "lease_upload_quota_exceeded" } } });
    expect(readdirSync(dirname((at255.json as unknown as LeaseUploadReceipt).path)).sort()).toEqual(
      [`${"a".repeat(251)}.txt`, "legacy.txt", "one.bin", "two.bin"].sort(),
    );
    const listed = await fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}/downloads`, {
      headers: { authorization: `Bearer ${lease.session}` },
    });
    expect(listed.status).toBe(200);
  }, 120_000);

  test("concurrent uploads share one lease quota: three parallel 99 MiB uploads, exactly one refused", async () => {
    const lease = await openLease(daemon.origin, "concurrent");
    const results = await Promise.all(
      ["c1.bin", "c2.bin", "c3.bin"].map((name) => upload(lease, name, Bun.file(file99))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 413]);
    const refused = results.find((r) => r.status === 413);
    expect(refused?.json).toMatchObject({ error: { reason: "lease_upload_quota_exceeded" } });
    const stored = results.find((r) => r.status === 201)?.json as unknown as LeaseUploadReceipt | undefined;
    const dir = dirname(stored?.path ?? "");
    expect(readdirSync(dir).length).toBe(2);
  }, 120_000);

  test("names that look like upload partials still count against the lease quota", async () => {
    const lease = await openLease(daemon.origin, "partial-names");
    const small = new TextEncoder().encode("x");
    const statuses: number[] = [];
    for (let i = 1; i <= WIRE_LIMITS.MAX_LEASE_UPLOAD_FILES + 1; i++) {
      const res = await upload(lease, `.upload-${i}.partial`, small);
      statuses.push(res.status);
      if (res.status !== 201) {
        expect(res.json).toMatchObject({ error: { reason: "lease_upload_quota_exceeded" } });
      }
    }
    expect(statuses).toEqual([...Array(WIRE_LIMITS.MAX_LEASE_UPLOAD_FILES).fill(201), 413]);
    // Partials stage beside uploads/, so the uploads dir only ever holds committed files.
    const big = await upload(lease, ".upload-1.partial", Bun.file(file99));
    expect(big.status).toBe(201);
    const dir = dirname((big.json as unknown as LeaseUploadReceipt).path);
    expect(readdirSync(join(dir, "..", ".partials"))).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(WIRE_LIMITS.MAX_LEASE_UPLOAD_FILES);
  }, 120_000);

  test("downloads, uploads and pdf are supported over remote transport on every surface", () => {
    for (const surface of ["sdk", "cli", "mcp"] as const) {
      const caps = describeSessionCapabilities({
        transport: "remote",
        role: "owner",
        capability: "full",
        surface,
      });
      expect([surface, caps.features.downloads, caps.features.uploads, caps.features.pdf]).toEqual([
        surface,
        { supported: true },
        { supported: true },
        { supported: true },
      ]);
    }
    expect(WIRE_LIMITS.MAX_UPLOAD_BYTES).toBe(100 * MIB);
  });
});
