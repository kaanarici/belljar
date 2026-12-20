// SPDX-License-Identifier: Apache-2.0
// Persistence across leases and daemons, real Chrome: a daemon and a FleetRouter share one S3 bucket (an
// in-process SigV4-verifying emulator). A persistent workspace mounts into fresh sessions' <input type=file>,
// and a downloaded PDF stays readable after session.close() and after the daemon is shut down.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type ArtifactStore,
  S3ArtifactStore,
  type S3Method,
  sha256Hex,
  signS3Request,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { type BelljarBrowser, createBrowser, RemoteHttpError, RemoteLeaseProvider } from "@belljar/sdk";

const KEY_A = "belljar_sk_phase1a_tenant_a_0123456789abcd";
const KEY_B = "belljar_sk_phase1a_tenant_b_0123456789abcd";
const SERVICE_TOKEN = "belljar_rt_phase1a_router_service_0123456789";
const CAP_KEY = "belljar_cap_phase1a_capacity_0123456789abcd";
const BUCKET = "belljar-phase1a";
const S3_SECRET = "phase1a-secret/key+value";
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const RESUME = Buffer.from("Ada Lovelace\nAnalytical Engine programmer\n".repeat(50));
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

function descendantPids(root = process.pid): number[] {
  const children = new Map<number, number[]>();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n")) {
    const [pid, ppid, comm] = line.trim().split(/\s+/);
    if (pid && ppid && comm !== "ps")
      children.set(Number(ppid), [...(children.get(Number(ppid)) ?? []), Number(pid)]);
  }
  const out: number[] = [];
  const stack = [root];
  while (stack.length > 0) {
    for (const child of children.get(stack.pop() ?? 0) ?? []) {
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Path-style S3 that re-signs every request with the shared secret and refuses any mismatch. */
function startS3(): { server: ReturnType<typeof Bun.serve>; endpoint: string; requests: () => number } {
  const objects = new Map<
    string,
    { body: Uint8Array<ArrayBuffer>; meta: Record<string, string>; etag: string; at: Date }
  >();
  let requests = 0;
  const xml = (status: number, code: string) =>
    new Response(`<Error><Code>${code}</Code></Error>`, { status });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests++;
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const auth =
        /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=/.exec(
          req.headers.get("authorization") ?? "",
        );
      const amzDate = req.headers.get("x-amz-date") ?? "";
      if (!auth || sha256Hex(body) !== req.headers.get("x-amz-content-sha256"))
        return xml(403, "AccessDenied");
      const skip = new Set(["host", "x-amz-date", "x-amz-content-sha256"]);
      const headers: Record<string, string> = {};
      for (const name of (auth[4] ?? "").split(";"))
        if (!skip.has(name)) headers[name] = req.headers.get(name) ?? "";
      const now = new Date(
        amzDate.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
      );
      const expected = signS3Request({
        method: req.method as S3Method,
        url,
        region: auth[3] ?? "",
        credentials: { accessKeyId: auth[1] ?? "", secretAccessKey: S3_SECRET },
        headers,
        payloadHash: sha256Hex(body),
        now,
      });
      if (expected.authorization !== req.headers.get("authorization"))
        return xml(403, "SignatureDoesNotMatch");
      const [, bucket, ...rest] = url.pathname.split("/");
      if (bucket !== BUCKET) return xml(404, "NoSuchBucket");
      const key = rest.map(decodeURIComponent).join("/");
      if (req.method === "GET" && key === "") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((k) => {
            const o = objects.get(k);
            return `<Contents><Key>${k}</Key><LastModified>${o?.at.toISOString()}</LastModified><ETag>&quot;${o?.etag}&quot;</ETag><Size>${o?.body.byteLength}</Size></Contents>`;
          });
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`,
        );
      }
      const found = objects.get(key);
      if (req.method === "PUT") {
        const etag = createHash("md5").update(body).digest("hex");
        const meta: Record<string, string> = {};
        for (const [name, value] of req.headers) {
          if (name === "content-type" || name.startsWith("x-amz-meta-")) meta[name] = value;
        }
        objects.set(key, { body, meta, etag, at: new Date() });
        return new Response(null, { headers: { etag: `"${etag}"` } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!found) return xml(404, "NoSuchKey");
      return new Response(req.method === "HEAD" ? null : found.body, {
        headers: {
          etag: `"${found.etag}"`,
          ...found.meta,
          "content-length": String(found.body.byteLength),
          "last-modified": found.at.toUTCString(),
        },
      });
    },
  });
  return { server, endpoint: `http://127.0.0.1:${server.port}`, requests: () => requests };
}

describe("Phase 1A persistence: workspaces and post-close downloads (real Chrome, router, S3)", () => {
  const baseline = new Set<number>();
  const submitted = new Map<string, string>();
  let site: ReturnType<typeof Bun.serve>;
  let origin = "";
  let s3: ReturnType<typeof startS3>;
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let browser: BelljarBrowser;
  const store = (): ArtifactStore =>
    new S3ArtifactStore({
      bucket: BUCKET,
      region: "auto",
      accessKeyId: "AKIDPHASE1A",
      secretAccessKey: S3_SECRET,
      endpoint: s3.endpoint,
      allowLoopbackHttp: true,
      prefix: "belljar/",
    });

  beforeAll(async () => {
    for (const pid of descendantPids()) baseline.add(pid);
    s3 = startS3();
    site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/invoice.pdf")
          return new Response(PDF, { headers: { "content-type": "application/pdf" } });
        if (url.pathname === "/receive") {
          submitted.set(url.searchParams.get("name") ?? "", sha(new Uint8Array(await req.arrayBuffer())));
          return new Response("received");
        }
        return new Response(
          `<title>Apply</title><input id="f" type="file" aria-label="Resume" />
          <button id="send" type="button">Send</button><p id="status">idle</p>
          <script>document.getElementById("send").addEventListener("click", async () => {
            const file = document.getElementById("f").files[0];
            const res = await fetch("/receive?name=" + encodeURIComponent(file.name), { method: "POST", body: file });
            document.getElementById("status").textContent = await res.text();
          });</script>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    origin = `http://127.0.0.1:${site.port}`;
    daemon = startDaemon({
      nodeId: "node-phase1a",
      hostname: "127.0.0.1",
      port: 0,
      localProviderOptions: { warmPoolSize: 0, maxConcurrent: 1 },
      apiKeys: [
        { keyId: "direct", key: "belljar_sk_phase1a_direct_unused_0123456789", principalId: "direct" },
      ],
      routerServiceTokens: [
        { tokenId: "router", token: SERVICE_TOKEN, capabilityCeiling: "full", allowAnyLoopback: true },
      ],
      capacityReaderKeys: [CAP_KEY],
      artifactStore: store(),
    });
    router = createFleetRouterServer({
      nodes: [{ nodeId: "node-phase1a", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: { activeKid: "k1", keys: { k1: "phase1a-route-handle-signing-secret-material" } },
      intentsDbPath: ":memory:",
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "a" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "b" },
      ],
      nodeServiceToken: SERVICE_TOKEN,
      pollIntervalMs: 60_000,
      artifactStore: store(),
    });
    await router.router.pool.pollAllNow();
    browser = createBrowser({ endpoint: router.origin, apiKey: KEY_A });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    await router?.close();
    await daemon?.close();
    site?.stop(true);
    s3?.server.stop(true);
    const leaked = await until(
      async () => descendantPids().filter((pid) => !baseline.has(pid)),
      (pids) => pids.length === 0,
      "leaked child processes",
    );
    expect(leaked).toEqual([]);
  }, 30_000);

  test("a workspace file mounts into a real <input type=file> in two fresh sessions", async () => {
    const workspace = browser.workspace("job-hunt");
    expect(await workspace.put("resume.txt", RESUME)).toMatchObject({
      filename: "resume.txt",
      sha256: sha(RESUME),
    });

    const first = await browser.open({ allow: [origin], ttlMs: 60_000, workspaceId: "job-hunt" });
    const mounted = await browser.listLeaseUploads(first.lease.leaseId);
    expect(mounted.map((f) => [f.filename, f.bytes])).toEqual([["resume.txt", RESUME.byteLength]]);
    await first.goto(`${origin}/apply`);
    await first.act(
      { op: "upload", target: "#f", files: [mounted[0]?.path ?? ""] },
      { throwOnRefusal: true },
    );
    await first.act({ op: "click", target: "#send" });
    await until(
      async () => submitted.get("resume.txt"),
      (v) => v !== undefined,
      "submitted resume",
    );
    expect(submitted.get("resume.txt")).toBe(sha(RESUME));
    await first.close();

    const second = await browser.open({ allow: [origin], ttlMs: 60_000, workspaceId: "job-hunt" });
    const again = await browser.listLeaseUploads(second.lease.leaseId);
    expect(again.map((f) => f.filename)).toEqual(["resume.txt"]);
    await second.close();

    const other = createBrowser({ endpoint: router.origin, apiKey: KEY_B });
    expect(await other.workspace("job-hunt").list()).toEqual([]);
    await other.close();
    expect(await workspace.destroy()).toEqual({ deletedFiles: 1 });
    expect(await workspace.list()).toEqual([]);
  }, 120_000);

  test("a downloaded PDF survives session.close() and then the daemon's shutdown", async () => {
    const session = await browser.open({
      allow: [origin],
      enableDownloads: true,
      enablePdfViewer: false,
      ttlMs: 60_000,
    });
    const nav = await session.goto(`${origin}/invoice.pdf`, {
      waitUntil: "load",
      timeoutMs: 15_000,
      throwOnRefusal: false,
    });
    expect(nav.receipt.outcome).toBe("source_blocked");
    await until(
      () => session.listDownloads(),
      (d) => d.length === 1,
      "one PDF download",
    );
    const { leaseId } = session.lease;
    const handle = (browser.provider as RemoteLeaseProvider).getHandleForLease(leaseId) ?? "";
    expect(browser.provider).toBeInstanceOf(RemoteLeaseProvider);
    await session.close();

    const check = async () => {
      const listed = await browser.listLeaseDownloads(leaseId);
      expect(listed).toMatchObject([
        { suggestedFilename: "invoice.pdf", sha256: sha(PDF), bytes: PDF.byteLength },
      ]);
      const file = await browser.downloadLeaseArtifact(leaseId, "invoice.pdf");
      expect(file.sha256).toBe(sha(PDF));
      expect(Buffer.from(file.data ?? new Uint8Array())).toEqual(PDF);
    };
    await check();

    await daemon.close();
    expect((await fetch(`${daemon.origin}/v1/health`).catch(() => null))?.ok ?? false).toBe(false);
    const before = s3.requests();
    await check();
    expect(s3.requests()).toBeGreaterThan(before);

    const other = createBrowser({ endpoint: router.origin, apiKey: KEY_B });
    for (const read of [
      () => other.listLeaseDownloads(handle),
      () => other.downloadLeaseArtifact(handle, "invoice.pdf"),
    ]) {
      const error = await read().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteHttpError);
      expect((error as RemoteHttpError).status).toBe(404);
    }
    await other.close();
  }, 120_000);
});
