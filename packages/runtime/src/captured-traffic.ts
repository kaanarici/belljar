import { debuglog } from "node:util";
import type { CapturedApiExchange } from "@belljar/contracts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { redactRecordHeaders, sanitizeJsonValue, sanitizeUrlAndQuery } from "./network-redaction.ts";

export const DEFAULT_MAX_CAPTURED_EXCHANGES = 500;
export const DEFAULT_MAX_CAPTURED_EXCHANGE_BYTES = 16 * 1024 * 1024;

const NON_SETTLE_RESOURCE_TYPES = new Set(["eventsource", "websocket", "media", "ping", "beacon"]);
export const STREAMING_CONTENT_TYPE_PATTERN =
  /text\/event-stream|application\/x-ndjson|multipart\/x-mixed-replace/i;
const NON_SETTLE_URL_PATH_PATTERN =
  /(?:^|\/)(?:analytics|telemetry|beacon|collect|metrics|heartbeat|ping|sse|stream|events)(?:\/|$|\?)/i;
/** Browser-initiated icon/manifest fetches are never caused by an action and never back an API. */
const FAVICON_PATH_PATTERN = /(?:^|\/)(?:favicon\.ico|apple-touch-icon[^/]*|site\.webmanifest)$/i;
/** Subresource types whose JSON content-type (often a JSON 404 body) never makes them an API call. */
const PASSIVE_RESOURCE_TYPES = new Set([
  "image",
  "font",
  "stylesheet",
  "media",
  "script",
  "manifest",
  "texttrack",
  "cspviolationreport",
  "preflight",
]);

/** Internal per-exchange metadata kept off the public `CapturedApiExchange` wire type. */
export interface ExchangeMeta {
  seq: number;
  resourceType: string;
  startedAtMs: number;
}

export type CapturedExchangeMeta = ExchangeMeta;

/** A captured exchange tagged with the CDP resource type of the request that produced it. */
export type ObservedApiExchange = CapturedApiExchange & { resourceType: string };

/** Synchronous request lifecycle view for positive-evidence settlement (includes in-flight and failed). */
export interface ObservedRequestOutcome {
  readonly seq: number;
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly origin: string;
  readonly resourceType: string;
  readonly startedAtMs: number;
  readonly isApiCandidate: boolean;
  readonly isStreaming: boolean;
  readonly isSettleIgnored: boolean;
  readonly status?: number;
  readonly finished: boolean;
  readonly failed: boolean;
  readonly canceled: boolean;
  readonly errorText?: string;
  readonly completedAtMs?: number;
}

export interface CapturedTrafficOptions {
  readonly maxExchanges?: number;
  readonly maxExchangeBytes?: number;
}

export interface TrackedPendingRequest {
  seq: number;
  requestId: string;
  method: string;
  rawUrl: string;
  origin: string;
  resourceType: string;
  startedAtMs: number;
  requestHeaders: Record<string, string>;
  hasAuthHeader: boolean;
  hasPostData: boolean;
  postData?: string;
  status?: number;
  contentType?: string;
  responseHeaders: Record<string, string>;
  isApiCandidate: boolean;
  isStreaming: boolean;
  isSettleIgnored: boolean;
  /** Passive asset or favicon: a JSON content-type never promotes it to an API candidate. */
  isPassive: boolean;
}

/** xhr/fetch are always API candidates; other non-passive types only for a non-error JSON response. */
export function shouldPromoteJsonResponse(req: TrackedPendingRequest, status?: number): boolean {
  return !req.isPassive && (status ?? 0) < 400;
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

function estimateValueBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
  } catch {
    debuglog("belljar")("captured-traffic: Could not serialize value for byte estimate");
    return 0;
  }
}

export function estimateExchangeBytes(exchange: CapturedApiExchange): number {
  try {
    return Buffer.byteLength(JSON.stringify(exchange), "utf8");
  } catch {
    debuglog("belljar")("captured-traffic: Could not serialize exchange for byte estimate");
    return Math.max(0, exchange.responseBytes) + Buffer.byteLength(exchange.url, "utf8") + 256;
  }
}

function truncateBodyIfSmaller(body: unknown): { value: unknown; changed: boolean } {
  const originalBytes = estimateValueBytes(body);
  const marker = { __truncated: true as const, bytes: originalBytes };
  if (estimateValueBytes(marker) < originalBytes) {
    return { value: marker, changed: true };
  }
  return { value: body, changed: false };
}

