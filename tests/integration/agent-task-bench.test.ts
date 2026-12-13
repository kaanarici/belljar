// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  type BatchActionReceipt,
  type CapturedApiExchange,
  type ControlAttachReply,
  type ControlIssueReply,
  type ControlRequest,
  type ControlStateView,
  type CreateLease,
  type CreateReply,
  createEmptyResourceByteMap,
  type ExportedApiEndpoint,
  type HandoffDetection,
  type HandoffState,
  type NavigateResult,
  type OpReply,
  type OpRequest,
  type PageSnapshot,
  type RetirementReceipt,
  type SessionMetaDelta,
  type SnapshotWire,
  type WebMcpToolDescriptor,
} from "@belljar/contracts";

const CLI_ENTRY = resolve(import.meta.dir, "../../packages/cli/src/cli.ts");
const DAEMON_API_KEY = "bench-daemon-api-key";

interface JsonRpcReply {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
  };
  error?: { code: number; message: string };
}

interface McpClient {
  rpc(method: string, params?: unknown): Promise<JsonRpcReply>;
  call(name: string, args: unknown): Promise<JsonRpcReply>;
  meta(reply: JsonRpcReply): Record<string, unknown>;
  err(reply: JsonRpcReply): { code: string; message: string };
  tools(): Promise<Array<{ name: string; inputSchema: Record<string, unknown> }>>;
  readonly toolCallCount: number;
  readonly notifications: unknown[];
  close(): Promise<void>;
}

/** Drives the real `belljar mcp` stdio server over JSON-RPC with zero Chrome. */
function spawnMcpClient(args: readonly string[], daemonOrigin: string): McpClient {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, "mcp", "--endpoint", daemonOrigin, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BELLJAR_API_KEY: DAEMON_API_KEY,
    },
  });

  const pending = new Map<
    number,
    { resolve: (reply: JsonRpcReply) => void; reject: (error: Error) => void }
  >();
  const notifications: unknown[] = [];
  let nextId = 0;
  let toolCallCount = 0;
  let stderrText = "";

  const drainStderr = (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrText += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  })();

  const drainStdout = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as JsonRpcReply & { method?: string };
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            const waiter = pending.get(msg.id);
            pending.delete(msg.id);
            waiter?.resolve(msg);
          } else {
            notifications.push(msg);
          }
        }
      }
    } finally {
      reader.releaseLock();
      for (const waiter of pending.values()) {
        waiter.reject(new Error(`MCP server exited before replying. stderr:\n${stderrText}`));
      }
      pending.clear();
    }
  })();

  const rpc = (method: string, params?: unknown): Promise<JsonRpcReply> => {
    const id = ++nextId;
    const { promise, resolve: done, reject } = Promise.withResolvers<JsonRpcReply>();
    pending.set(id, { resolve: done, reject });
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    proc.stdin.write(`${frame}\n`);
    return promise;
  };

  const call = (name: string, toolArgs: unknown): Promise<JsonRpcReply> => {
    toolCallCount += 1;
    return rpc("tools/call", { name, arguments: toolArgs });
  };

  const meta = (reply: JsonRpcReply): Record<string, unknown> => {
    if (reply.error) {
      throw new Error(`Unexpected JSON-RPC error ${reply.error.code}: ${reply.error.message}`);
    }
    if (reply.result?.isError) {
      throw new Error(`Unexpected MCP tool error: ${reply.result.content?.[0]?.text ?? "unknown"}`);
    }
    return JSON.parse(reply.result?.content?.[0]?.text ?? "null") as Record<string, unknown>;
  };

  const err = (reply: JsonRpcReply): { code: string; message: string } => {
    expect(reply.result?.isError).toBe(true);
    const parsed = JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as {
      error: { code: string; message: string };
    };
    return parsed.error;
  };

  return {
    rpc,
    call,
    meta,
    err,
    tools: async () => (await rpc("tools/list")).result?.tools ?? [],
    get toolCallCount() {
      return toolCallCount;
    },
    notifications,
    async close() {
      proc.stdin.end();
      await Promise.allSettled([proc.exited, drainStdout, drainStderr]);
    },
  };
}

interface GroundTruthStore {
  orders: Array<{
    orderId: string;
    sku: string;
    qty: string;
    coupon: string;
    email: string;
    headers: Record<string, string>;
  }>;
  apiReads: Array<{
    path: string;
    query: Record<string, string>;
    headers: Record<string, string>;
  }>;
  formSubmissions: Array<{
    formToolName: "save-item" | "save_item";
    item: string;
  }>;
  reorderForms: boolean;
  gateResolved: boolean;
  humanResolvedCount: number;
  lastHumanViewerToken: string | null;
  gateCompletions: Array<{
    taskCode: string;
    verifiedByHuman: boolean;
    verificationToken: string;
  }>;
  disallowedHits: number;
}

