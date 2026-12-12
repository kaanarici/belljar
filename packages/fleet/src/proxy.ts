// SPDX-License-Identifier: Apache-2.0
import { HTTP_V1_ROUTES, type WireErrorBody, type WireErrorCode, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket, WebSocketHandler } from "bun";

const NO_STORE_JSON = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

/** Base64 of the daemon's 10 MiB upload cap plus JSON envelope slack. */
export const MAX_UPLOAD_JSON_BYTES = Math.ceil((10 * 1024 * 1024) / 3) * 4 + 4096;

export function jsonResponse(
  status: number,
  body: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE_JSON, "x-request-id": requestId, ...extraHeaders },
  });
}

export function makeRouterError(
  status: number,
  code: WireErrorCode,
  requestId: string,
  options: { reason?: string; retryAfterMs?: number } = {},
): Response {
  const body: WireErrorBody = {
    error: {
      code,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      requestId,
    },
  };
  const headers: Record<string, string> = { ...NO_STORE_JSON, "x-request-id": requestId };
  if (status === 429 && options.retryAfterMs !== undefined) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status, headers });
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
  if (!req.body) {
    return { ok: true, bytes: new Uint8Array(new ArrayBuffer(0)) };
  }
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
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const obj = { ...(raw as Record<string, unknown>) };
  if (obj.leaseId === daemonLeaseId) {
    obj.leaseId = handle;
  }
  const endpointRaw = obj.endpoint;
  if (endpointRaw && typeof endpointRaw === "object" && !Array.isArray(endpointRaw)) {
    const endpoint = { ...(endpointRaw as Record<string, unknown>) };
    if (endpoint.leaseId === daemonLeaseId) {
      endpoint.leaseId = handle;
    }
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
  return obj;
}

const FORWARDED_REQUEST_HEADERS = ["content-type", "if-match", "idempotency-key", "accept"];
// Live-view responses keep their security/stream headers (CSP, mode); never add X-Frame-Options.
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "retry-after",
  "content-security-policy",
  "referrer-policy",
  "x-content-type-options",
  "x-belljar-live-view",
  "content-disposition",
];
const CDP_DISCOVERY_PATHS = new Set(["/cdp/json/version", "/cdp/json/list", "/cdp/json"]);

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
 * and CDP websocket URLs onto the signed handle. SSE and downloads stream through unbuffered.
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
    // Uploads carry up to 10 MiB of base64. Only grant holders may send that much, and the router
    // streams it so the owning daemon authenticates the grant before any of it is buffered.
    if (!extractBearer(req)?.startsWith("belljar_g1_")) {
      await req.body?.cancel("unauthorized").catch(() => {});
      return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_or_missing_grant" });
    }
    const declared = Number.parseInt(req.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_JSON_BYTES) {
      await req.body?.cancel("payload_too_large").catch(() => {});
      return makeRouterError(413, "payload_too_large", requestId, { reason: "request_body_too_large" });
    }
    if (req.body) body = cappedStream(req.body, MAX_UPLOAD_JSON_BYTES, uploadCap);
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

  // If node rebooted (new bootId) and lost in-memory lease (404/410), surface authoritative 410 lease_lost.
  if (params.bootEpochChanged && (upstreamRes.status === 404 || upstreamRes.status === 410)) {
    return makeRouterError(410, "lease_lost", requestId, { reason: "owner_boot_lost" });
  }

  const respHeaders = new Headers();
  respHeaders.set("cache-control", "no-store");
  respHeaders.set("x-request-id", upstreamRes.headers.get("x-request-id") ?? requestId);
  for (const h of FORWARDED_RESPONSE_HEADERS) {
    const v = upstreamRes.headers.get(h);
    if (v) respHeaders.set(h, v);
  }

  if (upstreamRes.status === 204) {
    return new Response(null, { status: 204, headers: respHeaders });
  }

  // Rewrite control grant endpoints to use the signed route handle rather than raw daemon leaseId.
  if (upstreamRes.ok && req.method === "POST" && subPath === "/control") {
    const json = await upstreamRes.json();
    const rewritten = rewriteControlReplyForHandle(json, handle, owner.leaseId, params.publicOrigin().origin);
    return new Response(JSON.stringify(rewritten), { status: upstreamRes.status, headers: respHeaders });
  }

  // Rewrite webSocketDebuggerUrl on CDP discovery to router's public origin + signed handle
  // (accept optional trailing slash for Playwright connectOverCDP)
  const normalizedSubPath = subPath.endsWith("/") && subPath.length > 1 ? subPath.slice(0, -1) : subPath;
  if (upstreamRes.ok && CDP_DISCOVERY_PATHS.has(normalizedSubPath)) {
    const pub = params.publicOrigin();
    const wsProto = pub.protocol === "https:" ? "wss:" : "ws:";
    const publicWsUrl = `${wsProto}//${pub.host}${HTTP_V1_ROUTES.leaseCdpWs(handle)}`;
    const json = await upstreamRes.json();
    if (normalizedSubPath === "/cdp/json/version" && json && typeof json === "object") {
      (json as Record<string, unknown>).webSocketDebuggerUrl = publicWsUrl;
    } else if (normalizedSubPath !== "/cdp/json/version" && Array.isArray(json)) {
      for (const item of json) {
        if (item && typeof item === "object") {
          (item as Record<string, unknown>).webSocketDebuggerUrl = publicWsUrl;
        }
      }
    }
    return new Response(JSON.stringify(json), { status: upstreamRes.status, headers: respHeaders });
  }

  // Stream SSE frames and file downloads through unbuffered; client disconnect cancels the upstream body.
  const streamed = subPath === "/live/stream" || subPath.startsWith("/downloads/");
  if (upstreamRes.ok && req.method === "GET" && streamed && upstreamRes.body) {
    if (subPath === "/live/stream") respHeaders.set("x-accel-buffering", "no");
    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: respHeaders });
  }

  return new Response(await upstreamRes.arrayBuffer(), { status: upstreamRes.status, headers: respHeaders });
}

