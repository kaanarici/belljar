// SPDX-License-Identifier: Apache-2.0
// Phase 1C end-to-end (real Chrome, FleetRouter, Daemon, S3 EncryptedProfileStore, encrypted SqliteControlStore):
// 1. Real Chrome logs into a cookie-gated app, records screencast -> `recording.ready` webhook on FleetRouter,
//    and saves an encrypted profile into shared S3 ArtifactStore.
// 2. After closing Chrome, an authenticated graduated-read plan bound to that profileId runs through FleetRouter
//    with ZERO browser launched, survives FleetRouter restart, quarantines on 401 session expiry, and keeps
//    quarantine across restart.
// 3. Failing webhook enters DLQ, survives restart, and delivers when retried via SDK after receiver recovers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactStore,
  S3ArtifactStore,
  type S3Method,
  sha256Hex,
  signS3Request,
  verifyWebhookSignature,
  type WebhookPayload,
} from "@belljar/contracts";
import { SqliteControlStore } from "@belljar/contracts/control-store";
import { startDaemon } from "@belljar/daemon";
import { createFleetRouterServer, type FleetRouterServer } from "@belljar/fleet";
import { EncryptedProfileStore, generateProfileMasterKey, qualifyGraduatedRead } from "@belljar/runtime";
import { createBrowser, type RemoteLeaseProvider } from "@belljar/sdk";

const KEY_A = "belljar_sk_phase1c_tenant_a_0123456789abcd";
const KEY_B = "belljar_sk_phase1c_tenant_b_0123456789abcd";
const SERVICE_TOKEN = "belljar_rt_phase1c_router_service_0123456789";
const CAP_KEY = "belljar_cap_phase1c_capacity_0123456789abcd";
const BUCKET = "belljar-phase1c";
const S3_SECRET = "phase1c-secret/key+value";
const SESSION_COOKIE = "p1c_live_session_secret_9876543210";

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

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

function startS3(): { server: ReturnType<typeof Bun.serve>; endpoint: string } {
  const objects = new Map<
    string,
    { body: Uint8Array<ArrayBuffer>; meta: Record<string, string>; etag: string; at: Date }
  >();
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
        if (req.headers.get("if-none-match") === "*" && found) return xml(412, "PreconditionFailed");
        const ifMatch = req.headers.get("if-match");
        if (ifMatch && (!found || ifMatch !== `"${found.etag}"`)) return xml(412, "PreconditionFailed");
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
  return { server, endpoint: `http://127.0.0.1:${server.port}` };
}

