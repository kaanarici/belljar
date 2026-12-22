// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  CATALOG_VERSION_HEADER,
  HTTP_V1_ROUTES,
  isLoopbackHost,
  MAX_JSON_UPLOAD_BODY_BYTES,
  matchCdpDiscoveryPath,
  UPLOAD_FILENAME_HEADER,
  WIRE_LIMITS,
  type WireErrorBody,
  type WireErrorCode,
} from "@belljar/contracts";
import { TRACE_PUBKEY_HEADER, TRACE_SHA256_HEADER } from "@belljar/contracts/traces";
import { wrapProxyLiveStreamResponse } from "./ws-proxy.ts";

const NO_STORE_JSON = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

/** Default client backoff hint when the router catalog store is unavailable or draining. */
export const DEFAULT_UNAVAILABLE_RETRY_AFTER_MS = 1_000;

const MAX_ERROR_REASON_LENGTH = 128;

const CATALOG_SQLITE_CODES = [
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_IOERR",
  "SQLITE_CANTOPEN",
  "SQLITE_PROTOCOL",
  "SQLITE_ABORT",
  "SQLITE_INTERRUPT",
] as const;

const CATALOG_EXACT_CODES = new Set([
  "57P01",
  "57P02",
  "57P03",
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
]);

const CATALOG_MESSAGE_RE =
  /database is locked|database is closed|database has closed|cannot open database|disk i\/o error|postgresql query client is closed|connection terminated|terminating connection|cannot connect now/i;