export interface RouterWsData {
  readonly upstreamUrl: string;
  readonly authorization: string;
  upstream?: WebSocket;
  connectTimer?: ReturnType<typeof setTimeout>;
  pingTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
  pendingBytes: number;
  readonly pendingFrames: Array<{ payload: string | Uint8Array<ArrayBuffer>; byteLength: number }>;
}

/** Upgrade payload pinning a client CDP socket to the owning node's daemon-side lease socket. */
export function cdpUpgradeData(owner: { origin: URL; leaseId: string }, grantBearer: string): RouterWsData {
  const proto = owner.origin.protocol === "https:" ? "wss:" : "ws:";
  return {
    upstreamUrl: `${proto}//${owner.origin.host}${HTTP_V1_ROUTES.leaseCdpWs(owner.leaseId)}`,
    authorization: `Bearer ${grantBearer}`,
    closed: false,
    pendingBytes: 0,
    pendingFrames: [],
  };
}

export interface WsProxyLimits {
  readonly maxPreOpenFrames: number;
  readonly maxPreOpenBytes: number;
  readonly maxWsMessageBytes: number;
  readonly maxWsBufferedBytes: number;
  readonly wsConnectTimeoutMs: number;
  /** Idle WebSocket keepalive ping interval in ms (default 30,000; 0 disables). */
  readonly wsPingIntervalMs?: number;
}

export interface WsProxyStats {
  active: number;
  total: number;
  readonly closesByCode: Map<string, number>;
}

function wsMessageByteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data, "utf8");
  if (data instanceof Uint8Array) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  return 0;
}

const isAppCloseCode = (code: number): boolean => code >= 1000 && code <= 4999;

/**
 * Bidirectional CDP WebSocket relay with a bounded pre-open queue, per-message caps, and backpressure
 * teardown on both legs. Every close path funnels through one idempotent pair teardown.
 */
