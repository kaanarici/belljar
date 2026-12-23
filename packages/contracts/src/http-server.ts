// SPDX-License-Identifier: Apache-2.0
// How the daemon and the router answer HTTP: one error, one JSON reply, one body reader.
import type { WireErrorBody, WireErrorCode } from "./http-types.ts";
import { OP_ERRORS } from "./op-error.ts";

interface HttpErrorExtra {
  readonly retryable?: boolean;
  /** What to tell the caller in words. Never anything a page wrote. */
  readonly message?: string;
  /** Who was refused, for the audit log. */
  readonly principalId?: string;
  readonly credentialId?: string;
}

export class HttpError extends Error {
  override readonly name = "HttpError";

  constructor(
    readonly status: number,
    readonly code: WireErrorCode,
    readonly reason?: string,
    readonly retryAfterMs?: number,
    readonly extra: HttpErrorExtra = {},
  ) {
    super(extra.message ?? (reason ? `${code}: ${reason}` : code));
  }
}

export const badRequest = (reason: string, message?: string) =>
  new HttpError(400, "bad_request", reason, undefined, { message });

export const jsonReply = (
  status: number,
  payload: unknown,
  requestId: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-request-id": requestId,
      ...headers,
    },
  });

export function errorReply(
  { status, code, reason, retryAfterMs, extra }: HttpError,
  requestId: string,
  beside: object = {},
): Response {
  const known: Readonly<Record<string, { retryable: boolean } | undefined>> = OP_ERRORS;
  const retryable = extra.retryable ?? known[code]?.retryable;
  const body: WireErrorBody = {
    error: { code, reason, message: extra.message, retryable, retryAfterMs, requestId },
  };
  const headers: Record<string, string> = {};
  if (retryAfterMs !== undefined) headers["retry-after"] = `${Math.max(1, Math.ceil(retryAfterMs / 1000))}`;
  return jsonReply(status, { ...beside, ...body }, requestId, headers);
}

/** The answer to whatever a handler threw. A surprise is logged in full, and only its id is sent. */
export function replyToError(error: unknown, req: Request, requestId: string): Response {
  if (error instanceof HttpError) return errorReply(error, requestId);
  // Its caller hung up. That is not a fault of anyone's, and nobody reads this.
  if (req.signal.aborted) return new Response(null, { status: 499 });
  const entry = {
    ts: new Date().toISOString(),
    level: "error",
    requestId,
    method: req.method,
    path: URL.parse(req.url)?.pathname,
    error: String(error),
    stack: error instanceof Error ? error.stack : undefined,
  };
  process.stderr.write(`${JSON.stringify(entry)}\n`);
  return errorReply(new HttpError(500, "internal_error", "unexpected_error"), requestId);
}

type Metric = readonly [
  name: string,
  type: "gauge" | "counter",
  help: string,
  /** A number, or one per label. */
  value: number | Iterable<readonly [label: string, value: number]>,
];

/** Metrics as Prometheus reads them. */
export function metricsReply(prefix: string, metrics: readonly Metric[], requestId: string): Response {
  const lines = metrics.flatMap(([name, type, help, value]) => [
    `# HELP ${prefix}_${name} ${help}`,
    `# TYPE ${prefix}_${name} ${type}`,
    ...(typeof value === "number"
      ? [`${prefix}_${name} ${value}`]
      : [...value].map(([label, count]) => `${prefix}_${name}{${label}} ${count}`)),
  ]);
  const headers = {
    "content-type": "text/plain; version=0.0.4; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  };
  return new Response(`${lines.join("\n")}\n`, { headers });
}

/** The whole body, or undefined once it passes `maxBytes`; reading stops there. */
export async function readCapped(
  { body, headers }: Pick<Response, "body" | "headers">,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer> | undefined> {
  // Read into one buffer of the announced size, so that a large file is not held twice.
  let data = Buffer.allocUnsafe(Math.min(Number(headers.get("content-length")) || 0, maxBytes));
  let bytes = 0;
  for await (const chunk of body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > maxBytes) return undefined;
    if (end > data.byteLength)
      data = Buffer.concat([data.subarray(0, bytes)], Math.min(maxBytes, Math.max(end, 2 * bytes)));
    data.set(chunk, bytes);
    bytes = end;
  }
  return data.subarray(0, bytes);
}

export async function readJson(req: Request, maxBytes: number): Promise<unknown> {
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) {
    await req.body?.cancel();
    throw new HttpError(415, "unsupported_media_type", "expected_application_json");
  }
  const bytes = await readCapped(req, maxBytes);
  if (!bytes) throw new HttpError(413, "payload_too_large", "request_body_too_large");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw badRequest("invalid_json");
  }
}

/** A browser page may only call the server it was loaded from. */
export function assertSameOrigin(req: Request, serverOrigin: string): void {
  const origin = req.headers.get("origin");
  if (!origin || origin === serverOrigin) return;
  if (URL.parse(origin)?.host !== req.headers.get("host"))
    throw new HttpError(403, "forbidden", "origin_not_allowed", undefined, { retryable: false });
}