function matchesCatalogError(error: unknown, depth: number): boolean {
  if (!error || depth > 3) return false;
  if (typeof error === "object") {
    const record = error as { code?: unknown; errno?: unknown; cause?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    if (code) {
      if (CATALOG_EXACT_CODES.has(code)) return true;
      if (/^(08|53)[0-9A-Z]{3}$/.test(code)) return true;
      if (CATALOG_SQLITE_CODES.some((p) => code === p || code.startsWith(`${p}_`))) return true;
    }
    if (record.cause !== undefined && matchesCatalogError(record.cause, depth + 1)) return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.length > 0 && CATALOG_MESSAGE_RE.test(message);
}

/** Classifies storage/connection failures from the router's intent catalog store. */
export function isCatalogUnavailableError(error: unknown): boolean {
  return matchesCatalogError(error, 0);
}

/** One JSON line on stderr per unexpected 500; clients only ever receive a bounded error envelope. */
export function logRouterUnexpectedError(req: Request | null, requestId: string, error: unknown): void {
  let path = "";
  if (req) {
    try {
      path = new URL(req.url).pathname;
    } catch {
      debuglog("belljar")("router: could not parse request URL for error log");
    }
  }
  const err = error instanceof Error ? error : undefined;
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      requestId,
      traceId: requestId,
      method: req?.method ?? "",
      path,
      error: err ? `${err.name}: ${err.message}` : String(error),
      ...(err?.stack ? { stack: err.stack } : {}),
    })}\n`,
  );
}

export function jsonResponse(
  status: number,
  body: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE_JSON, "x-request-id": requestId, "x-trace-id": requestId, ...extraHeaders },
  });
}

export interface RouterErrorOptions {
  reason?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  traceId?: string;
}

export function makeRouterError(
  status: number,
  code: WireErrorCode,
  requestId: string,
  options: RouterErrorOptions = {},
): Response {
  const traceId = options.traceId ?? requestId;
  const reason = options.reason ? options.reason.slice(0, MAX_ERROR_REASON_LENGTH) : undefined;
  const body: WireErrorBody = {
    error: {
      code,
      ...(reason ? { reason } : {}),
      ...(options.retryable !== undefined ? { retryable: options.retryable } : {}),
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      requestId,
      traceId,
    },
  };
  const headers: Record<string, string> = {
    ...NO_STORE_JSON,
    "x-request-id": requestId,
    "x-trace-id": traceId,
  };
  if ((status === 429 || status === 503) && options.retryAfterMs !== undefined) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/** Builds the single bounded JSON 503 envelope shared by `/readyz` and fleet ingress error mapping. */
export function makeUnavailableError(
  requestId: string,
  options: { reason?: string; retryAfterMs?: number; extra?: Record<string, unknown> } = {},
): Response {
  const retryAfterMs = options.retryAfterMs ?? DEFAULT_UNAVAILABLE_RETRY_AFTER_MS;
  const reason = (options.reason ?? "intent_store_unavailable").slice(0, MAX_ERROR_REASON_LENGTH);
  const body = {
    ...options.extra,
    error: {
      code: "service_unavailable" as const,
      reason,
      retryable: true,
      retryAfterMs,
      requestId,
      traceId: requestId,
    },
  };
  return jsonResponse(503, body, requestId, {
    "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });
}

export function isAllowedRouterOrigin(req: Request, publicOrigin: URL): boolean {
  const rawOrigin = req.headers.get("origin");
  if (!rawOrigin) return true;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.origin === publicOrigin.origin) return true;
    const reqHost = req.headers.get("host");
    return Boolean(reqHost && parsed.host === reqHost);
  } catch {
    return false;
  }
}

export function extractBearer(req: Request): string | undefined {
  const auth = req.headers.get("authorization");
  if (!auth) return undefined;
  const val = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return val && val.length > 0 ? val : undefined;
}

export async function readBodyCapped(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; status: 413; reason: string }> {
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await req.body?.cancel("payload_too_large").catch(() => {});
      return { ok: false, status: 413, reason: "request_body_too_large" };
    }
  }
  if (!req.body) return { ok: true, bytes: new Uint8Array(new ArrayBuffer(0)) };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        return { ok: false, status: 413, reason: "request_body_too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

/** Passes `body` through unbuffered, erroring (and flagging `state.over`) once it exceeds `maxBytes`. */
function cappedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  state: { over: boolean },
): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          state.over = true;
          controller.error(new Error("request_body_too_large"));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

function rewriteControlReplyForHandle(
  raw: unknown,
  handle: string,
  daemonLeaseId: string,
  publicOrigin: string,
): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.leaseId === daemonLeaseId) obj.leaseId = handle;
  const endpointRaw = obj.endpoint;
  if (endpointRaw && typeof endpointRaw === "object" && !Array.isArray(endpointRaw)) {
    const endpoint = { ...(endpointRaw as Record<string, unknown>) };
    if (endpoint.leaseId === daemonLeaseId) endpoint.leaseId = handle;
    const scope = endpoint.scope;
    if (scope === "cdp_owner" || scope === "cdp_observer") {
      endpoint.cdpBasePath = HTTP_V1_ROUTES.leaseCdpBase(handle);
      endpoint.discoveryPath = HTTP_V1_ROUTES.leaseCdpVersion(handle);
      endpoint.wsPath = HTTP_V1_ROUTES.leaseCdpWs(handle);
    } else if (scope === "live_view") {
      endpoint.url = `${publicOrigin}${HTTP_V1_ROUTES.leaseLive(handle)}`;
      endpoint.livePath = HTTP_V1_ROUTES.leaseLive(handle);
      endpoint.streamPath = HTTP_V1_ROUTES.leaseLiveStream(handle);
      endpoint.framePath = HTTP_V1_ROUTES.leaseLiveFrame(handle);
      endpoint.inputPath = HTTP_V1_ROUTES.leaseLiveInput(handle);
    }
    obj.endpoint = endpoint;
  }
  const ticketRaw = obj.ticket;
  if (ticketRaw && typeof ticketRaw === "object" && !Array.isArray(ticketRaw)) {
    const ticket = { ...(ticketRaw as Record<string, unknown>) };
    if (typeof ticket.token === "string" && ticket.token.length > 0) {
      const wsOrigin = publicOrigin.replace(/^http/i, "ws");
      const qs = `?ticket=${encodeURIComponent(ticket.token)}`;
      ticket.discoveryUrl = `${publicOrigin}${HTTP_V1_ROUTES.leaseCdpBase(handle)}${qs}`;
      ticket.wsUrl = `${wsOrigin}${HTTP_V1_ROUTES.leaseCdpWs(handle)}${qs}`;
    }
    obj.ticket = ticket;
  }
  return obj;
}

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "if-match",
  "idempotency-key",
  "accept",
  CATALOG_VERSION_HEADER,
  "x-belljar-state",
  UPLOAD_FILENAME_HEADER,
];
// Live-view responses keep their security/stream headers (CSP, mode); never add X-Frame-Options.
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "retry-after",
  CATALOG_VERSION_HEADER,
  "content-security-policy",
  "referrer-policy",
  "x-content-type-options",
  "x-belljar-live-view",
  "x-belljar-recording",
  "content-disposition",
  "etag",
  TRACE_SHA256_HEADER,
  TRACE_PUBKEY_HEADER,
];

/**
 * After an owner reboot (new bootId) its in-memory leases and grants are gone: a 404/410, or a 401
 * `unknown_grant` for a grant bearer, means the lease died with the old boot. Other 401s (missing or
 * malformed credentials, bad API keys) stay authentication failures.
 */
async function lostWithDeadBoot(req: Request, res: Response): Promise<boolean> {
  if (res.status === 404 || res.status === 410) return true;
  if (res.status !== 401 || !extractBearer(req)?.startsWith("belljar_g1_")) return false;
  try {
    const body = (await res.clone().json()) as Partial<WireErrorBody> | null;
    return body?.error?.reason === "unknown_grant";
  } catch (error) {
    debuglog("belljar")(`proxy: unreadable 401 body: ${String(error)}`);
    return false;
  }
}

export interface ForwardLeaseRequest {
  readonly req: Request;
  readonly url: URL;
  readonly requestId: string;
  /** Signed public route handle the client addressed. */
  readonly handle: string;
  readonly subPath: string;
  readonly owner: { readonly origin: URL; readonly leaseId: string };
  /** Router-minted daemon auth for API-key routes; null forwards the client's own Authorization. */
  readonly daemonAuth: Record<string, string> | null;
  /** The owning node now reports a different bootId, so its 404/410 means the lease died with it. */
  readonly bootEpochChanged: boolean;
  readonly maxBodyBytes: number;
  readonly fetch: typeof globalThis.fetch;
  readonly publicOrigin: () => URL;
}

/**
 * Forwards one lease-scoped HTTP request pinned to the owning node, then rewrites daemon lease ids
 * and CDP websocket URLs onto the signed handle. All other response bodies stream through unbuffered.
 */
export async function forwardLeaseRequest(params: ForwardLeaseRequest): Promise<Response> {
  const { req, requestId, handle, subPath, owner } = params;
  const upstreamUrl = `${owner.origin.origin}/v1/leases/${encodeURIComponent(owner.leaseId)}${subPath}${params.url.search}`;
  const forwardHeaders = new Headers();
  for (const h of FORWARDED_REQUEST_HEADERS) {
    const v = req.headers.get(h);
    if (v !== null) forwardHeaders.set(h, v);
  }
  if (params.daemonAuth) {
    for (const [k, v] of Object.entries(params.daemonAuth)) {
      forwardHeaders.set(k, v);
    }
  } else {
    const rawAuth = req.headers.get("authorization");
    if (rawAuth !== null) forwardHeaders.set("authorization", rawAuth);
  }

  let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | undefined;
  const uploadCap = { over: false };
  if (req.method === "POST" && subPath === "/uploads") {
    // Uploads stream up to 100 MiB raw (10 MiB legacy JSON base64). Only grant holders may send that much,
    // and the router never buffers it, so the owning daemon authenticates the grant before writing any.
    if (!extractBearer(req)?.startsWith("belljar_g1_")) {
      await req.body?.cancel("unauthorized").catch(() => {});
      return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_or_missing_grant" });
    }
    if (params.bootEpochChanged) {
      // The owner rebooted, so its grants are gone: refuse before streaming the upload to a dead lease.
      await req.body
        ?.cancel("lease_lost")
        .catch((error: unknown) => debuglog("belljar")(`proxy: upload cancel failed: ${String(error)}`));
      return makeRouterError(410, "lease_lost", requestId, { reason: "owner_boot_lost" });
    }
    const json = req.headers.get("content-type")?.toLowerCase().includes("application/json");
    const cap = json ? MAX_JSON_UPLOAD_BODY_BYTES : WIRE_LIMITS.MAX_UPLOAD_BYTES;
    const declared = Number.parseInt(req.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(declared) && declared > cap) {
      await req.body?.cancel("payload_too_large").catch(() => {});
      return makeRouterError(413, "payload_too_large", requestId, { reason: "request_body_too_large" });
    }
    if (req.body) body = cappedStream(req.body, cap, uploadCap);
  } else if (req.method !== "GET" && req.method !== "HEAD") {
    const bodyRead = await readBodyCapped(req, params.maxBodyBytes);
    if (!bodyRead.ok) {
      return makeRouterError(413, "payload_too_large", requestId, { reason: bodyRead.reason });
    }
    if (bodyRead.bytes.byteLength > 0) body = bodyRead.bytes;
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await params.fetch(upstreamUrl, {
      method: req.method,
      headers: forwardHeaders,
      redirect: "error",
      ...(body ? { body, duplex: "half" } : {}),
    } as RequestInit);
  } catch {
    if (uploadCap.over) {
      return makeRouterError(413, "payload_too_large", requestId, { reason: "request_body_too_large" });
    }
    return makeRouterError(503, "owner_unreachable", requestId, { reason: "owner_node_unreachable" });
  }

  if (params.bootEpochChanged && (await lostWithDeadBoot(req, upstreamRes))) {
    await upstreamRes.body
      ?.cancel("lease_lost")
      .catch((error: unknown) =>
        debuglog("belljar")(`proxy: dead-boot body cancel failed: ${String(error)}`),
      );
    return makeRouterError(410, "lease_lost", requestId, { reason: "owner_boot_lost" });
  }

  const respHeaders = new Headers();
  respHeaders.set("cache-control", "no-store");
  respHeaders.set("x-request-id", upstreamRes.headers.get("x-request-id") ?? requestId);
  for (const h of FORWARDED_RESPONSE_HEADERS) {
    const v = upstreamRes.headers.get(h);
    if (v) respHeaders.set(h, v);
  }

  if (upstreamRes.status === 204) return new Response(null, { status: 204, headers: respHeaders });

  // Rewrite control grant endpoints to use the signed route handle rather than raw daemon leaseId.
  if (upstreamRes.ok && req.method === "POST" && subPath === "/control") {
    let json: unknown;
    try {
      json = await upstreamRes.json();
    } catch {
      return makeRouterError(502, "action_unknown_after_dispatch", requestId, {
        reason: "owner_control_response_lost",
        retryable: false,
      });
    }
    const rewritten = rewriteControlReplyForHandle(json, handle, owner.leaseId, params.publicOrigin().origin);
    return new Response(JSON.stringify(rewritten), { status: upstreamRes.status, headers: respHeaders });
  }

  // Rewrite webSocketDebuggerUrl on CDP discovery to router's public origin + signed handle
  // using the shared discovery path normalizer.
  const discovery = matchCdpDiscoveryPath(subPath, "/cdp");
  if (upstreamRes.ok && discovery) {
    const pub = params.publicOrigin();
    const wsProto = pub.protocol === "https:" ? "wss:" : "ws:";
    const rawTicket = !req.headers.get("authorization")
      ? params.url.searchParams.get("ticket")?.trim()
      : undefined;
    const ticketSuffix =
      rawTicket && isLoopbackHost(pub.hostname) && isLoopbackHost(params.url.hostname)
        ? `?ticket=${encodeURIComponent(rawTicket)}`
        : "";
    const publicWsUrl = `${wsProto}//${pub.host}${HTTP_V1_ROUTES.leaseCdpWs(handle)}${ticketSuffix}`;
    let json: unknown;
    try {
      json = await upstreamRes.json();
    } catch {
      return makeRouterError(502, "owner_unreachable", requestId, {
        reason: "owner_response_unreadable",
        retryable: false,
      });
    }
    if (discovery === "version" && json && typeof json === "object") {
      (json as Record<string, unknown>).webSocketDebuggerUrl = publicWsUrl;
    } else if (discovery === "list" && Array.isArray(json)) {
      for (const item of json) {
        if (item && typeof item === "object")
          (item as Record<string, unknown>).webSocketDebuggerUrl = publicWsUrl;
      }
    }
    return new Response(JSON.stringify(json), { status: upstreamRes.status, headers: respHeaders });
  }

  if (upstreamRes.ok && req.method === "GET" && subPath === "/live/stream") {
    return wrapProxyLiveStreamResponse(upstreamRes, respHeaders);
  }
  // Pass-through bodies keep their declared length so clients can refuse an oversized download up front.
  const length = upstreamRes.headers.get("content-length");
  if (length && !upstreamRes.headers.has("content-encoding")) respHeaders.set("content-length", length);
  return new Response(upstreamRes.body, { status: upstreamRes.status, headers: respHeaders });
}

export {
  cdpUpgradeData,
  createWsProxy,
  type RouterWsData,
  resolveCdpWsAuth,
  type WsProxyLimits,
  type WsProxyStats,
} from "./ws-proxy.ts";