export function createWsProxy(limits: WsProxyLimits): {
  readonly handlers: WebSocketHandler<RouterWsData>;
  readonly stats: WsProxyStats;
} {
  const { maxPreOpenFrames, maxPreOpenBytes, maxWsMessageBytes, maxWsBufferedBytes } = limits;
  const wsPingIntervalMs = limits.wsPingIntervalMs ?? 30_000;
  const stats: WsProxyStats = { active: 0, total: 0, closesByCode: new Map() };

  const clearPingTimer = (data: RouterWsData): void => {
    if (data.pingTimer) {
      clearTimeout(data.pingTimer);
      data.pingTimer = undefined;
    }
  };

  const resetPingTimer = (clientWs: ServerWebSocket<RouterWsData>): void => {
    const data = clientWs.data;
    clearPingTimer(data);
    if (data.closed || wsPingIntervalMs <= 0) return;
    data.pingTimer = setTimeout(() => {
      data.pingTimer = undefined;
      if (data.closed) return;
      try {
        clientWs.ping();
      } catch {
        teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "client_ping_failed");
        return;
      }
      resetPingTimer(clientWs);
    }, wsPingIntervalMs);
    data.pingTimer.unref?.();
  };

  const teardownWsPair = (clientWs: ServerWebSocket<RouterWsData>, code: number, reason: string): void => {
    const data = clientWs.data;
    if (data.closed) return;
    data.closed = true;
    clearPingTimer(data);
    stats.active = Math.max(0, stats.active - 1);
    const validCode = isAppCloseCode(code) ? code : WS_CLOSE_CODES.BACKPRESSURE;
    const codeKey = String(validCode);
    stats.closesByCode.set(codeKey, (stats.closesByCode.get(codeKey) ?? 0) + 1);
    if (data.connectTimer) {
      clearTimeout(data.connectTimer);
      data.connectTimer = undefined;
    }
    data.pendingFrames.length = 0;
    data.pendingBytes = 0;
    const upstream = data.upstream;
    if (
      upstream &&
      (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING)
    ) {
      try {
        upstream.close(validCode, reason);
      } catch {
        // ignore
      }
    }
    try {
      clientWs.close(validCode, reason);
    } catch {
      // ignore
    }
  };

  const handlers: WebSocketHandler<RouterWsData> = {
    maxPayloadLength: 2 * maxWsMessageBytes,
    backpressureLimit: maxWsBufferedBytes,
    closeOnBackpressureLimit: true,
    open(clientWs) {
      stats.active += 1;
      stats.total += 1;
      const data = clientWs.data;
      const upstream = new WebSocket(data.upstreamUrl, {
        headers: { authorization: data.authorization },
      } as unknown as string[]);
      data.upstream = upstream;

      data.connectTimer = setTimeout(() => {
        if (!data.closed && upstream.readyState !== WebSocket.OPEN) {
          teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_connect_timeout");
        }
      }, limits.wsConnectTimeoutMs);
      data.connectTimer.unref?.();
      resetPingTimer(clientWs);

      upstream.addEventListener("open", () => {
        if (data.connectTimer) {
          clearTimeout(data.connectTimer);
          data.connectTimer = undefined;
        }
        if (data.closed) {
          try {
            upstream.close(1000, "client_closed");
          } catch {
            // ignore
          }
          return;
        }
        const queued = data.pendingFrames.splice(0, data.pendingFrames.length);
        data.pendingBytes = 0;
        for (const frame of queued) {
          if (upstream.bufferedAmount + frame.byteLength > maxWsBufferedBytes) {
            teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "upstream_backpressure");
            return;
          }
          try {
            upstream.send(frame.payload);
          } catch {
            teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_send_failed");
            return;
          }
        }
      });
      upstream.addEventListener("message", (ev) => {
        if (data.closed) return;
        resetPingTimer(clientWs);
        const byteLength = wsMessageByteLength(ev.data);
        if (byteLength > maxWsMessageBytes) {
          teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "message_too_large");
          return;
        }
        if (clientWs.getBufferedAmount() + byteLength > maxWsBufferedBytes) {
          teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "client_backpressure");
          return;
        }
        try {
          let sent: number;
          if (typeof ev.data === "string") {
            sent = clientWs.send(ev.data);
          } else if (ev.data instanceof ArrayBuffer) {
            sent = clientWs.send(new Uint8Array(ev.data));
          } else if (ev.data instanceof Uint8Array) {
            sent = clientWs.send(ev.data);
          } else {
            return;
          }
          if (sent === 0 || (sent === -1 && clientWs.getBufferedAmount() > maxWsBufferedBytes)) {
            teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "client_backpressure");
          }
        } catch {
          teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "client_send_failed");
        }
      });
      upstream.addEventListener("close", (ev) => {
        teardownWsPair(
          clientWs,
          isAppCloseCode(ev.code) ? ev.code : WS_CLOSE_CODES.LEASE_ENDED,
          ev.reason || "upstream_closed",
        );
      });
      upstream.addEventListener("error", () => {
        teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_error");
      });
    },
    message(clientWs, message) {
      const data = clientWs.data;
      if (data.closed) return;
      resetPingTimer(clientWs);
      const byteLength = wsMessageByteLength(message);
      if (byteLength > maxWsMessageBytes) {
        teardownWsPair(clientWs, 1009, "message_too_large");
        return;
      }
      const payload: string | Uint8Array<ArrayBuffer> =
        typeof message === "string"
          ? message
          : (new Uint8Array(
              message instanceof Uint8Array
                ? message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength)
                : message,
            ) as Uint8Array<ArrayBuffer>);

      const upstream = data.upstream;
      if (upstream && upstream.readyState === WebSocket.OPEN) {
        if (upstream.bufferedAmount + byteLength > maxWsBufferedBytes) {
          teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "upstream_backpressure");
          return;
        }
        try {
          upstream.send(payload);
        } catch {
          teardownWsPair(clientWs, WS_CLOSE_CODES.SHUTDOWN, "upstream_send_failed");
        }
        return;
      }

      if (data.pendingFrames.length >= maxPreOpenFrames || data.pendingBytes + byteLength > maxPreOpenBytes) {
        teardownWsPair(clientWs, WS_CLOSE_CODES.BACKPRESSURE, "preopen_queue_overflow");
        return;
      }
      data.pendingFrames.push({ payload, byteLength });
      data.pendingBytes += byteLength;
    },
    pong(clientWs) {
      if (!clientWs.data.closed) resetPingTimer(clientWs);
    },
    close(clientWs, code, reason) {
      teardownWsPair(clientWs, isAppCloseCode(code) ? code : 1000, reason || "client_closed");
    },
  };
  return { handlers, stats };
}
