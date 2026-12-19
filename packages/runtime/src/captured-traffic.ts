import { debuglog } from "node:util";
import type { CapturedApiExchange } from "@belljar/contracts";
import {
  boundExchangeToByteLimit,
  estimateExchangeBytes,
  initiatorSignatureOf,
  normalizeLimit,
  tryParseJson,
} from "./captured-traffic-utils.ts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { redactRecordHeaders, sanitizeJsonValue, sanitizeUrlAndQuery } from "./network-redaction.ts";

export { estimateExchangeBytes };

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
export interface ExchangeSlice {
  readonly exchanges: CapturedApiExchange[];
  readonly nextCursor: number;
  readonly dropped: number;
}

/** Synchronous request lifecycle view for positive-evidence settlement (includes in-flight and failed). */
export interface ObservedRequestOutcome {
  readonly seq: number;
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly origin: string;
  readonly pathname: string;
  readonly resourceType: string;
  readonly frameId?: string;
  readonly initiatorSig?: string;
  readonly isAmbient: boolean;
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
  /** True while a driver or person owns/pauses the lease; traffic then is not idle background polling. */
  readonly isExternalWriterActive?: () => boolean;
}

export interface TrackedPendingRequest {
  seq: number;
  requestId: string;
  method: string;
  rawUrl: string;
  origin: string;
  pathname: string;
  resourceType: string;
  frameId?: string;
  initiatorSig?: string;
  ambientKey?: string;
  isAmbient: boolean;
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
  private readonly isExternalWriterActive?: () => boolean;
  private readonly exchangeSizes: number[] = [];
  private totalBytes = 0;
  private evictedCount = 0;
  private actionDepth = 0;
  /** Request signatures observed firing while idle (background polling/tickers), reset on top-level navigation. */
  private readonly ambientKeys = new Set<string>();
  /** Counts per signature within the current active action window to catch fast repeaters. */
  private readonly inActionKeyCounts = new Map<string, number>();

  constructor(options: CapturedTrafficOptions = {}) {
    this.maxExchanges = normalizeLimit(options.maxExchanges, DEFAULT_MAX_CAPTURED_EXCHANGES);
    this.maxExchangeBytes = normalizeLimit(options.maxExchangeBytes, DEFAULT_MAX_CAPTURED_EXCHANGE_BYTES);
    this.isExternalWriterActive = options.isExternalWriterActive;
  }

  get isActionActive(): boolean {
    return this.actionDepth > 0;
  }

  beginActionWindow(): void {
    if (this.actionDepth === 0) this.inActionKeyCounts.clear();
    this.actionDepth += 1;
  }

  endActionWindow(): void {
    this.actionDepth = Math.max(0, this.actionDepth - 1);
    if (this.actionDepth === 0) this.inActionKeyCounts.clear();
  }

  resetAmbientState(frameId?: string): void {
    if (!frameId) {
      this.ambientKeys.clear();
      this.inActionKeyCounts.clear();
      return;
    }
    const prefix = `${frameId}\0`;
    for (const key of this.ambientKeys) {
      if (key.startsWith(prefix)) this.ambientKeys.delete(key);
    }
    for (const key of this.inActionKeyCounts.keys()) {
      if (key.startsWith(prefix)) this.inActionKeyCounts.delete(key);
    }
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
    return this.sliceExchangesWithGap(sinceIndex).exchanges;
  }

  sliceExchangesWithGap(sinceIndex = 0): ExchangeSlice {
    const cursor = Number.isFinite(sinceIndex) ? Math.max(0, Math.floor(sinceIndex)) : 0;
    const total = this.totalCapturedCount;
    if (cursor < this.evictedCount || cursor > total) {
      const dropped = cursor < this.evictedCount ? this.evictedCount - cursor : cursor - total;
      return { exchanges: this.exchanges.slice(), nextCursor: total, dropped };
    }
    return { exchanges: this.exchanges.slice(cursor - this.evictedCount), nextCursor: total, dropped: 0 };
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
    const isAmbient =
      tracked.isAmbient || Boolean(tracked.ambientKey && this.ambientKeys.has(tracked.ambientKey));
    this.outcomes.push({
      seq: tracked.seq,
      requestId: tracked.requestId,
      method: tracked.method,
      url,
      origin: tracked.origin,
      pathname: tracked.pathname,
      resourceType: tracked.resourceType,
      ...(tracked.frameId ? { frameId: tracked.frameId } : {}),
      ...(tracked.initiatorSig ? { initiatorSig: tracked.initiatorSig } : {}),
      isAmbient,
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
      if (rec.seq > sinceSeq) {
        const key = rec.initiatorSig
          ? `${rec.frameId ?? ""}\0${rec.method}\0${rec.origin}\0${rec.pathname}\0${rec.initiatorSig}`
          : undefined;
        const promotedAmbient = !rec.isAmbient && Boolean(key && this.ambientKeys.has(key));
        out.push(promotedAmbient ? { ...rec, isAmbient: true } : rec);
      }
    }
    for (const req of this.inFlight.values()) {
      if (req.seq <= sinceSeq) continue;
      const { url } = sanitizeUrlAndQuery(req.rawUrl, this.redactedFields);
      const isAmbient = req.isAmbient || Boolean(req.ambientKey && this.ambientKeys.has(req.ambientKey));
      out.push({
        seq: req.seq,
        requestId: req.requestId,
        method: req.method,
        url,
        origin: req.origin,
        pathname: req.pathname,
        resourceType: req.resourceType,
        ...(req.frameId ? { frameId: req.frameId } : {}),
        ...(req.initiatorSig ? { initiatorSig: req.initiatorSig } : {}),
        isAmbient,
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

      const isApiCandidate = resourceType === "xhr" || resourceType === "fetch";
      const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
      const method = (req.method ?? "GET").toUpperCase();
      const initiatorSig = initiatorSignatureOf(params.initiator);
      const ambientKey = isApiCandidate
        ? `${frameId ?? ""}\0${method}\0${parsedOrigin}\0${parsedPath}\0${initiatorSig}`
        : undefined;
      let isAmbient = false;
      if (ambientKey) {
        if (!this.isActionActive) {
          if (!this.isExternalWriterActive?.()) {
            if (this.ambientKeys.size < 256) this.ambientKeys.add(ambientKey);
            isAmbient = true;
          }
        } else {
          const seenInAction = (this.inActionKeyCounts.get(ambientKey) ?? 0) + 1;
          this.inActionKeyCounts.set(ambientKey, seenInAction);
          if (seenInAction >= 2) {
            if (this.ambientKeys.size < 256) this.ambientKeys.add(ambientKey);
          }
          isAmbient = this.ambientKeys.has(ambientKey);
        }
      }

      this.reqSeq += 1;
      this.lastActivityMs = Date.now();
      this.inFlight.set(requestId, {
        seq: this.reqSeq,
        requestId,
        method,
        rawUrl: req.url,
        origin: parsedOrigin,
        pathname: parsedPath,
        resourceType,
        ...(frameId ? { frameId } : {}),
        initiatorSig,
        ...(ambientKey ? { ambientKey } : {}),
        isAmbient,
        startedAtMs: Date.now(),
        requestHeaders: headers,
        hasAuthHeader,
        hasPostData: Boolean(req.hasPostData),
        ...(typeof req.postData === "string" ? { postData: req.postData } : {}),
        responseHeaders: {},
        isApiCandidate,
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
