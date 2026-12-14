import { debuglog } from "node:util";
import type { CapturedApiExchange } from "@belljar/contracts";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { redactRecordHeaders, sanitizeJsonValue, sanitizeUrlAndQuery } from "./network-redaction.ts";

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

export class CapturedTraffic {
  lastActivityMs = Date.now();
  readonly exchanges: CapturedApiExchange[] = [];
  readonly exchangeMeta = new WeakMap<CapturedApiExchange, ExchangeMeta>();
  readonly redactedFields = new Set<string>();
  readonly inFlight = new Map<string, TrackedPendingRequest>();
  reqSeq = 0;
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
    this.exchanges.push(exchange);
    this.exchangeMeta.set(exchange, {
      seq: tracked.seq,
      resourceType: tracked.resourceType,
      startedAtMs: tracked.startedAtMs,
    });
  }
}