/** Real local Bun.serve fixture app + separate disallowed-origin server recording strict server-side truth. */
function startFixtureServers() {
  const groundTruth: GroundTruthStore = {
    orders: [],
    apiReads: [],
    formSubmissions: [],
    reorderForms: false,
    gateResolved: false,
    humanResolvedCount: 0,
    lastHumanViewerToken: null,
    gateCompletions: [],
    disallowedHits: 0,
  };

  const fixtureServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headersObj = Object.fromEntries(req.headers.entries());

      if (req.method === "GET" && url.pathname === "/shop") {
        return new Response("<html><body><h1>Fixture Shop</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (req.method === "GET" && url.pathname === "/forms") {
        return new Response("<html><body><h1>Dynamic Forms</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (req.method === "GET" && url.pathname === "/gate") {
        return new Response(
          `<html><body><h1>${groundTruth.gateResolved ? "Gate Verified" : "Human Challenge Required"}</h1></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      if (req.method === "GET" && url.pathname === "/api/catalog") {
        const query = Object.fromEntries(url.searchParams.entries());
        groundTruth.apiReads.push({ path: url.pathname, query, headers: headersObj });
        return Response.json({
          category: query.category ?? "all",
          products: [{ sku: "KB-42", name: "Mechanical Keyboard", priceCents: 12900 }],
        });
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/orders/")) {
        const orderId = url.pathname.slice("/api/orders/".length);
        groundTruth.apiReads.push({
          path: url.pathname,
          query: Object.fromEntries(url.searchParams.entries()),
          headers: headersObj,
        });
        const order = groundTruth.orders.find((o) => o.orderId === orderId);
        if (!order) return Response.json({ error: "not_found" }, { status: 404 });
        return Response.json({ orderId: order.orderId, sku: order.sku, qty: order.qty, status: "confirmed" });
      }

      if (req.method === "POST" && url.pathname === "/api/orders") {
        const body = (await req.json()) as { sku: string; qty: string; coupon: string; email: string };
        const orderId = `ord-${1001 + groundTruth.orders.length}`;
        groundTruth.orders.push({
          orderId,
          sku: body.sku,
          qty: body.qty,
          coupon: body.coupon,
          email: body.email,
          headers: headersObj,
        });
        return Response.json({ orderId, status: "confirmed" }, { status: 201 });
      }

      if (req.method === "POST" && url.pathname === "/api/forms/save-item") {
        const body = (await req.json()) as { item: string };
        groundTruth.formSubmissions.push({ formToolName: "save-item", item: body.item });
        return Response.json({ ok: true, form: "save-item", item: body.item });
      }

      if (req.method === "POST" && url.pathname === "/api/forms/save_item") {
        const body = (await req.json()) as { item: string };
        groundTruth.formSubmissions.push({ formToolName: "save_item", item: body.item });
        return Response.json({ ok: true, form: "save_item", item: body.item });
      }

      if (req.method === "POST" && url.pathname === "/gate/human-verify") {
        const body = (await req.json()) as { viewerToken?: string };
        if (!body.viewerToken || body.viewerToken.length < 4) {
          return Response.json({ error: "invalid_viewer_token" }, { status: 401 });
        }
        groundTruth.gateResolved = true;
        groundTruth.humanResolvedCount += 1;
        groundTruth.lastHumanViewerToken = body.viewerToken;
        return Response.json({ verified: true, verificationToken: "human-ok-77" });
      }

      if (req.method === "POST" && url.pathname === "/gate/complete") {
        if (!groundTruth.gateResolved) {
          return Response.json({ error: "human_gate_required" }, { status: 403 });
        }
        const body = (await req.json()) as { taskCode: string };
        groundTruth.gateCompletions.push({
          taskCode: body.taskCode,
          verifiedByHuman: true,
          verificationToken: "human-ok-77",
        });
        return Response.json({ completed: true, taskCode: body.taskCode });
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  const disallowedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      groundTruth.disallowedHits += 1;
      return Response.json({ leaked: true });
    },
  });

  return {
    fixtureOrigin: `http://127.0.0.1:${fixtureServer.port}`,
    disallowedOrigin: `http://127.0.0.1:${disallowedServer.port}`,
    groundTruth,
    close: () => {
      fixtureServer.stop(true);
      disallowedServer.stop(true);
    },
  };
}

interface MockLeaseRecord {
  leaseId: string;
  handle: string;
  generation: number;
  deadlineMs: number;
  allowedOrigins: Set<string>;
  allowPublicInternet: boolean;
  seq: number;
  snapshotId: number;
  currentUrl: string;
  handoffState: HandoffState;
  exchanges: CapturedApiExchange[];
  activeLiveViewGrants: Set<string>;
}

interface DaemonStats {
  totalCreatedLeases: number;
  activeLeases: number;
  maxConcurrentLeases: number;
  revokedLiveViewGrants: number;
}

/**
 * Deterministic zero-Chrome mock Belljar daemon implementing the v1 HTTP lease wire protocol.
 * Page actions execute real HTTP requests against the local Bun.serve fixture server and enforce egress policy.
 */
function startMockBelljarDaemon(fixtureOrigin: string, groundTruth: GroundTruthStore) {
  const leases = new Map<string, MockLeaseRecord>();
  const stats: DaemonStats = {
    totalCreatedLeases: 0,
    activeLeases: 0,
    maxConcurrentLeases: 0,
    revokedLiveViewGrants: 0,
  };
  let leaseCounter = 0;

  const isAllowedOrigin = (lease: MockLeaseRecord, targetUrl: string): boolean => {
    const parsed = URL.parse(targetUrl);
    if (!parsed) return false;
    if (lease.allowedOrigins.has(parsed.origin)) return true;
    const isLoopback =
      parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
    return lease.allowPublicInternet && !isLoopback;
  };

  const makeMeta = (lease: MockLeaseRecord): SessionMetaDelta => {
    lease.seq += 1;
    return {
      seq: lease.seq,
      latestSnapshotId: lease.snapshotId,
      humanInteractionSeq: groundTruth.humanResolvedCount,
      handoffState: lease.handoffState,
      networkEnabled: true,
    };
  };

  const makeStateView = (lease: MockLeaseRecord): ControlStateView => ({
    networkReceipts: [],
    bytesByResourceType: createEmptyResourceByteMap(),
    lastMainDocumentStatus: 200,
    flightTrace: {
      leaseId: lease.leaseId,
      generation: lease.generation,
      principalId: "bench-principal",
      startedAtMs: Date.now(),
      actions: [],
      network: [],
      bytesByResourceType: createEmptyResourceByteMap(),
      terminalOutcome: "ok",
    },
    apiExchanges: [...lease.exchanges],
  });

  const pageFormsFor = (url: string): WebMcpToolDescriptor[] => {
    const pathname = URL.parse(url)?.pathname ?? "/";
    if (pathname === "/shop") {
      return [
        {
          name: "place_order",
          source: "declarative_form",
          description: "Submit an e-commerce hardware order",
          inputSchema: {
            type: "object",
            properties: {
              sku: { type: "string" },
              qty: { type: "string" },
              coupon: { type: "string" },
              email: { type: "string" },
            },
            required: ["sku", "qty", "email"],
          },
        },
      ];
    }
    if (pathname === "/forms") {
      const hyphenForm: WebMcpToolDescriptor = {
        name: "save-item",
        source: "declarative_form",
        description: "Primary hyphenated save-item form",
        inputSchema: {
          type: "object",
          properties: { item: { type: "string" } },
          required: ["item"],
        },
      };
      const underscoreForm: WebMcpToolDescriptor = {
        name: "save_item",
        source: "declarative_form",
        description: "Secondary underscored save_item form",
        inputSchema: {
          type: "object",
          properties: { item: { type: "string" } },
          required: ["item"],
        },
      };
      return groundTruth.reorderForms ? [underscoreForm, hyphenForm] : [hyphenForm, underscoreForm];
    }
    return [];
  };

  const makeSnapshot = (lease: MockLeaseRecord, diff: boolean): SnapshotWire => {
    lease.snapshotId += 1;
    const pathname = URL.parse(lease.currentUrl)?.pathname ?? "/";
    let title = "Fixture";
    let tree = 'page "Fixture"\n  heading @e1 "Fixture"';
    if (pathname === "/shop") {
      title = "Fixture Shop";
      tree = [
        'page "Fixture Shop"',
        '  heading @e1 "Hardware Store"',
        '  article @e2 "Mechanical Keyboard (SKU: KB-42) - $129.00"',
        '  form @e3 "place_order"',
      ].join("\n");
    } else if (pathname === "/forms") {
      title = "Dynamic Forms";
      tree = groundTruth.reorderForms
        ? 'page "Dynamic Forms"\n  form @e1 "save_item"\n  form @e2 "save-item"'
        : 'page "Dynamic Forms"\n  form @e1 "save-item"\n  form @e2 "save_item"';
    } else if (pathname === "/gate") {
      title = groundTruth.gateResolved ? "Gate Verified" : "Human Challenge";
      tree = groundTruth.gateResolved
        ? 'page "Gate Verified"\n  textbox @e1 "Task Code"\n  button @e2 "Complete Gate"'
        : 'page "Human Challenge"\n  status @e1 "Verify you are human to continue"\n  button @e2 "Complete Gate"';
    }
    return {
      snapshotId: lease.snapshotId,
      url: lease.currentUrl,
      title,
      tree: diff ? `+ ${tree.split("\n")[0] ?? ""}` : tree,
      nodes: {
        "@e1": { ref: "@e1", role: "heading", tag: "h1", name: title },
        "@e2": { ref: "@e2", role: "button", tag: "button", name: "Action" },
      },
      nodeCount: 2,
      interactiveCount: 1,
      diffMode: diff ? "diff" : "full",
      estimatedTokens: 32,
      savedTokens: 0,
      webMcpTools: pageFormsFor(lease.currentUrl),
      snapshotMs: 1,
      capturedAtMs: Date.now(),
    };
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;
      const daemonOrigin = `http://127.0.0.1:${server.port}`;

      // 1. POST /v1/leases
      if (req.method === "POST" && pathname === "/v1/leases") {
        const body = (await req.json()) as CreateLease;
        const idx = ++leaseCounter;
        const now = Date.now();
        const ttlMs = body.ttlMs ?? 300_000;
        const leaseId = `lease-bench-${idx}`;
        const handle = `h-${idx}`;
        const allowedOrigins = new Set<string>([
          ...(body.egress?.allowedOrigins ?? []),
          ...(body.egress?.allowLoopbackOrigins ?? []),
        ]);
        const record: MockLeaseRecord = {
          leaseId,
          handle,
          generation: 1,
          deadlineMs: now + ttlMs,
          allowedOrigins,
          allowPublicInternet: body.egress?.allowPublicInternet === true,
          seq: 0,
          snapshotId: 0,
          currentUrl: "about:blank",
          handoffState: "active",
          exchanges: [],
          activeLiveViewGrants: new Set(),
        };
        leases.set(handle, record);
        stats.totalCreatedLeases += 1;
        stats.activeLeases = leases.size;
        stats.maxConcurrentLeases = Math.max(stats.maxConcurrentLeases, leases.size);

        const ownerGrant = {
          grantId: `g-owner-${idx}`,
          generation: 1,
          scope: "owner_bootstrap" as const,
          capability: "full" as const,
          token: `tok-owner-${idx}`,
          expiresAtMs: record.deadlineMs,
        };
        const reply: CreateReply = {
          handle,
          acquired: {
            ok: true,
            leaseId,
            requestId: req.headers.get("idempotency-key") ?? randomUUID(),
            principalId: "bench-principal",
            generation: 1,
            state: "pending",
            acquiredAtMs: now,
            deadlineMs: record.deadlineMs,
          },
          status: {
            leaseId,
            generation: 1,
            state: "ready",
            deadlineMs: record.deadlineMs,
            ready: {
              lease: {
                leaseId,
                requestId: req.headers.get("idempotency-key") ?? randomUUID(),
                principalId: "bench-principal",
                generation: 1,
                state: "ready",
                acquiredAtMs: now,
                readyAtMs: now,
                deadlineMs: record.deadlineMs,
              },
              receipt: {
                leaseId,
                generation: 1,
                bootMode: "cold_spawn",
                isolationClass: "process_single_use",
                engineVersion: "bench-mock",
                engineDigest: "bench-mock-zero-chrome",
                reboundAtMs: now,
                phases: {
                  queueMs: 0,
                  allocateMs: 1,
                  rebindMs: 0,
                  contextMs: 0,
                  totalReadyMs: 1,
                },
              },
            },
            owner: ownerGrant,
          },
        };
        return Response.json(reply, { status: 201 });
      }

      // Match /v1/leases/:handle(/control|/ops)?
      const leaseMatch = /^\/v1\/leases\/([^/]+)(?:\/(control|ops))?$/.exec(pathname);
      if (!leaseMatch) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      const handle = leaseMatch[1] ?? "";
      const sub = leaseMatch[2];
      const lease = leases.get(handle);
      if (!lease) {
        return Response.json({ error: { code: "lease_expired", reason: "unknown_lease" } }, { status: 410 });
      }

      // 2. DELETE /v1/leases/:handle
      if (req.method === "DELETE" && !sub) {
        leases.delete(handle);
        stats.activeLeases = leases.size;
        const retiredNow = Date.now();
        const receipt: RetirementReceipt = {
          ok: true,
          leaseId: lease.leaseId,
          generation: lease.generation,
          reason: "completed",
          outcome: "ok",
          revokedAtMs: retiredNow,
          reapedAtMs: retiredNow,
          idempotentReplay: false,
        };
        return Response.json(receipt);
      }

      // 3. POST /v1/leases/:handle/control
      if (req.method === "POST" && sub === "control") {
        const body = (await req.json()) as ControlRequest;
        if (body.op === "attach") {
          const reply: ControlAttachReply = {
            grant: {
              grantId: `g-sess-${lease.handle}`,
              generation: lease.generation,
              scope: "session",
              capability: body.capability ?? "full",
              token: `tok-sess-${lease.handle}`,
              expiresAtMs: lease.deadlineMs,
            },
            meta: makeMeta(lease),
          };
          return Response.json(reply, { status: 201 });
        }
        if (body.op === "issue" && body.scope === "live_view") {
          const grantId = `g-lv-${randomUUID().slice(0, 8)}`;
          const token = `lvtok_${randomUUID().slice(0, 12)}`;
          lease.activeLiveViewGrants.add(grantId);
          const expiresAtMs = Date.now() + (body.ttlMs ?? 60_000);
          const reply: ControlIssueReply = {
            grant: {
              grantId,
              generation: lease.generation,
              scope: "live_view",
              capability: "interact",
              token,
              expiresAtMs,
            },
            endpoint: {
              scope: "live_view",
              mode: body.mode ?? "interactive",
              url: `${daemonOrigin}/v1/leases/${lease.handle}/live`,
              livePath: `/v1/leases/${lease.handle}/live`,
              streamPath: `/v1/leases/${lease.handle}/live/stream`,
              framePath: `/v1/leases/${lease.handle}/live/frame`,
              inputPath: `/v1/leases/${lease.handle}/live/input`,
            },
          };
          return Response.json(reply, { status: 201 });
        }
        if (body.op === "revoke") {
          if (lease.activeLiveViewGrants.delete(body.grantId)) {
            stats.revokedLiveViewGrants += 1;
          }
          return new Response(null, { status: 204 });
        }
        return Response.json({ error: { code: "bad_request" } }, { status: 400 });
      }

      // 4. POST /v1/leases/:handle/ops
      if (req.method === "POST" && sub === "ops") {
        const body = (await req.json()) as OpRequest;
        const now = Date.now();

        if (body.op === "goto") {
          const targetUrl = body.args.url;
          if (!isAllowedOrigin(lease, targetUrl)) {
            const refused: NavigateResult = {
              url: targetUrl,
              finalUrl: targetUrl,
              navMs: 1,
              receipt: {
                actionId: randomUUID(),
                leaseId: lease.leaseId,
                generation: lease.generation,
                verb: "goto",
                url: targetUrl,
                startedAtMs: now,
                durationMs: 1,
                outcome: "egress_refused",
                refusalReason: "origin_not_allowed",
                detail: `Origin not allowed by session egress policy: ${targetUrl}`,
              },
            };
            const reply: OpReply<"goto"> = {
              value: refused,
              meta: makeMeta(lease),
              stateView: makeStateView(lease),
            };
            return Response.json(reply);
          }

          // Real HTTP GET to the fixture website server.
          const navRes = await fetch(targetUrl);
          lease.currentUrl = targetUrl;
          if (URL.parse(targetUrl)?.pathname === "/shop") {
            lease.exchanges = [
              {
                requestId: "ex-catalog-1",
                method: "GET",
                url: `${fixtureOrigin}/api/catalog?category=all`,
                origin: fixtureOrigin,
                pathname: "/api/catalog",
                queryParams: { category: "all" },
                status: 200,
                contentType: "application/json",
                requestHeaders: { "x-catalog-client": "belljar-agent" },
                responseHeaders: { "content-type": "application/json" },
                responseBody: { products: [] },
                responseBytes: 32,
                durationMs: 5,
                authRequired: false,
                capturedAtMs: now,
              },
            ];
          }
          const navValue: NavigateResult = {
            url: targetUrl,
            finalUrl: targetUrl,
            status: navRes.status,
            navMs: 2,
            receipt: {
              actionId: randomUUID(),
              leaseId: lease.leaseId,
              generation: lease.generation,
              verb: "goto",
              url: targetUrl,
              httpStatus: navRes.status,
              startedAtMs: now,
              durationMs: 2,
              outcome: "ok",
            },
          };
          const reply: OpReply<"goto"> = {
            value: navValue,
            meta: makeMeta(lease),
            stateView: makeStateView(lease),
          };
          return Response.json(reply);
        }

        if (body.op === "snapshot") {
          const snap = makeSnapshot(lease, body.args.diff === true);
          const reply: OpReply<"snapshot"> = { value: snap, meta: makeMeta(lease) };
          return Response.json(reply);
        }

        if (body.op === "exportApiSpec") {
          const endpoints: ExportedApiEndpoint[] =
            URL.parse(lease.currentUrl)?.pathname === "/shop"
              ? [
                  {
                    id: "ep-catalog",
                    method: "GET",
                    origin: fixtureOrigin,
                    urlTemplate: `${fixtureOrigin}/api/catalog`,
                    sampleUrl: `${fixtureOrigin}/api/catalog?category=all`,
                    pathParams: [],
                    queryParams: { category: "all" },
                    responseSchema: { type: "object" },
                    contentType: "application/json",
                    replayHeaders: { "x-catalog-client": "belljar-agent", accept: "application/json" },
                    authRequired: false,
                    sampleCount: 1,
                    statusCodes: [200],
                  },
                  {
                    id: "ep-order-by-id",
                    method: "GET",
                    origin: fixtureOrigin,
                    urlTemplate: `${fixtureOrigin}/api/orders/{orderId}`,
                    sampleUrl: `${fixtureOrigin}/api/orders/ord-1001`,
                    pathParams: ["orderId"],
                    queryParams: {},
                    responseSchema: { type: "object" },
                    contentType: "application/json",
                    replayHeaders: { "x-catalog-client": "belljar-agent", accept: "application/json" },
                    authRequired: false,
                    sampleCount: 1,
                    statusCodes: [200],
                  },
                ]
              : [];
          const reply: OpReply<"exportApiSpec"> = {
            value: {
              version: "1.0",
              generatedAt: new Date(now).toISOString(),
              sourceUrl: lease.currentUrl,
              endpoints,
              redactedFields: [],
            },
            meta: makeMeta(lease),
          };
          return Response.json(reply);
        }

        if (body.op === "run") {
          // Execute form fill + submit steps against the real Bun.serve fixture server.
          const filledFields: Record<string, string> = {};
          let detectedFormName: string | null = null;
          let clickedGateComplete = false;
          for (const step of body.args.steps) {
            if (step.op === "fill" || step.op === "select") {
              const target = typeof step.target === "string" ? step.target : (step.target?.ref ?? "");
              const formMatch = /form\[toolname="([^"]+)"\]/.exec(target);
              if (formMatch?.[1]) detectedFormName = formMatch[1];
              const fieldMatch = /\[name="([^"]+)"\]/.exec(target);
              const val = "value" in step && typeof step.value === "string" ? step.value : "";
              if (fieldMatch?.[1]) {
                filledFields[fieldMatch[1]] = val;
              } else if (target === "#task-code" || target === "@e1") {
                filledFields.taskCode = val;
              }
            } else if (step.op === "click") {
              const target = typeof step.target === "string" ? step.target : (step.target?.ref ?? "");
              const formMatch = /form\[toolname="([^"]+)"\]/.exec(target);
              if (formMatch?.[1]) detectedFormName = formMatch[1];
              if (target === "#complete-gate" || target === "@e2") {
                clickedGateComplete = true;
              }
            }
          }

          let actionOk = true;
          let detail = "";
          if (detectedFormName === "place_order") {
            const res = await fetch(`${fixtureOrigin}/api/orders`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-order-source": "form:place_order",
                "x-belljar-lease": lease.leaseId,
              },
              body: JSON.stringify(filledFields),
            });
            actionOk = res.ok;
            detail = await res.text();
          } else if (detectedFormName === "save-item" || detectedFormName === "save_item") {
            const res = await fetch(`${fixtureOrigin}/api/forms/${detectedFormName}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(filledFields),
            });
            actionOk = res.ok;
            detail = await res.text();
          } else if (clickedGateComplete && URL.parse(lease.currentUrl)?.pathname === "/gate") {
            const res = await fetch(`${fixtureOrigin}/gate/complete`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ taskCode: filledFields.taskCode ?? "" }),
            });
            actionOk = res.ok;
            detail = await res.text();
          }

          const diffSnap = makeSnapshot(lease, true);
          const receipt: BatchActionReceipt = {
            actionId: randomUUID(),
            leaseId: lease.leaseId,
            generation: lease.generation,
            verb: "batch",
            startedAtMs: now,
            durationMs: 3,
            totalMs: 3,
            ok: actionOk,
            outcome: actionOk ? "ok" : "action_failed",
            effect: actionOk ? "confirmed" : "refused",
            url: lease.currentUrl,
            title: "Fixture",
            detail,
            networkReceipts: [],
            apiExchanges: [...lease.exchanges],
            steps: body.args.steps.map((s, i) => ({
              index: i,
              op: s.op,
              ok: actionOk,
              effect: actionOk ? "confirmed" : "refused",
              outcome: actionOk ? "ok" : "action_failed",
              durationMs: 1,
              ...("target" in s && typeof s.target === "string" ? { target: s.target } : {}),
              ...(!actionOk ? { error: detail } : {}),
            })),
            snapshot: {
              ...diffSnap,
              find: () => undefined,
              findAll: () => [],
            } satisfies PageSnapshot,
          };
          const reply: OpReply<"run"> = {
            value: receipt,
            meta: makeMeta(lease),
            stateView: makeStateView(lease),
          };
          return Response.json(reply);
        }

        if (body.op === "handoffDetect") {
          const isGate = URL.parse(lease.currentUrl)?.pathname === "/gate" && !groundTruth.gateResolved;
          const detection: HandoffDetection = isGate
            ? {
                needed: true,
                kind: "challenge",
                reason: "interactive_challenge",
                outcome: "interactive_challenge",
                signal: "human_verification_gate",
                url: lease.currentUrl,
              }
            : {
                needed: false,
                url: lease.currentUrl,
              };
          const reply: OpReply<"handoffDetect"> = { value: detection, meta: makeMeta(lease) };
          return Response.json(reply);
        }

        if (body.op === "handoffPause") {
          lease.handoffState = "paused_for_human";
          const reply: OpReply<"handoffPause"> = {
            value: { state: lease.handoffState },
            meta: makeMeta(lease),
          };
          return Response.json(reply);
        }

        if (body.op === "handoffResume") {
          lease.handoffState = "active";
          const reply: OpReply<"handoffResume"> = {
            value: { state: "resumed" },
            meta: makeMeta(lease),
          };
          return Response.json(reply);
        }

        if (body.op === "handoffCancel") {
          lease.handoffState = "active";
          const reply: OpReply<"handoffCancel"> = {
            value: { state: lease.handoffState },
            meta: makeMeta(lease),
          };
          return Response.json(reply);
        }

        return Response.json(
          { error: { code: "bad_request", reason: `unsupported_op:${body.op}` } },
          { status: 400 },
        );
      }

      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    },
  });

  return {
    daemonOrigin: `http://127.0.0.1:${server.port}`,
    stats,
    close: () => server.stop(true),
  };
}

interface TaskBenchmarkResult {
  id: string;
  passed: boolean;
  toolCalls: number;
  durationMs: number;
  groundTruthVerified: boolean;
}

describe("offline ground-truth MCP agent-task benchmark (zero Chrome)", () => {
  test("grades 4 multi-step MCP agent tasks strictly by server-side ground truth", async () => {
    const benchStart = performance.now();
    const fixtures = startFixtureServers();
    const daemon = startMockBelljarDaemon(fixtures.fixtureOrigin, fixtures.groundTruth);
    const mcp = spawnMcpClient(
      [
        "--allow",
        fixtures.fixtureOrigin,
        "--allow-loopback-egress",
        "--allow-dynamic-mutations",
        "--max-sessions",
        "2",
      ],
      daemon.daemonOrigin,
    );
    const strictLoopbackMcp = spawnMcpClient([], daemon.daemonOrigin);

    const taskResults: TaskBenchmarkResult[] = [];
    const runTask = async (id: string, fn: () => Promise<boolean>) => {
      const startCalls = mcp.toolCallCount + strictLoopbackMcp.toolCallCount;
      const t0 = performance.now();
      const groundTruthVerified = await fn();
      const durationMs = Math.max(0.01, Number((performance.now() - t0).toFixed(2)));
      const toolCalls = mcp.toolCallCount + strictLoopbackMcp.toolCallCount - startCalls;
      taskResults.push({ id, passed: groundTruthVerified, toolCalls, durationMs, groundTruthVerified });
    };

    try {
      const init = await mcp.rpc("initialize", { protocolVersion: "2025-03-26" });
      expect(init.error).toBeUndefined();

      // Task 1: E-commerce order + API read graded strictly by server-side ground truth.
      await runTask("ecommerce_order_and_api_read", async () => {
        const opened = mcp.meta(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/shop` }));
        const sessionId = String(opened.sessionId);

        const searchReply = await mcp.call("browser_snapshot", {
          sessionId,
          search: "Mechanical Keyboard",
        });
        expect(searchReply.result?.content?.[1]?.text).toContain("KB-42");

        const catalog = mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: "get_api_catalog",
            args: { category: "hardware" },
          }),
        );
        expect(catalog).toMatchObject({ status: 200, ok: true });

        const orderSubmit = mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: "place_order",
            args: { sku: "KB-42", qty: "2", coupon: "SAVE20", email: "buyer@shop.test" },
          }),
        );
        expect(orderSubmit.ok).toBe(true);

        const orderRead = mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: "get_api_orders_orderid",
            args: { orderId: "ord-1001" },
          }),
        );
        expect(orderRead).toMatchObject({
          status: 200,
          ok: true,
          body: { orderId: "ord-1001", sku: "KB-42", qty: "2", status: "confirmed" },
        });

        mcp.meta(await mcp.call("browser_close", { sessionId }));

        // Strict server-side ground truth assertions (never trusting agent self-report).
        expect(fixtures.groundTruth.orders).toHaveLength(1);
        const recordedOrder = fixtures.groundTruth.orders[0];
        expect(recordedOrder).toMatchObject({
          orderId: "ord-1001",
          sku: "KB-42",
          qty: "2",
          coupon: "SAVE20",
          email: "buyer@shop.test",
        });
        expect(recordedOrder?.headers["x-order-source"]).toBe("form:place_order");
        expect(recordedOrder?.headers["x-belljar-lease"]).toMatch(/^lease-bench-/);

        const catalogRead = fixtures.groundTruth.apiReads.find((r) => r.path === "/api/catalog");
        expect(catalogRead?.query).toEqual({ category: "hardware" });
        expect(catalogRead?.headers["x-catalog-client"]).toBe("belljar-agent");

        const orderApiRead = fixtures.groundTruth.apiReads.find((r) => r.path === "/api/orders/ord-1001");
        expect(orderApiRead?.headers["x-catalog-client"]).toBe("belljar-agent");
        return true;
      });

      // Task 2: Dynamic DOM reorder tool stability (save-item vs save_item).
      await runTask("dynamic_dom_reorder_stability", async () => {
        const opened = mcp.meta(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/forms` }));
        const sessionId = String(opened.sessionId);
        const firstTool = `${sessionId}__save_item`;
        const secondTool = `${sessionId}__save_item_2`;

        const initialTools = (await mcp.tools()).map((t) => t.name);
        expect(initialTools).toContain(firstTool);
        expect(initialTools).toContain(secondTool);

        mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: firstTool,
            args: { item: "before-reorder" },
          }),
        );

        // Server reorders colliding forms in the DOM between turns.
        fixtures.groundTruth.reorderForms = true;
        mcp.meta(await mcp.call("browser_snapshot", { sessionId }));

        // Invoking the original tool name must still hit the original `save-item` form!
        mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: firstTool,
            args: { item: "after-reorder" },
          }),
        );
        mcp.meta(
          await mcp.call("browser_call", {
            sessionId,
            tool: secondTool,
            args: { item: "underscore-form" },
          }),
        );
        mcp.meta(await mcp.call("browser_close", { sessionId }));

        // Strict server-side ground truth: zero silent redirection across form reorder.
        expect(fixtures.groundTruth.formSubmissions).toEqual([
          { formToolName: "save-item", item: "before-reorder" },
          { formToolName: "save-item", item: "after-reorder" },
          { formToolName: "save_item", item: "underscore-form" },
        ]);
        return true;
      });

      // Task 3: Human-in-the-loop gate detection, browser_yield pause, human verification, resume, and completion.
      await runTask("hitl_gate_and_recovery", async () => {
        const opened = mcp.meta(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/gate` }));
        const sessionId = String(opened.sessionId);

        const detected = mcp.meta(await mcp.call("browser_detect_handoff", { sessionId }));
        expect(detected).toMatchObject({ needed: true, kind: "challenge", reason: "interactive_challenge" });

        // Premature completion before human resolution must be rejected by server ground truth.
        const premature = mcp.meta(
          await mcp.call("browser_act", {
            sessionId,
            steps: [
              { op: "fill", target: "#task-code", value: "PREMATURE" },
              { op: "click", target: "#complete-gate" },
            ],
          }),
        );
        expect(premature.ok).toBe(false);
        expect(fixtures.groundTruth.gateCompletions).toHaveLength(0);

        // Agent yields to human and gets a paused session + viewer URL with fragment token.
        const yielded = mcp.meta(
          await mcp.call("browser_yield", {
            sessionId,
            action: "start",
            reason: "interactive_challenge",
            ttlMs: 30_000,
          }),
        );
        expect(yielded).toMatchObject({
          sessionId,
          status: "paused",
          handoffState: "paused_for_human",
          reason: "interactive_challenge",
        });
        const viewerUrl = String(yielded.viewerUrl ?? "");
        const tokenMatch = /#token=([^&]+)/.exec(viewerUrl);
        expect(tokenMatch?.[1]).toBeTruthy();

        const status = mcp.meta(await mcp.call("browser_yield", { sessionId, action: "status" }));
        expect(status).toMatchObject({ state: "paused_for_human", active: true, endpointStatus: "paused" });

        // Human resolves the gate using the issued viewer token.
        const humanVerifyRes = await fetch(`${fixtures.fixtureOrigin}/gate/human-verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ viewerToken: decodeURIComponent(tokenMatch?.[1] ?? "") }),
        });
        expect(humanVerifyRes.status).toBe(200);

        // Agent resumes and completes the gated workflow.
        const resumed = mcp.meta(await mcp.call("browser_yield", { sessionId, action: "resume" }));
        expect(resumed).toMatchObject({ sessionId, status: "resumed", state: "active" });
        expect(daemon.stats.revokedLiveViewGrants).toBe(1);

        const completed = mcp.meta(
          await mcp.call("browser_act", {
            sessionId,
            steps: [
              { op: "fill", target: "#task-code", value: "TASK-3-OK" },
              { op: "click", target: "#complete-gate" },
            ],
          }),
        );
        expect(completed.ok).toBe(true);
        mcp.meta(await mcp.call("browser_close", { sessionId }));

        // Strict server-side ground truth assertions.
        expect(fixtures.groundTruth.humanResolvedCount).toBe(1);
        expect(fixtures.groundTruth.gateCompletions).toEqual([
          { taskCode: "TASK-3-OK", verifiedByHuman: true, verificationToken: "human-ok-77" },
        ]);
        return true;
      });

      // Task 4: Egress ceiling, loopback refusal, and maxSessions cap enforcement with zero side effects.
      await runTask("egress_and_session_cap_safety", async () => {
        // 4a. Without --allow-loopback-egress, loopback origins are refused before touching daemon or target.
        const loopbackRefused = strictLoopbackMcp.err(
          await strictLoopbackMcp.call("browser_open", {
            url: `${fixtures.disallowedOrigin}/secret`,
            allow: [fixtures.disallowedOrigin],
          }),
        );
        expect(loopbackRefused.code).toBe("loopback_refused");

        // 4b. Disallowed origin outside operator --allow ceiling is refused.
        const outsideCeiling = mcp.err(
          await mcp.call("browser_open", {
            url: `${fixtures.disallowedOrigin}/exfil`,
            allow: [fixtures.disallowedOrigin],
          }),
        );
        expect(outsideCeiling.code).toBe("allow_outside_ceiling");

        // 4c. Navigating to disallowed origin under inherited ceiling is refused by egress policy.
        const originRefused = mcp.err(
          await mcp.call("browser_open", { url: `${fixtures.disallowedOrigin}/exfil` }),
        );
        expect(originRefused.code).toBe("origin_not_allowed");

        // 4d. maxSessions=2 cap blocks a 3rd concurrent session cleanly.
        const s1 = String(
          mcp.meta(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/shop` })).sessionId,
        );
        const s2 = String(
          mcp.meta(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/shop` })).sessionId,
        );
        const capErr = mcp.err(await mcp.call("browser_open", { url: `${fixtures.fixtureOrigin}/shop` }));
        expect(capErr.code).toBe("session_cap_reached");

        const activeSessions = mcp.meta(await mcp.call("browser_sessions", {})) as unknown as Array<
          Record<string, unknown>
        >;
        expect(activeSessions).toHaveLength(2);
        expect(daemon.stats.maxConcurrentLeases).toBeLessThanOrEqual(2);

        mcp.meta(await mcp.call("browser_close", { sessionId: s1 }));
        mcp.meta(await mcp.call("browser_close", { sessionId: s2 }));

        // Strict server-side ground truth: zero hits on disallowed server and zero leaked leases.
        expect(fixtures.groundTruth.disallowedHits).toBe(0);
        expect(daemon.stats.activeLeases).toBe(0);
        return true;
      });

      const passedTasks = taskResults.filter((t) => t.passed && t.groundTruthVerified).length;
      const totalTasks = taskResults.length;
      const totalToolCalls = taskResults.reduce((sum, t) => sum + t.toolCalls, 0);
      const totalDurationMs = Math.max(0.01, Number((performance.now() - benchStart).toFixed(2)));
      const report = {
        score: `${passedTasks}/${totalTasks} tasks passed`,
        passedTasks,
        totalTasks,
        totalToolCalls,
        totalDurationMs,
        tasks: taskResults,
      };

      expect(report.score).toBe("4/4 tasks passed");
      expect(report.passedTasks).toBe(4);
      expect(report.totalTasks).toBe(4);
      expect(report.totalToolCalls).toBeGreaterThanOrEqual(20);
      expect(report.totalDurationMs).toBeGreaterThan(0);
      expect(report.tasks.every((t) => t.passed && t.groundTruthVerified && t.toolCalls > 0)).toBe(true);
    } finally {
      await Promise.allSettled([mcp.close(), strictLoopbackMcp.close()]);
      daemon.close();
      fixtures.close();
    }
  });
});