function withoutBodies(exchange: CapturedApiExchange): CapturedApiExchange {
  return {
    requestId: exchange.requestId,
    method: exchange.method,
    url: exchange.url,
    origin: exchange.origin,
    pathname: exchange.pathname,
    queryParams: exchange.queryParams,
    status: exchange.status,
    contentType: exchange.contentType,
    requestHeaders: exchange.requestHeaders,
    responseHeaders: exchange.responseHeaders,
    responseBytes: exchange.responseBytes,
    durationMs: exchange.durationMs,
    authRequired: exchange.authRequired,
    capturedAtMs: exchange.capturedAtMs,
  };
}

function clipField(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
}

function boundExchangeToByteLimit(
  exchange: CapturedApiExchange,
  maxBytes: number,
): { exchange: CapturedApiExchange; bytes: number } | null {
  let bytes = estimateExchangeBytes(exchange);
  if (bytes <= maxBytes) return { exchange, bytes };

  const bounded: CapturedApiExchange = { ...exchange };
  const bodyKeys: Array<"responseBody" | "requestBody"> = [];
  if (bounded.responseBody !== undefined) bodyKeys.push("responseBody");
  if (bounded.requestBody !== undefined) bodyKeys.push("requestBody");

  bodyKeys.sort((a, b) => estimateValueBytes(bounded[b]) - estimateValueBytes(bounded[a]));
  for (const key of bodyKeys) {
    const { value, changed } = truncateBodyIfSmaller(bounded[key]);
    if (!changed) continue;
    bounded[key] = value;
    bytes = estimateExchangeBytes(bounded);
    if (bytes <= maxBytes) return { exchange: bounded, bytes };
  }

  const metadataOnly = withoutBodies(bounded);
  bytes = estimateExchangeBytes(metadataOnly);
  if (bytes <= maxBytes) return { exchange: metadataOnly, bytes };

  const minimalHeaders: CapturedApiExchange = {
    ...metadataOnly,
    requestHeaders: {},
    responseHeaders: {},
    queryParams: {},
  };
  bytes = estimateExchangeBytes(minimalHeaders);
  if (bytes <= maxBytes) return { exchange: minimalHeaders, bytes };

  const maxFieldChars = Math.max(16, Math.floor(maxBytes / 24));
  const clipped: CapturedApiExchange = {
    ...minimalHeaders,
    url: clipField(minimalHeaders.url, maxFieldChars),
    pathname: clipField(minimalHeaders.pathname, maxFieldChars),
    origin: clipField(minimalHeaders.origin, maxFieldChars),
    contentType: clipField(minimalHeaders.contentType, maxFieldChars),
    requestId: clipField(minimalHeaders.requestId, maxFieldChars),
  };
  bytes = estimateExchangeBytes(clipped);
  return bytes <= maxBytes ? { exchange: clipped, bytes } : null;
}

export class CapturedTraffic {
  lastActivityMs = Date.now();
  readonly exchanges: CapturedApiExchange[] = [];
  readonly exchangeMeta = new WeakMap<CapturedApiExchange, ExchangeMeta>();
  readonly redactedFields = new Set<string>();
  readonly inFlight = new Map<string, TrackedPendingRequest>();
  readonly outcomes: ObservedRequestOutcome[] = [];
  reqSeq = 0;

  private readonly maxExchanges: number;
  private readonly maxExchangeBytes: number;
  private readonly exchangeSizes: number[] = [];
  private totalBytes = 0;
  private evictedCount = 0;

  constructor(options: CapturedTrafficOptions = {}) {
    this.maxExchanges = normalizeLimit(options.maxExchanges, DEFAULT_MAX_CAPTURED_EXCHANGES);
    this.maxExchangeBytes = normalizeLimit(options.maxExchangeBytes, DEFAULT_MAX_CAPTURED_EXCHANGE_BYTES);
  }

  get totalCapturedCount(): number {
    return this.evictedCount + this.exchanges.length;
  }

  get evictedExchangeCount(): number {
    return this.evictedCount;
  }

  get retainedBytes(): number {
    return this.totalBytes;
  }

