// SPDX-License-Identifier: Apache-2.0
// Phase 1B end-to-end audit log + SIEM webhook + BYO S3 export + offline CLI verify (real Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "@belljar/cli";
import {
  type ArtifactStore,
  S3ArtifactStore,
  type S3Method,
  sha256Hex,
  signS3Request,
  verifyWebhookSignature,
} from "@belljar/contracts";
import {
  type AuditEvent,
  AuditService,
  auditExportManifestKey,
  SiemWebhookDispatcher,
  SqliteAuditStore,
  verifyAuditChain,
  verifyAuditExportArchive,
} from "@belljar/contracts/audit";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer } from "@belljar/fleet";
import { createBrowser, RemoteHttpError } from "@belljar/sdk";

const KEY_A = "belljar_sk_phase1b_tenant_a_0123456789abcd";
const KEY_B = "belljar_sk_phase1b_tenant_b_0123456789abcd";
const ADMIN_TOKEN = "belljar_adm_phase1b_admin_0123456789abcdef";
const SERVICE_TOKEN = "belljar_rt_phase1b_router_service_0123456789";
const CAP_KEY = "belljar_cap_phase1b_capacity_0123456789abcd";
const SIEM_SECRET = "siem-webhook-signing-secret-phase1b-0123456789";
const BUCKET = "belljar-phase1b";
const S3_SECRET = "phase1b-secret/key+value";
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