describe("Phase 1C end-to-end: durable ControlStore, recording.ready webhook, DLQ retry & authenticated graduated reads (real Chrome)", () => {
  const baseline = new Set<number>();
  let tmpDir = "";
  let s3: ReturnType<typeof startS3>;
  let appSite: ReturnType<typeof Bun.serve>;
  let appOrigin = "";
  let sessionValid = true;
  let webhookStatus = 200;
  let webhookSecret = "";
  const delivered: Array<{ payload: WebhookPayload; valid: boolean }> = [];
  let webhookSink: ReturnType<typeof Bun.serve>;
  let controlDbPath = "";
  let controlEncKey: Buffer;
  let artifactStore: ArtifactStore;
  let profileStore: EncryptedProfileStore;
  let daemon: ReturnType<typeof startDaemon>;
  let activeRouter: FleetRouterServer | undefined;

  const bootRouter = async (): Promise<{ router: FleetRouterServer; store: SqliteControlStore }> => {
    const store = new SqliteControlStore(controlDbPath, { encryptionKey: controlEncKey });
    const router = createFleetRouterServer({
      nodes: [{ nodeId: "node-p1c", origin: daemon.origin, capacityKey: CAP_KEY }],
      keyring: { activeKid: "k1", keys: { k1: "phase1c-e2e-router-signing-secret-material" } },
      intentsDbPath: ":memory:",
      nodeServiceToken: SERVICE_TOKEN,
      artifactStore,
      controlStore: store,
      allowLoopbackWebhooks: true,
      allowLoopbackGraduatedReads: true,
      maxAttempts: 2,
      retryBackoffMs: 25,
      dlqPollIntervalMs: 30,
      webhookPolicy: () => ({ allowPublicInternet: false, allowAnyLoopback: true }),
      authTokens: [
        { key: KEY_A, tenantId: "tenant-a", keyId: "ka" },
        { key: KEY_B, tenantId: "tenant-b", keyId: "kb" },
      ],
    });
    await router.router.pool.pollAllNow();
    await router.router.ready();
    activeRouter = router;
    return { router, store };
  };

  beforeAll(async () => {
    for (const pid of descendantPids()) baseline.add(pid);
    tmpDir = mkdtempSync(join(tmpdir(), "belljar-p1c-e2e-"));
    controlDbPath = join(tmpDir, "fleet-control.sqlite");
    controlEncKey = randomBytes(32);
    s3 = startS3();
    artifactStore = new S3ArtifactStore({
      bucket: BUCKET,
      region: "auto",
      accessKeyId: "AKIDPHASE1C",
      secretAccessKey: S3_SECRET,
      endpoint: s3.endpoint,
      allowLoopbackHttp: true,
      prefix: "belljar/",
    });
    profileStore = new EncryptedProfileStore({
      masterKey: generateProfileMasterKey(),
      artifactStore,
    });
    appSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/login") {
          return new Response(
            "<!doctype html><title>Logged In</title><main style='padding:40px;font-size:32px'>Welcome</main>",
            {
              headers: {
                "content-type": "text/html",
                "set-cookie": `sid=${SESSION_COOKIE}; Path=/; HttpOnly`,
              },
            },
          );
        }
        if (url.pathname === "/api/orders") {
          const cookie = req.headers.get("cookie") ?? "";
          if (!sessionValid || !cookie.includes(`sid=${SESSION_COOKIE}`)) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          return Response.json({
            ok: true,
            account: "acme",
            orders: [{ id: url.searchParams.get("id") ?? "ord-1", status: "paid" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    appOrigin = `http://127.0.0.1:${appSite.port}`;

    webhookSink = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        if (webhookStatus >= 400) return new Response("unavailable", { status: webhookStatus });
        const sig = req.headers.get("x-belljar-signature-256");
        delivered.push({
          payload: JSON.parse(raw) as WebhookPayload,
          valid: verifyWebhookSignature(raw, sig, webhookSecret),
        });
        return new Response("ok", { status: 200 });
      },
    });

    daemon = startDaemon({
      nodeId: "node-p1c",
      hostname: "127.0.0.1",
      port: 0,
      capacityReaderKeys: [CAP_KEY],
      routerServiceTokens: [
        { tokenId: "rt1", token: SERVICE_TOKEN, capabilityCeiling: "full", allowAnyLoopback: true },
      ],
      artifactStore,
      profileStore,
      allowLoopbackWebhooks: true,
      allowLoopbackGraduatedReads: true,
      apiKeys: [
        {
          keyId: "ka",
          key: KEY_A,
          principalId: "tenant-a",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowLoopbackOrigins: [appOrigin],
        },
        {
          keyId: "kb",
          key: KEY_B,
          principalId: "tenant-b",
          capabilityCeiling: "full",
          allowPublicInternet: false,
          allowLoopbackOrigins: [appOrigin],
        },
      ],
    });
  }, 30_000);

  afterAll(async () => {
    await activeRouter?.close();
    await daemon?.close();
    appSite?.stop(true);
    webhookSink?.stop(true);
    s3?.server.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
    const leaked = await until(
      async () => descendantPids().filter((pid) => !baseline.has(pid)),
      (pids) => pids.length === 0,
      "leaked child processes",
    );
    expect(leaked).toEqual([]);
  }, 30_000);

  test("records Chrome login profile + recording.ready webhook, executes profile-authenticated graduated read across router restarts, and retries DLQ", async () => {
    // --- Boot Router 1 ---
    const r1 = await bootRouter();
    let r2: { router: FleetRouterServer; store: SqliteControlStore } | undefined;
    let r3: { router: FleetRouterServer; store: SqliteControlStore } | undefined;
    try {
      const browser1 = createBrowser({ endpoint: r1.router.origin, apiKey: KEY_A });

      // 1. Register durable webhook for recording.ready + lease.created
      const reg = await browser1.registerWebhook({
        url: `http://127.0.0.1:${webhookSink.port}/hook`,
        events: ["lease.created", "recording.ready"],
      });
      webhookSecret = reg.secret;

      // 2. Open real Chrome session through FleetRouter, log in (sets HttpOnly cookie), record screencast, save profile to S3!
      const session = await browser1.open({ allow: [appOrigin], ttlMs: 60_000 });
      await session.startRecording();
      await session.goto(`${appOrigin}/login`);
      await new Promise((r) => setTimeout(r, 250));
      const rec = await session.stopRecording();
      expect(rec.frameCount).toBeGreaterThan(0);

      // Save authenticated session into S3-backed EncryptedProfileStore via FleetRouter -> Daemon
      const handle =
        (browser1.provider as RemoteLeaseProvider).getHandleForLease(session.lease.leaseId) ?? "";
      const statusRes = await fetch(`${r1.router.origin}/v1/leases/${handle}?include=owner`, {
        headers: { authorization: `Bearer ${KEY_A}` },
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { owner?: { token: string } };
      const ownerToken = statusJson.owner?.token ?? "";
      expect(ownerToken.length).toBeGreaterThan(0);
      const saveRes = await fetch(`${r1.router.origin}/v1/leases/${handle}/profile/save`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ profileId: "acme-acct", allowedOrigins: [appOrigin] }),
      });
      expect(saveRes.status).toBe(200);
      expect(await saveRes.json()).toMatchObject({ profileId: "acme-acct", version: 1 });
      await session.close();

      // Verify signed `recording.ready` webhook arrived from FleetRouter!
      await until(
        async () => delivered.filter((d) => d.payload.event === "recording.ready"),
        (hits) => hits.length >= 1,
        "recording.ready webhook",
      );
      expect(delivered.every((d) => d.valid)).toBe(true);

      // 3. Qualify & register an AUTHENTICATED graduated read bound to `acme-acct`
      const qualified = qualifyGraduatedRead(
        {
          traceId: "trace-p1c",
          steps: [
            {
              kind: "http_replay",
              seq: 1,
              method: "GET",
              url: `${appOrigin}/api/orders?id={{orderId}}`,
              credentialed: true,
              expectedStatus: 200,
              expectedSchema: {
                type: "object",
                properties: {
                  ok: { type: "boolean" },
                  account: { type: "string" },
                  orders: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { id: { type: "string" }, status: { type: "string" } },
                    },
                  },
                },
              },
            },
          ],
        },
        {
          planId: "acme-orders",
          policy: {
            allowedOrigins: [],
            allowLoopbackOrigins: [appOrigin],
            auth: { profileId: "acme-acct", cookieOrigins: [appOrigin] },
          },
          predicates: {
            1: { requiredKeys: ["ok", "orders"], nonEmptyArrayPath: "orders", equals: { ok: true } },
          },
        },
      );
      expect(qualified.ok).toBe(true);
      if (!qualified.ok) return;

      const summary = await browser1.registerGraduatedRead(qualified.plan);
      expect(summary.profileId).toBe("acme-acct");

      // Execute authenticated graduated read with ZERO Chrome open!
      const exec1 = await browser1.executeGraduatedRead("acme-orders", { params: { orderId: "ord-42" } });
      expect(exec1.ok).toBe(true);
      if (!exec1.ok) return;
      expect(exec1.steps[0]?.data).toEqual({
        ok: true,
        account: "acme",
        orders: [{ id: "ord-42", status: "paid" }],
      });
      expect(JSON.stringify(exec1)).not.toContain(SESSION_COOKIE);

      // Cross-tenant isolation: tenant B cannot see or execute tenant A's plan or profile
      const browserB = createBrowser({ endpoint: r1.router.origin, apiKey: KEY_B });
      expect(await browserB.listGraduatedReads()).toEqual([]);
      await browserB.close();
      await browser1.close();

      // --- Restart FleetRouter (Router 2 on SAME encrypted SqliteControlStore) ---
      await r1.router.close();
      await r1.store.close();
      r2 = await bootRouter();
      const browser2 = createBrowser({ endpoint: r2.router.origin, apiKey: KEY_A });

      // Plan + hit count + encrypted webhook subscription ALL survived restart!
      const listed = await browser2.listGraduatedReads();
      expect(listed).toMatchObject([{ planId: "acme-orders", hits: 1, quarantined: false }]);
      expect((await browser2.listWebhooks()).map((w) => w.id)).toEqual([reg.webhook.id]);

      // Trigger failing webhook -> DLQ -> retry after recovery!
      webhookStatus = 500;
      const beforeDelivered = delivered.length;
      const dlqSession = await browser2.open({ allow: [appOrigin], ttlMs: 30_000 });
      await dlqSession.close();
      const dlqItems = await until(
        () => browser2.listWebhookDlq({ webhookId: reg.webhook.id }),
        (items) => items.length >= 1,
        "webhook DLQ entry",
      );
      expect(dlqItems[0]?.webhookId).toBe(reg.webhook.id);
      webhookStatus = 200;
      await browser2.retryWebhookDelivery(dlqItems[0]?.deliveryId ?? "");
      await until(
        async () => delivered.length,
        (n) => n > beforeDelivered,
        "DLQ retry delivery",
      );
      expect(delivered.every((d) => d.valid)).toBe(true);

      // Upstream revokes session cookie (401) -> authenticated graduated read quarantines!
      sessionValid = false;
      const drift = await browser2.executeGraduatedRead("acme-orders", { params: { orderId: "ord-99" } });
      expect(drift.ok).toBe(false);
      if (drift.ok) return;
      expect(drift.reason).toBe("status_drift");
      expect(drift.quarantine).toBe(true);
      await browser2.close();

      // --- Restart FleetRouter AGAIN (Router 3): quarantine MUST survive restart! ---
      await r2.router.close();
      await r2.store.close();
      r3 = await bootRouter();
      const browser3 = createBrowser({ endpoint: r3.router.origin, apiKey: KEY_A });
      const afterRestart = await browser3.executeGraduatedRead("acme-orders", {
        params: { orderId: "ord-100" },
      });
      expect(afterRestart.ok).toBe(false);
      if (!afterRestart.ok) {
        expect(afterRestart.reason).toBe("plan_quarantined");
      }
      await browser3.close();
    } finally {
      await r3?.router.close();
      await r3?.store.close();
      await r2?.router.close();
      await r2?.store.close();
      await r1.router.close();
      await r1.store.close();
      activeRouter = undefined;
    }
  }, 120_000);
});