  pushExchange(exchange: CapturedApiExchange, meta: CapturedExchangeMeta): void {
    const bounded = boundExchangeToByteLimit(exchange, this.maxExchangeBytes);
    if (!bounded) {
      this.evictedCount += this.exchanges.length + 1;
      this.exchanges.length = 0;
      this.exchangeSizes.length = 0;
      this.totalBytes = 0;
      return;
    }

    const { exchange: stored, bytes } = bounded;
    this.exchanges.push(stored);
    this.exchangeSizes.push(bytes);
    this.exchangeMeta.set(stored, meta);
    this.totalBytes += bytes;

    let dropCount = 0;
    let retainedCount = this.exchanges.length;
    let retainedBytes = this.totalBytes;
    while (
      retainedCount > 1 &&
      (retainedCount > this.maxExchanges || retainedBytes > this.maxExchangeBytes)
    ) {
      retainedBytes -= this.exchangeSizes[dropCount] ?? 0;
      dropCount += 1;
      retainedCount -= 1;
    }
    if (dropCount > 0) {
      this.exchanges.splice(0, dropCount);
      this.exchangeSizes.splice(0, dropCount);
      this.totalBytes = Math.max(0, retainedBytes);
      this.evictedCount += dropCount;
    }
  }

  sliceExchanges(sinceIndex = 0): CapturedApiExchange[] {
    const normalized = Number.isFinite(sinceIndex) ? Math.floor(sinceIndex) : 0;
    const localIdx = Math.max(0, normalized - this.evictedCount);
    return this.exchanges.slice(localIdx);
  }

  observedSince(sinceSeq: number): ObservedApiExchange[] {
    const out: ObservedApiExchange[] = [];
    for (const exchange of this.exchanges) {
      const meta = this.exchangeMeta.get(exchange);
      if (meta && meta.seq > sinceSeq) out.push({ ...exchange, resourceType: meta.resourceType });
    }
    return out;
  }

  recordOutcome(
    tracked: TrackedPendingRequest,
    failed: boolean,
    canceled: boolean,
    errorText?: string,
  ): void {
    const { url } = sanitizeUrlAndQuery(tracked.rawUrl, this.redactedFields);
    this.outcomes.push({
      seq: tracked.seq,
      requestId: tracked.requestId,
      method: tracked.method,
      url,
      origin: tracked.origin,
      resourceType: tracked.resourceType,
      startedAtMs: tracked.startedAtMs,
      isApiCandidate: tracked.isApiCandidate,
      isStreaming: tracked.isStreaming,
      isSettleIgnored: tracked.isSettleIgnored,
      ...(tracked.status !== undefined ? { status: tracked.status } : {}),
      finished: !failed,
      failed,
      canceled,
      ...(errorText ? { errorText } : {}),
      completedAtMs: Date.now(),
    });
    if (this.outcomes.length > 256) {
      this.outcomes.shift();
    }
  }

