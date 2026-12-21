// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import type { CapturedApiExchange } from "@belljar/contracts";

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

export function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

export function normalizeLimit(value: number | undefined, fallback: number): number {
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

export function boundExchangeToByteLimit(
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

export function initiatorSignatureOf(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "other";
  const init = raw as {
    type?: unknown;
    url?: unknown;
    lineNumber?: unknown;
    columnNumber?: unknown;
    stack?: {
      callFrames?: Array<{
        scriptId?: unknown;
        url?: unknown;
        lineNumber?: unknown;
        columnNumber?: unknown;
        functionName?: unknown;
      }>;
    };
  };
  const type = typeof init.type === "string" ? init.type : "other";
  const frames = init.stack?.callFrames;
  if (Array.isArray(frames) && frames.length > 0) {
    const sig = frames
      .slice(0, 3)
      .map(
        (f) =>
          `${String(f.scriptId ?? f.url ?? "")}:${String(f.lineNumber ?? 0)}:${String(f.columnNumber ?? 0)}:${String(f.functionName ?? "")}`,
      )
      .join(">");
    return `${type}:${sig}`;
  }
  if (typeof init.url === "string" && init.url.length > 0) {
    return `${type}:${init.url}:${String(init.lineNumber ?? 0)}:${String(init.columnNumber ?? 0)}`;
  }
  return type;
}
