// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  type BrowserControl,
  type ControlAttachReply,
  type ControlIssueReply,
  type CreateReply,
  type EncryptedProfileMetadata,
  formatGenerationEtag,
  type LeaseStatus,
  type OpReply,
} from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { startDaemon } from "../src/index.ts";

const API_KEY_A = "belljar_sk_files_alpha_secret_0123456789";
const API_KEY_B = "belljar_sk_files_beta_secret_9876543210";
const CAP_KEY = "belljar_cap_files_reader_0123456789abcdef";
const FILE_BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31) % 256));
const ROUTER_ENTRY = resolve(import.meta.dir, "../../fleet/src/main.ts");

interface Lease {
  readonly origin: string;
  readonly handle: string;
  readonly generation: number;
  readonly owner: string;
  readonly apiKey: string;
}

interface ErrorBody {
  error: { code: string; reason?: string };
}

const enc = encodeURIComponent;

async function errorOf(res: Response): Promise<{ status: number; code: string; reason?: string }> {
  const body = (await res.json()) as ErrorBody;
  return {
    status: res.status,
    code: body.error.code,
    ...(body.error.reason ? { reason: body.error.reason } : {}),
  };
}

async function createLease(
  origin: string,
  apiKey: string,
  idem: string,
  body: Record<string, unknown>,
): Promise<Lease> {
  const res = await fetch(`${origin}/v1/leases?waitMs=10000`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "idempotency-key": idem,
    },
    body: JSON.stringify({ ttlMs: 60_000, ...body }),
  });
  if (res.status !== 201 && res.status !== 202) throw new Error(`create ${res.status}: ${await res.text()}`);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 10 && !(status.ready && status.owner); i++) {
    const st = await fetch(`${origin}/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    status = (await st.json()) as LeaseStatus;
  }
  const owner = status.owner?.token;
  if (!status.ready || !owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  return { origin, handle: created.handle, generation: status.generation, owner, apiKey };
}

async function control<T>(lease: Lease, token: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "if-match": formatGenerationEtag(lease.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`control ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

async function op<T>(
  lease: Lease,
  session: string,
  body: Record<string, unknown>,
): Promise<OpReply & { value: T }> {
  const res = await fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}/ops`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session}`,
      "if-match": formatGenerationEtag(lease.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`op ${res.status}: ${await res.text()}`);
  return (await res.json()) as OpReply & { value: T };
}

function leaseFetch(lease: Lease, path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

function upload(lease: Lease, token: string, filename: string, content: Buffer | string): Promise<Response> {
  const contentBase64 = typeof content === "string" ? content : content.toString("base64");
  return leaseFetch(lease, "/uploads", token, {
    method: "POST",
    body: JSON.stringify({ filename, contentBase64 }),
  });
}

async function deleteLease(lease: Lease): Promise<void> {
  const res = await fetch(`${lease.origin}/v1/leases/${enc(lease.handle)}?sync=1`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${lease.apiKey}`, "if-match": formatGenerationEtag(lease.generation) },
  });
  expect(res.status).toBe(200);
}

/** Routes downloads into the lease directory through the fenced CDP gateway, then clicks a download link. */
async function triggerDownload(lease: Lease, session: string, pageUrl: string): Promise<void> {
  const issued = await control<ControlIssueReply>(lease, session, { op: "issue", scope: "cdp_owner" });
  const wsUrl = `${lease.origin.replace(/^http/, "ws")}/v1/leases/${enc(lease.handle)}/cdp/ws`;
  const ws = new WebSocket(wsUrl, {
    headers: { authorization: `Bearer ${issued.grant.token}` },
  } as unknown as string[]);
  try {
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("cdp ws error")), { once: true });
    });
    const reply = new Promise<string>((res) => ws.addEventListener("message", (ev) => res(String(ev.data))));
    ws.send(
      JSON.stringify({
        id: 1,
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allowAndName", downloadPath: "/tmp/ignored", eventsEnabled: true },
      }),
    );
    expect(JSON.parse(await reply)).not.toHaveProperty("error");
  } finally {
    ws.close();
  }
  // The driver wrote and left without returning control: the session reviews and takes it back.
  await op(lease, session, { op: "handoffResume", args: { reviewed: true } });
  await op(lease, session, { op: "goto", args: { url: pageUrl, options: { waitUntil: "load" } } });
  await op(lease, session, { op: "act", args: { step: { op: "click", target: "#dl" } } });
}

async function waitForDownloads(
  lease: Lease,
  token: string,
): Promise<Array<{ filename: string; bytes: number }>> {
  for (let i = 0; i < 100; i++) {
    const res = await leaseFetch(lease, "/downloads", token);
    expect(res.status).toBe(200);
    const { downloads } = (await res.json()) as { downloads: Array<{ filename: string; bytes: number }> };
    const done = downloads.filter((d) => d.bytes === FILE_BYTES.byteLength);
    if (done.length > 0) return done;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("download never landed in the lease directory");
}

describe("remote lease files and encrypted profiles", () => {
  let fixture: http.Server;
  let fixtureOrigin: string;

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      if (req.url === "/file.bin") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="report.bin"',
        });
        res.end(FILE_BYTES);
        return;
      }
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      };
      if (req.url === "/set") headers["set-cookie"] = "sid=abc123; Path=/; Max-Age=3600";
      res.writeHead(200, headers);
      res.end(`<!doctype html><html><head><title>Files</title></head><body>
        <a id="dl" href="/file.bin" download="report.bin">Download</a>
        <script>${req.url === "/set" ? "localStorage.setItem('k', 'v1');" : ""}</script>
      </body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => fixture.close(() => r()));
  });

  const startNode = (profileStore?: EncryptedProfileStore, onControl?: (control: BrowserControl) => void) => {
    const local = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const provider = onControl
      ? new Proxy(local, {
          get(target, key) {
            if (key === "openControl") {
              return async (...args: Parameters<LocalLeaseProvider["openControl"]>) => {
                const control = await target.openControl(...args);
                onControl(control);
                return control;
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : local;
    return startDaemon({
      nodeId: "node-files",
      bootId: `boot-files-${Date.now()}`,
      hostname: "127.0.0.1",
      port: 0,
      customBackend: {
        provider,
        status: (id: string) => provider.getLeaseStatus(id),
        capacity: () => provider.getCapacity("node-files", "boot-files"),
        stopRefill: () => provider.stopRefill(),
        evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
        close: () => provider.close(),
      },
      apiKeys: [
        {
          keyId: "key-a",
          key: API_KEY_A,
          principalId: "tenant-alpha",
          allowLoopbackOrigins: [fixtureOrigin],
        },
        { keyId: "key-b", key: API_KEY_B, principalId: "tenant-beta", allowLoopbackOrigins: [fixtureOrigin] },
      ],
      capacityReaderKeys: [CAP_KEY],
      ...(profileStore ? { profileStore } : {}),
    });
  };
  const egress = () => ({ egress: { allowLoopbackOrigins: [fixtureOrigin] } });

  test("uploads are lease-scoped, bounded, traversal-safe, and removed with the lease; downloads list and stream safely", async () => {
    const daemon = startNode();
    try {
      const lease = await createLease(daemon.origin, API_KEY_A, "files-a", egress());
      const other = await createLease(daemon.origin, API_KEY_B, "files-b", egress());
      const session = (
        await control<ControlAttachReply>(lease, lease.owner, { op: "attach", capability: "full" })
      ).grant.token;

      // Uploads: owner/full token writes a 0600 file under a 0700 per-lease uploads/ dir.
      const payload = Buffer.from("hello upload\n");
      const up = await upload(lease, lease.owner, "notes.txt", payload);
      expect(up.status).toBe(201);
      const receipt = (await up.json()) as {
        uploadId: string;
        filename: string;
        path: string;
        bytes: number;
        sha256: string;
      };
      expect(receipt).toMatchObject({ filename: "notes.txt", bytes: payload.byteLength });
      expect(receipt.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
      expect(readFileSync(receipt.path)).toEqual(payload);
      expect(statSync(receipt.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(receipt.path)).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(dirname(receipt.path))).mode & 0o777).toBe(0o700);

      for (const bad of ["../etc/passwd", "..", "a/b", "a\\b", "x\u0000y", ""]) {
        expect(await errorOf(await upload(lease, session, bad, payload))).toMatchObject({
          status: 400,
          reason: "invalid_filename",
        });
      }
      expect((await upload(lease, session, "x.bin", "not base64!")).status).toBe(400);
      const oversized = await upload(lease, session, "big.bin", Buffer.alloc(10 * 1024 * 1024 + 1));
      expect(await errorOf(oversized)).toMatchObject({ status: 413, code: "payload_too_large" });
      expect(existsSync(join(dirname(receipt.path), "big.bin"))).toBe(false);
      expect((await upload(lease, session, "exact.bin", Buffer.alloc(10 * 1024 * 1024))).status).toBe(201);

      // Per-lease quota: 25 MiB and 16 files in total; replacing a file never double-counts it.
      expect((await upload(lease, session, "exact.bin", Buffer.alloc(10 * 1024 * 1024))).status).toBe(201);
      expect((await upload(lease, session, "second.bin", Buffer.alloc(10 * 1024 * 1024))).status).toBe(201);
      expect(await errorOf(await upload(lease, session, "third.bin", Buffer.alloc(6 * 1024 * 1024)))).toEqual(
        {
          status: 413,
          code: "payload_too_large",
          reason: "lease_upload_quota_exceeded",
        },
      );
      expect(existsSync(join(dirname(receipt.path), "third.bin"))).toBe(false);
      for (let i = 3; i < 16; i++) {
        expect((await upload(lease, session, `small-${i}.txt`, payload)).status).toBe(201);
      }
      expect(await errorOf(await upload(lease, session, "one-too-many.txt", payload))).toMatchObject({
        status: 413,
        reason: "lease_upload_quota_exceeded",
      });
      expect((await upload(lease, session, "small-3.txt", payload)).status).toBe(201);

      // Cross-principal and wrong-scope tokens fail closed with 403.
      expect((await upload(lease, other.owner, "x.txt", payload)).status).toBe(403);
      const observer = await control<ControlIssueReply>(lease, session, {
        op: "issue",
        scope: "cdp_observer",
      });
      expect(await errorOf(await upload(lease, observer.grant.token, "x.txt", payload))).toMatchObject({
        status: 403,
        reason: "insufficient_scope",
      });
      expect((await upload(lease, API_KEY_A, "x.txt", payload)).status).toBe(401);

      // Downloads: captured into the lease dir via the fenced CDP gateway, listed, and streamed as attachments.
      await triggerDownload(lease, session, `${fixtureOrigin}/`);
      const [download] = await waitForDownloads(lease, lease.owner);
      if (!download) throw new Error("no download");
      const listed = (await (await leaseFetch(lease, "/downloads", session)).json()) as {
        downloads: Array<{ filename: string }>;
      };
      expect(listed.downloads.map((d) => d.filename)).not.toContain("uploads");

      const got = await leaseFetch(lease, `/downloads/${enc(download.filename)}`, session);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe("application/octet-stream");
      expect(got.headers.get("content-disposition")).toStartWith("attachment;");
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await got.arrayBuffer())).toEqual(FILE_BYTES);

      for (const bad of [enc("../uploads/notes.txt"), "uploads%2Fnotes.txt", "%E0%A4%A"]) {
        expect((await leaseFetch(lease, `/downloads/${bad}`, session)).status).toBe(400);
      }
      expect((await leaseFetch(lease, "/downloads/uploads", session)).status).toBe(404);
      // Dot segments are normalized away by URL parsing and never reach a file.
      expect((await leaseFetch(lease, "/downloads/%2e%2e", session)).status).toBe(404);
      expect((await leaseFetch(lease, "/downloads/missing.bin", session)).status).toBe(404);
      expect((await leaseFetch(lease, "/downloads", other.owner)).status).toBe(403);
      expect((await leaseFetch(lease, `/downloads/${enc(download.filename)}`, other.owner)).status).toBe(403);
      expect((await leaseFetch(lease, "/downloads", observer.grant.token)).status).toBe(403);

      // Ending the lease removes its uploads and downloads.
      const leaseDir = dirname(dirname(receipt.path));
      await deleteLease(lease);
      expect(existsSync(leaseDir)).toBe(false);
      expect((await leaseFetch(lease, "/downloads", lease.owner)).status).toBeGreaterThanOrEqual(400);
      await deleteLease(other);
    } finally {
      await daemon.close();
    }
  }, 90_000);

  test("profileId save and reload persists cookies and storage per principal and fails closed without a store", async () => {
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    const daemon = startNode(store);
    const bare = startNode();
    try {
      const noStore = await fetch(`${bare.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY_A}`,
          "content-type": "application/json",
          "idempotency-key": "p0",
        },
        body: JSON.stringify({ ttlMs: 60_000, ...egress(), profileId: "acct" }),
      });
      expect(await errorOf(noStore)).toMatchObject({ status: 400, reason: "profile_store_unavailable" });
      const badId = await fetch(`${daemon.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY_A}`,
          "content-type": "application/json",
          "idempotency-key": "p0",
        },
        body: JSON.stringify({ ttlMs: 60_000, ...egress(), profileId: "../x" }),
      });
      expect(await errorOf(badId)).toMatchObject({ status: 400, reason: "invalid_profileId" });

      const first = await createLease(daemon.origin, API_KEY_A, "p1", egress());
      const session = (
        await control<ControlAttachReply>(first, first.owner, { op: "attach", capability: "full" })
      ).grant.token;
      await op(first, session, {
        op: "goto",
        args: { url: `${fixtureOrigin}/set`, options: { waitUntil: "load" } },
      });
      const save = await leaseFetch(first, "/profile/save", session, {
        method: "POST",
        body: JSON.stringify({ profileId: "acct", allowedOrigins: [fixtureOrigin] }),
      });
      expect(save.status).toBe(200);
      const meta = (await save.json()) as EncryptedProfileMetadata;
      expect(meta).toMatchObject({ principalId: "tenant-alpha", profileId: "acct", version: 1 });
      const stale = await leaseFetch(first, "/profile/save", session, {
        method: "POST",
        body: JSON.stringify({ profileId: "acct", allowedOrigins: [fixtureOrigin], expectedVersion: 0 }),
      });
      expect(await errorOf(stale)).toMatchObject({ status: 409, reason: "profile_version_conflict" });
      await deleteLease(first);

      // Another principal cannot load the profile, and saving the same id creates its own.
      const crossLoad = await fetch(`${daemon.origin}/v1/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY_B}`,
          "content-type": "application/json",
          "idempotency-key": "p2",
        },
        body: JSON.stringify({ ttlMs: 60_000, ...egress(), profileId: "acct" }),
      });
      expect(await errorOf(crossLoad)).toMatchObject({ status: 404, reason: "profile_not_found" });
      const beta = await createLease(daemon.origin, API_KEY_B, "p3", egress());
      const betaSession = (
        await control<ControlAttachReply>(beta, beta.owner, { op: "attach", capability: "full" })
      ).grant.token;
      await op(beta, betaSession, {
        op: "goto",
        args: { url: `${fixtureOrigin}/`, options: { waitUntil: "load" } },
      });
      const crossSave = await leaseFetch(beta, "/profile/save", betaSession, {
        method: "POST",
        body: JSON.stringify({ profileId: "acct", allowedOrigins: [fixtureOrigin] }),
      });
      expect(crossSave.status).toBe(200);
      expect(await crossSave.json()).toMatchObject({
        principalId: "tenant-beta",
        profileId: "acct",
        version: 1,
      });
      await deleteLease(beta);

      const second = await createLease(daemon.origin, API_KEY_A, "p4", {
        ...egress(),
        profileId: "acct",
        profileAllowedOrigins: [fixtureOrigin],
      });
      const session2 = (
        await control<ControlAttachReply>(second, second.owner, { op: "attach", capability: "full" })
      ).grant.token;
      await op(second, session2, {
        op: "goto",
        args: { url: `${fixtureOrigin}/check`, options: { waitUntil: "load" } },
      });
      const state = await op<string>(second, session2, {
        op: "controlEvaluateIsolated",
        args: { expression: "document.cookie + '|' + localStorage.getItem('k')" },
      });
      expect(state.value).toBe("sid=abc123|v1");
      await deleteLease(second);
    } finally {
      await Promise.all([daemon.close(), bare.close()]);
    }
  }, 90_000);

  test("a lease deleted during profile restore closes its runtime and control instead of leaking them", async () => {
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    store.save({
      principalId: "tenant-alpha",
      profileId: "race",
      data: {
        cookies: [{ name: "sid", value: "r", domain: "127.0.0.1", path: "/" }],
        origins: [],
        savedAtMs: 1,
      },
      allowedOrigins: [fixtureOrigin],
    });
    let created!: (lease: { handle: string }) => void;
    const leaseKnown = new Promise<{ handle: string }>((r) => {
      created = r;
    });
    let closes = 0;
    let closesAtTeardown = -1;
    let deletion: Promise<number> | undefined;
    const daemon = startNode(store, (control) => {
      const bridge = getGuardedControlBridge(control);
      if (!bridge) throw new Error("no guarded bridge");
      const dispatch = bridge.dispatchGuardedCdp.bind(bridge);
      // Let the restore's CDP call succeed, then start a DELETE before restore returns.
      bridge.dispatchGuardedCdp = (async (method, params, options) => {
        const out = await dispatch(method, params, options);
        if (method === "Network.setCookies") {
          const { handle } = await leaseKnown;
          const statusOf = async () =>
            (await (
              await fetch(`${daemon.origin}/v1/leases/${enc(handle)}`, {
                headers: { authorization: `Bearer ${API_KEY_A}` },
              })
            ).json()) as LeaseStatus;
          const { generation } = await statusOf();
          deletion = fetch(`${daemon.origin}/v1/leases/${enc(handle)}?sync=1`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${API_KEY_A}`, "if-match": formatGenerationEtag(generation) },
          }).then((r) => r.status);
          // Hold the restore open until the DELETE has claimed teardown (and found no runtime to close).
          for (let i = 0; i < 100 && !["revoked", "reaped"].includes((await statusOf()).state); i++) {
            await new Promise((r) => setTimeout(r, 20));
          }
          closesAtTeardown = closes;
        }
        return out;
      }) as typeof bridge.dispatchGuardedCdp;
      const close = control.close.bind(control);
      control.close = async () => {
        closes += 1;
        await close();
      };
    });
    try {
      const res = await fetch(`${daemon.origin}/v1/leases?waitMs=0`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY_A}`,
          "content-type": "application/json",
          "idempotency-key": "race-1",
        },
        body: JSON.stringify({
          ttlMs: 60_000,
          ...egress(),
          profileId: "race",
          profileAllowedOrigins: [fixtureOrigin],
        }),
      });
      const reply = (await res.json()) as CreateReply;
      created({ handle: reply.handle });
      for (let i = 0; i < 200 && !deletion; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await deletion).toBe(200);
      expect(closesAtTeardown).toBeGreaterThanOrEqual(0);
      expect(closes).toBeGreaterThan(closesAtTeardown);
      const st = await fetch(`${daemon.origin}/v1/leases/${enc(reply.handle)}?include=owner`, {
        headers: { authorization: `Bearer ${API_KEY_A}` },
      });
      const status = (await st.json()) as LeaseStatus;
      expect(status.state).toBe("reaped");
      expect(status.ready).toBeUndefined();
      expect(status.owner).toBeUndefined();
    } finally {
      await daemon.close();
    }
  }, 60_000);

  test("FleetRouter forwards uploads, downloads, profile save, and profileId create to the owning node", async () => {
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    const daemon = startNode(store);
    const dir = mkdtempSync(join(tmpdir(), "belljar-files-router-"));
    let router: ChildProcess | undefined;
    try {
      writeFileSync(join(dir, "keys"), `tenant-alpha:key-a:${API_KEY_A}\n`, { mode: 0o600 });
      writeFileSync(join(dir, "cap"), `${CAP_KEY}\n`, { mode: 0o600 });
      const child = spawn(
        process.execPath,
        [
          ROUTER_ENTRY,
          "--port",
          "0",
          "--nodes",
          `node-files=${daemon.origin}`,
          "--api-keys-file",
          join(dir, "keys"),
          "--capacity-key-file",
          join(dir, "cap"),
          "--allow-ephemeral-intents",
          "--allow-ephemeral-secret",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      router = child;
      const routerOrigin = await new Promise<string>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("router did not start")), 15_000);
        createInterface({ input: child.stdout }).on("line", (line) => {
          const parsed = JSON.parse(line) as { event?: string; url?: string };
          if (parsed.event === "router_listening" && parsed.url) {
            clearTimeout(timer);
            res(parsed.url);
          }
        });
      });

      const lease = await createLease(routerOrigin, API_KEY_A, "r1", egress());
      expect(lease.handle).not.toBe("");
      const session = (
        await control<ControlAttachReply>(lease, lease.owner, { op: "attach", capability: "full" })
      ).grant.token;

      const payload = Buffer.alloc(2 * 1024 * 1024, 7);
      const up = await upload(lease, session, "big.bin", payload);
      expect(up.status).toBe(201);
      const receipt = (await up.json()) as { path: string; bytes: number };
      expect(receipt.bytes).toBe(payload.byteLength);
      expect(readFileSync(receipt.path)).toEqual(payload);
      expect((await upload(lease, session, "../x", payload)).status).toBe(400);
      // The router refuses non-grant bearers and oversized declared bodies before reading the upload.
      expect(await errorOf(await upload(lease, API_KEY_A, "x.bin", payload))).toMatchObject({
        status: 401,
        reason: "invalid_or_missing_grant",
      });
      const huge = await leaseFetch(lease, "/uploads", session, {
        method: "POST",
        body: "x".repeat(15 * 1024 * 1024),
      });
      expect(await errorOf(huge)).toMatchObject({ status: 413, reason: "request_body_too_large" });

      await triggerDownload(lease, session, `${fixtureOrigin}/set`);
      const [download] = await waitForDownloads(lease, session);
      if (!download) throw new Error("no download");
      const got = await leaseFetch(lease, `/downloads/${enc(download.filename)}`, session);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-disposition")).toStartWith("attachment;");
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await got.arrayBuffer())).toEqual(FILE_BYTES);
      expect((await leaseFetch(lease, `/downloads/${enc("../uploads/big.bin")}`, session)).status).toBe(400);

      const save = await leaseFetch(lease, "/profile/save", session, {
        method: "POST",
        body: JSON.stringify({ profileId: "routed", allowedOrigins: [fixtureOrigin] }),
      });
      expect(save.status).toBe(200);
      expect(((await save.json()) as EncryptedProfileMetadata).principalId).toBe("tenant-alpha");
      await deleteLease(lease);

      const restored = await createLease(routerOrigin, API_KEY_A, "r2", {
        ...egress(),
        profileId: "routed",
        profileAllowedOrigins: [fixtureOrigin],
      });
      const session2 = (
        await control<ControlAttachReply>(restored, restored.owner, { op: "attach", capability: "full" })
      ).grant.token;
      await op(restored, session2, {
        op: "goto",
        args: { url: `${fixtureOrigin}/check`, options: { waitUntil: "load" } },
      });
      const cookie = await op<string>(restored, session2, {
        op: "controlEvaluateIsolated",
        args: { expression: "document.cookie" },
      });
      expect(cookie.value).toBe("sid=abc123");
      await deleteLease(restored);
    } finally {
      router?.kill("SIGTERM");
      if (router && router.exitCode === null) await once(router, "exit");
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