  outcomesSince(sinceSeq: number): ObservedRequestOutcome[] {
    const out: ObservedRequestOutcome[] = [];
    for (const rec of this.outcomes) {
      if (rec.seq > sinceSeq) out.push(rec);
    }
    for (const req of this.inFlight.values()) {
      if (req.seq <= sinceSeq) continue;
      const { url } = sanitizeUrlAndQuery(req.rawUrl, this.redactedFields);
      out.push({
        seq: req.seq,
        requestId: req.requestId,
        method: req.method,
        url,
        origin: req.origin,
        resourceType: req.resourceType,
        startedAtMs: req.startedAtMs,
        isApiCandidate: req.isApiCandidate,
        isStreaming: req.isStreaming,
        isSettleIgnored: req.isSettleIgnored,
        ...(req.status !== undefined ? { status: req.status } : {}),
        finished: false,
        failed: false,
        canceled: false,
      });
    }
    return out;
  }
  observeRequests(bridge: CdpSessionBridge, onRequest: () => void) {
    return bridge.on("Network.requestWillBeSent", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const req = params.request as
        | {
            url?: string;
            method?: string;
            headers?: Record<string, string>;
            hasPostData?: boolean;
            postData?: string;
          }
        | undefined;
      if (!requestId || !req?.url) return;
      if (req.url.startsWith("data:") || req.url.startsWith("blob:")) return;

      const resourceType = String(params.type ?? "Other").toLowerCase();
      const { headers, redacted, hasAuthHeader } = redactRecordHeaders(req.headers ?? {});
      for (const field of redacted) this.redactedFields.add(field);

      let parsedOrigin = "";
      let parsedPath = "";
      try {
        const parsed = new URL(req.url);
        parsedOrigin = parsed.origin;
        parsedPath = parsed.pathname;
      } catch {
        // ignore invalid URL

        debuglog("belljar")("captured-traffic: Could not parse request path");
      }

      const acceptHeader = headers.accept ?? "";
      const isStreaming =
        resourceType === "eventsource" ||
        resourceType === "websocket" ||
        STREAMING_CONTENT_TYPE_PATTERN.test(acceptHeader);
      const isFavicon = FAVICON_PATH_PATTERN.test(parsedPath);
      const isSettleIgnored =
        isStreaming ||
        isFavicon ||
        NON_SETTLE_RESOURCE_TYPES.has(resourceType) ||
        NON_SETTLE_URL_PATH_PATTERN.test(parsedPath);

      this.reqSeq += 1;
      this.lastActivityMs = Date.now();
      this.inFlight.set(requestId, {
        seq: this.reqSeq,
        requestId,
        method: (req.method ?? "GET").toUpperCase(),
        rawUrl: req.url,
        origin: parsedOrigin,
        resourceType,
        startedAtMs: Date.now(),
        requestHeaders: headers,
        hasAuthHeader,
        hasPostData: Boolean(req.hasPostData),
        ...(typeof req.postData === "string" ? { postData: req.postData } : {}),
        responseHeaders: {},
        isApiCandidate: resourceType === "xhr" || resourceType === "fetch",
        isStreaming,
        isSettleIgnored,
        isPassive: isFavicon || PASSIVE_RESOURCE_TYPES.has(resourceType),
      });
      onRequest();
    });
  }

  async captureExchangeBodies(
    bridge: CdpSessionBridge,
    tracked: TrackedPendingRequest,
    encodedLen: number,
  ): Promise<void> {
    let rawResponseBody = "";
    try {
      const resBody = await bridge.send<{ body?: string; base64Encoded?: boolean }>(
        "Network.getResponseBody",
        { requestId: tracked.requestId },
      );
      if (typeof resBody.body === "string") {
        rawResponseBody = resBody.base64Encoded
          ? Buffer.from(resBody.body, "base64").toString("utf8")
          : resBody.body;
      }
    } catch {
      // Body may be unavailable for empty 204/304 or redirected responses.

      debuglog("belljar")("captured-traffic: Response body unavailable");
    }

    let rawRequestBody = tracked.postData;
    if (tracked.hasPostData && !rawRequestBody) {
      try {
        const postRes = await bridge.send<{ postData?: string }>("Network.getRequestPostData", {
          requestId: tracked.requestId,
        });
        rawRequestBody = postRes.postData;
      } catch {
        // ignore

        debuglog("belljar")("captured-traffic: Request body unavailable");
      }
    }

    const parsedResponse = tryParseJson(rawResponseBody);
    const isJson = (tracked.contentType ?? "").toLowerCase().includes("json") || parsedResponse.ok;
    if (!isJson && tracked.resourceType !== "xhr" && tracked.resourceType !== "fetch") {
      return;
    }

    const sanitizedResponse = parsedResponse.ok
      ? sanitizeJsonValue(parsedResponse.value, this.redactedFields)
      : rawResponseBody.length > 0
        ? rawResponseBody.slice(0, 4_096)
        : undefined;

    let sanitizedRequest: unknown;
    if (rawRequestBody) {
      const parsedReq = tryParseJson(rawRequestBody);
      sanitizedRequest = parsedReq.ok
        ? sanitizeJsonValue(parsedReq.value, this.redactedFields)
        : rawRequestBody.slice(0, 2_048);
    }

    const { url, origin, pathname, queryParams } = sanitizeUrlAndQuery(tracked.rawUrl, this.redactedFields);
    const status = tracked.status ?? 0;

    const exchange: CapturedApiExchange = {
      requestId: tracked.requestId,
      method: tracked.method,
      url,
      origin,
      pathname,
      queryParams,
      status,
      contentType: tracked.contentType ?? "application/octet-stream",
      requestHeaders: tracked.requestHeaders,
      responseHeaders: tracked.responseHeaders,
      ...(sanitizedRequest !== undefined ? { requestBody: sanitizedRequest } : {}),
      ...(sanitizedResponse !== undefined ? { responseBody: sanitizedResponse } : {}),
      responseBytes: rawResponseBody ? Buffer.byteLength(rawResponseBody, "utf8") : encodedLen,
      durationMs: Math.max(0, Date.now() - tracked.startedAtMs),
      authRequired: tracked.hasAuthHeader || status === 401 || status === 403,
      capturedAtMs: Date.now(),
    };
    this.pushExchange(exchange, {
      seq: tracked.seq,
      resourceType: tracked.resourceType,
      startedAtMs: tracked.startedAtMs,
    });
  }
}