function descendantPids(root = process.pid): number[] {
  const children = new Map<number, number[]>();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n")) {
    const [pid, ppid, comm] = line.trim().split(/\s+/);
    if (pid && ppid && comm !== "ps") {
      children.set(Number(ppid), [...(children.get(Number(ppid)) ?? []), Number(pid)]);
    }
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

function startS3(): {
  server: ReturnType<typeof Bun.serve>;
  endpoint: string;
  objects: Map<string, Uint8Array<ArrayBuffer>>;
} {
  const stored = new Map<
    string,
    { body: Uint8Array<ArrayBuffer>; meta: Record<string, string>; etag: string; at: Date }
  >();
  const rawObjects = new Map<string, Uint8Array<ArrayBuffer>>();
  const xml = (status: number, code: string) =>
    new Response(`<Error><Code>${code}</Code></Error>`, { status });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const auth =
        /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=/.exec(
          req.headers.get("authorization") ?? "",
        );
      const amzDate = req.headers.get("x-amz-date") ?? "";
      if (!auth || sha256Hex(body) !== req.headers.get("x-amz-content-sha256")) {
        return xml(403, "AccessDenied");
      }
      const skip = new Set(["host", "x-amz-date", "x-amz-content-sha256"]);
      const headers: Record<string, string> = {};
      for (const name of (auth[4] ?? "").split(";")) {
        if (!skip.has(name)) headers[name] = req.headers.get(name) ?? "";
      }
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
      if (expected.authorization !== req.headers.get("authorization")) {
        return xml(403, "SignatureDoesNotMatch");
      }
      const [, bucket, ...rest] = url.pathname.split("/");
      if (bucket !== BUCKET) return xml(404, "NoSuchBucket");
      const key = rest.map(decodeURIComponent).join("/");
      if (req.method === "GET" && key === "") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...stored.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((k) => {
            const o = stored.get(k);
            return `<Contents><Key>${k}</Key><LastModified>${o?.at.toISOString()}</LastModified><ETag>&quot;${o?.etag}&quot;</ETag><Size>${o?.body.byteLength}</Size></Contents>`;
          });
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`,
        );
      }
      const found = stored.get(key);
      if (req.method === "PUT") {
        const etag = createHash("md5").update(body).digest("hex");
        const meta: Record<string, string> = {};
        for (const [name, value] of req.headers) {
          if (name === "content-type" || name.startsWith("x-amz-meta-")) meta[name] = value;
        }
        stored.set(key, { body, meta, etag, at: new Date() });
        rawObjects.set(key, body);
        return new Response(null, { headers: { etag: `"${etag}"` } });
      }
      if (req.method === "DELETE") {
        stored.delete(key);
        rawObjects.delete(key);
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
  return { server, endpoint: `http://127.0.0.1:${server.port}`, objects: rawObjects };
}

async function captureConsole(
  fn: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    const code = await fn();
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("Phase 1B end-to-end: real Chrome audit lifecycle, BYO S3 export, SIEM push & CLI verify", () => {
  const baseline = new Set<number>();
  const siemReceived: { events: AuditEvent[]; signatureValid: boolean }[] = [];
  let tmpDir = "";
  let s3: ReturnType<typeof startS3>;
  let siemServer: ReturnType<typeof Bun.serve>;
  let allowedSite: ReturnType<typeof Bun.serve>;
  let blockedSite: ReturnType<typeof Bun.serve>;
  let allowedOrigin = "";
  let blockedOrigin = "";
  let daemonAudit: AuditService;
  let daemon: ReturnType<typeof startDaemon>;
  let router: ReturnType<typeof createFleetRouterServer>;
  let artifactStore: ArtifactStore;

  beforeAll(async () => {
    for (const pid of descendantPids()) baseline.add(pid);
    tmpDir = mkdtempSync(join(tmpdir(), "belljar-p1b-e2e-"));
    s3 = startS3();
    artifactStore = new S3ArtifactStore({
      bucket: BUCKET,
      region: "auto",
      accessKeyId: "AKIDPHASE1B",
      secretAccessKey: S3_SECRET,
      endpoint: s3.endpoint,
      allowLoopbackHttp: true,
      prefix: "belljar/",
    });
    siemServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        const sig = req.headers.get("x-belljar-signature-256");
        const parsed = JSON.parse(raw) as { events: AuditEvent[] };
        siemReceived.push({
          events: parsed.events,
          signatureValid: verifyWebhookSignature(raw, sig, SIEM_SECRET),
        });
        return new Response("ok", { status: 202 });
      },
    });
    allowedSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/report.pdf") {
          return new Response(PDF, { headers: { "content-type": "application/pdf" } });
        }
        return new Response(
          `<!doctype html><title>Audit E2E</title><a href="/report.pdf" download="report.pdf">DL</a>` +
            `<script>fetch("${blockedOrigin}/leak").catch(() => {});</script>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    blockedSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("should-be-blocked"),
    });
    allowedOrigin = `http://127.0.0.1:${allowedSite.port}`;
    blockedOrigin = `http://127.0.0.1:${blockedSite.port}`;

    const siem = new SiemWebhookDispatcher({
      nodeId: "node-p1b",
      url: `http://127.0.0.1:${siemServer.port}/siem`,
      secret: SIEM_SECRET,
      allowLoopback: true,
      batchSize: 5,
      flushIntervalMs: 100,
    });
    expect(await siem.validate()).toBe(true);
    daemonAudit = new AuditService({
      nodeId: "node-p1b",
      store: new SqliteAuditStore(join(tmpDir, "daemon-audit.sqlite")),
      ownsStore: true,
      artifactStore,
      siem,
    });

    daemon = startDaemon({
      nodeId: "node-p1b",
      hostname: "127.0.0.1",
      port: 0,
      adminTokens: [ADMIN_TOKEN],
      capacityReaderKeys: [CAP_KEY],
      routerServiceTokens: [{ tokenId: "rt1", token: SERVICE_TOKEN }],
      artifactStore,
      auditService: daemonAudit,
      allowLoopbackWebhooks: true,
      apiKeys: [
        {
          keyId: "ka",
          key: KEY_A,
          principalId: "tenant-a",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowLoopbackOrigins: [allowedOrigin],
        },
        {
          keyId: "kb",
          key: KEY_B,
          principalId: "tenant-b",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowLoopbackOrigins: [allowedOrigin],
        },
      ],
    });

    router = createFleetRouterServer({
      nodes: [{ nodeId: "node-p1b", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: { activeKid: "k1", keys: { k1: "phase1b-e2e-router-signing-secret-material" } },
      intentsDbPath: ":memory:",
      adminTokens: [ADMIN_TOKEN],
      nodeServiceToken: SERVICE_TOKEN,
      artifactStore,
      allowLoopbackWebhooks: true,
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "ka" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "kb" },
      ],
    });
    await router.router.pool.pollAllNow();
  }, 30_000);

  afterAll(async () => {
    await router?.close();
    await daemon?.close();
    await daemonAudit?.close();
    allowedSite?.stop(true);
    blockedSite?.stop(true);
    siemServer?.stop(true);
    s3?.server.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 150));
    const leaked = descendantPids().filter((pid) => !baseline.has(pid));
    expect(leaked).toEqual([]);
  });

  test("records real-Chrome egress block + download + workspace, exports to S3, verifies offline via CLI, and delivers signed SIEM batches", async () => {
    const browserA = createBrowser({
      endpoint: daemon.origin,
      apiKey: KEY_A,
      adminToken: ADMIN_TOKEN,
    });
    const browserB = createBrowser({
      endpoint: daemon.origin,
      apiKey: KEY_B,
    });

    try {
      // 1. Workspace upload -> emits workspace.put
      await browserA.workspace("audit-ws").put("note.txt", new TextEncoder().encode("hello"));

      // 2. Real Chrome session: hits allowed page which attempts a blocked fetch, then downloads a PDF
      const session = await browserA.open({
        allow: [allowedOrigin],
        enableDownloads: true,
        enablePdfViewer: false,
        ttlMs: 60_000,
      });
      await session.goto(allowedOrigin);
      await new Promise((r) => setTimeout(r, 300));
      await session
        .goto(`${allowedOrigin}/report.pdf`, { waitUntil: "load", timeoutMs: 15_000, throwOnRefusal: false })
        .catch(() => {});
      let downloads = await session.listDownloads();
      for (let i = 0; i < 40 && downloads.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        downloads = await session.listDownloads();
      }
      expect(downloads.length).toBeGreaterThanOrEqual(1);
      const firstDl = downloads[0];
      if (firstDl) {
        const file = await browserA.downloadLeaseArtifact(session.lease.leaseId, firstDl.filename);
        expect(file.data?.byteLength).toBe(PDF.byteLength);
      }
      await session.close();

      await daemonAudit.flush();

      // 3. Tenant-scoped query via SDK: tenant A sees its events; tenant B sees none; cross-tenant filter fails 403
      const pageA = await browserA.listAuditEvents({ limit: 100 });
      const typesA = new Set(pageA.events.map((e) => e.event));
      expect(typesA.has("workspace.put")).toBe(true);
      expect(typesA.has("lease.created")).toBe(true);
      expect(typesA.has("file.downloaded")).toBe(true);
      expect(typesA.has("egress.blocked")).toBe(true);
      expect(typesA.has("lease.ended")).toBe(true);
      expect(pageA.events.every((e) => e.principalId === "tenant-a")).toBe(true);

      const pageB = await browserB.listAuditEvents({ limit: 100 });
      expect(pageB.events).toEqual([]);

      let foreignErr: unknown;
      try {
        await browserB.listAuditEvents({ principalId: "tenant-a" });
      } catch (e) {
        foreignErr = e;
      }
      expect(foreignErr).toBeInstanceOf(RemoteHttpError);
      expect((foreignErr as RemoteHttpError).status).toBe(403);

      // 4. Admin export via SDK -> writes .jsonl.gz + .manifest.json to S3 (SigV4 verified)
      const exported = await browserA.exportAuditLogs({ adminToken: ADMIN_TOKEN });
      expect(exported.exported).toBe(true);
      expect(exported.count).toBeGreaterThanOrEqual(5);
      if (!exported.exported) return;
      const { manifest } = exported;

      const archiveObj = await artifactStore.get(manifest.archiveKey);
      const manifestKey = auditExportManifestKey(
        manifest.exportedAtMs,
        manifest.nodeId,
        manifest.fromSeq,
        manifest.toSeq,
        manifest.lastHash,
      );
      const manifestObj = await artifactStore.get(manifestKey);
      expect(archiveObj).not.toBeNull();
      expect(manifestObj).not.toBeNull();
      if (!archiveObj || !manifestObj) return;

      // 5. Verify archive cryptographically via SDK helper AND offline CLI `belljar audit verify`
      const check = verifyAuditExportArchive(archiveObj.body, manifest);
      expect(check.ok).toBe(true);

      const archivePath = join(tmpDir, "export.jsonl.gz");
      const manifestPath = join(tmpDir, "export.manifest.json");
      writeFileSync(archivePath, archiveObj.body);
      writeFileSync(manifestPath, manifestObj.body);

      const okCli = await captureConsole(() =>
        runCli(["audit", "verify", archivePath, "--manifest", manifestPath, "--json"]),
      );
      expect(okCli.code).toBe(0);
      expect(JSON.parse(okCli.out)).toMatchObject({ ok: true, count: manifest.count });

      // Flip 1 byte in archive -> offline CLI MUST exit 1!
      const tampered = new Uint8Array(archiveObj.body);
      tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
      const tamperedPath = join(tmpDir, "tampered.jsonl.gz");
      writeFileSync(tamperedPath, tampered);
      const badCli = await captureConsole(() =>
        runCli(["audit", "verify", tamperedPath, "--manifest", manifestPath, "--json"]),
      );
      expect(badCli.code).toBe(1);
      expect(JSON.parse(badCli.out)).toMatchObject({ ok: false });

      // 6. Verify FleetRouter `/v1/audit` + `/v1/audit/export` too
      const routerBrowser = createBrowser({
        endpoint: router.origin,
        apiKey: KEY_A,
        adminToken: ADMIN_TOKEN,
      });
      await routerBrowser.workspace("fleet-ws").put("f.txt", new TextEncoder().encode("fleet"));
      await router.router.auditService.flush();
      const routerPage = await routerBrowser.listAuditEvents({ event: "workspace.put" });
      expect(routerPage.events.length).toBeGreaterThanOrEqual(1);
      expect(verifyAuditChain(routerPage.events, { requireContiguous: false }).ok).toBe(true);
      const routerExport = await routerBrowser.exportAuditLogs({ adminToken: ADMIN_TOKEN });
      expect(routerExport.exported).toBe(true);
      await routerBrowser.close();

      // 7. Verify signed SIEM webhook batches delivered with valid HMAC-SHA256
      await daemonAudit.flush();
      expect(siemReceived.length).toBeGreaterThan(0);
      expect(siemReceived.every((b) => b.signatureValid)).toBe(true);
      const siemTypes = new Set(siemReceived.flatMap((b) => b.events.map((e) => e.event)));
      expect(siemTypes.has("lease.created")).toBe(true);
      expect(siemTypes.has("egress.blocked")).toBe(true);
      expect(siemTypes.has("audit.exported")).toBe(true);
    } finally {
      await browserA.close();
      await browserB.close();
    }
  }, 45_000);
});
