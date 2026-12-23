// SPDX-License-Identifier: Apache-2.0
// How the SDK asks a daemon or a router, and what a refusal becomes here.
import { debuglog } from "node:util";
import {
  ActionRefusalError,
  type ActionRefusalReason,
  ActionUnknownAfterDispatchError,
  BelljarError,
  CatalogOpError,
  ControlAuthError,
  clockSays,
  formatGenerationEtag,
  isLoopbackHost,
  isTraceRefusal,
  LeaseExpiredError,
  SecretVaultError,
  type SecretVaultErrorCode,
  StaleGenerationError,
  TabError,
  TraceRefusedError,
  type WireErrorBody,
  type WireErrorCode,
  wireJsonReplacer,
} from "@belljar/contracts";
import { ProfileError, RECORDING_EXPORT_ERROR_CODES, RecordingExportError } from "@belljar/runtime";

export interface RemoteRefusal {
  readonly status: number;
  readonly code: WireErrorCode;
  readonly reason?: string;
  /** What the server has to say about it. */
  readonly message?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  /** What the server found out before it refused, if anything. */
  readonly result?: unknown;
}

/** What the server answered instead of doing it. */
export class RemoteHttpError extends BelljarError implements RemoteRefusal {
  readonly status: number;
  readonly code: WireErrorCode;
  readonly reason?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly result?: unknown;
  /** The server's own words, without the codes. */
  readonly said?: string;

  constructor({ retryable, ...refusal }: RemoteRefusal & { readonly retryable?: boolean }) {
    const { status, code, reason, message, retryAfterMs, requestId, result } = refusal;
    const name = `${code}${reason ? `: ${reason}` : ""}`;
    super(`${message ? `${message} (${name})` : name} (HTTP ${status})`, { retryable });
    this.name = "RemoteHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.said = message;
    this.retryAfterMs = retryAfterMs;
    this.requestId = requestId;
    this.result = result;
  }
}

export class UnsupportedRemoteOperationError extends Error {
  readonly code = "unsupported_remote_operation" as const;

  constructor(readonly operation: string) {
    super(
      `Operation "${operation}" is not supported on remote browser sessions (unsupported_remote_operation)`,
    );
    this.name = "UnsupportedRemoteOperationError";
  }
}

/** A daemon's or router's address: HTTPS, or plain HTTP on this machine. */
export function validateRemoteEndpointUrl(endpoint: string): URL {
  const url = URL.parse(endpoint);
  if (!url) throw new Error(`Invalid remote endpoint URL: ${endpoint}`);
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))) return url;
  throw new Error(
    `Remote endpoint must use HTTPS for non-loopback origins (received ${url.protocol}//${url.host})`,
  );
}

/** Whether it never got as far as the server: no connection, no trust in it, or sent elsewhere. */
export function isUnsent(error: unknown): boolean {
  // Node wraps the reason, Bun does not.
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown; message?: unknown } };
  return /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket)$|CERT|TLS|VERIFY|unexpected ?redirect/i.test(
    String(code ?? cause?.code ?? cause?.message),
  );
}

/** The session a request is about, at the generation the caller believes it has. */
export interface LeaseRef {
  readonly leaseId: string;
  readonly generation: number;
}

const SECRET_REASONS: readonly string[] = [
  "unknown_secret",
  "origin_not_allowed",
  "invalid_secret",
  "secret_limit_exceeded",
  "tripwire_unavailable",
] satisfies SecretVaultErrorCode[];

/** The error a local session throws for the same thing. */
function sessionError(refusal: RemoteHttpError, { leaseId, generation }: LeaseRef): Error {
  const { code, reason = "" } = refusal;
  const [, refused] = /^action_refused:(.+)$/.exec(reason) ?? [];
  if (refused) {
    const detail =
      refused === "controller_busy" ? "Someone else holds control of this session" : `refused: ${refused}`;
    return new ActionRefusalError(refused as ActionRefusalReason, detail);
  }
  if (reason === "tab_not_found" || reason === "last_tab") return new TabError(reason);
  const [, profileReason] =
    /^profile_(no_page|empty|key_missing|key_invalid|version_conflict)$/.exec(reason) ?? [];
  if (profileReason)
    return new ProfileError(profileReason as ProfileError["reason"], refusal.said ?? refusal.message);
  if (isTraceRefusal(reason)) return new TraceRefusedError(reason, { cause: refusal });
  if (code !== "egress_refused" && SECRET_REASONS.includes(reason))
    return new SecretVaultError(reason as SecretVaultErrorCode, reason);
  const exportCode = RECORDING_EXPORT_ERROR_CODES.find((known) => known === reason);
  if (exportCode) return new RecordingExportError(exportCode, "The daemon refused the recording request");
  switch (code) {
    case "invalid_argument":
    case "unknown_op":
      return new CatalogOpError(code, reason || undefined);
    case "stale_generation":
      return new StaleGenerationError(leaseId, generation, -1);
    case "lease_expired":
      return new LeaseExpiredError(
        leaseId,
        Date.now(),
        clockSays(reason) || reason.startsWith("host_") ? reason : undefined,
      );
    case "forbidden":
      // Other reasons are about what was asked for, not about who may ask.
      if (/capability|grant|interact/.test(reason))
        return new ControlAuthError("capability_exceeded", leaseId, reason);
      break;
    case "action_unknown_after_dispatch":
      return new ActionUnknownAfterDispatchError("remote_op", refusal.requestId ?? "unknown", reason || code);
  }
  return refusal;
}

export interface RemoteRequest {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  /** A session's grant or an admin token, instead of the API key. */
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly body?: BodyInit;
  readonly signal?: AbortSignal;
  readonly lease?: LeaseRef;
}

export interface RemoteServerOptions {
  readonly endpoint: string;
  readonly apiKey?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export class RemoteServer {
  readonly origin: string;
  readonly #apiKey: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor({ endpoint, apiKey = "", fetch = globalThis.fetch }: RemoteServerOptions) {
    this.origin = validateRemoteEndpointUrl(endpoint).origin;
    this.#apiKey = apiKey.trim();
    this.#fetch = fetch;
  }

  /** The answer, once it is a good one. */
  async send(path: string, request: RemoteRequest = {}): Promise<Response> {
    const { method = "GET", token = this.#apiKey, headers, json, body, signal, lease } = request;
    const fetch = this.#fetch;
    const res = await fetch(`${this.origin}${path}`, {
      method,
      redirect: "error",
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        ...(lease && { "if-match": formatGenerationEtag(lease.generation) }),
        ...(json !== undefined && { "content-type": "application/json" }),
        ...headers,
      },
      body: json === undefined ? body : JSON.stringify(json, wireJsonReplacer),
    });
    if (res.ok) return res;
    let answer: { error?: Partial<WireErrorBody["error"]>; result?: unknown } | null = null;
    try {
      answer = JSON.parse(await res.text());
    } catch (error) {
      // Something between here and the server answered; its status says enough.
      debuglog("belljar")("remote: %s", String(error));
    }
    const waitSeconds = Number(res.headers.get("retry-after") ?? Number.NaN);
    const refusal = new RemoteHttpError({
      retryAfterMs: waitSeconds >= 0 ? waitSeconds * 1000 : undefined,
      ...answer?.error,
      status: res.status,
      code: answer?.error?.code ?? "internal_error",
      result: answer?.result,
    });
    throw lease ? sessionError(refusal, lease) : refusal;
  }

  async json<T>(path: string, request?: RemoteRequest): Promise<T> {
    return (await (await this.send(path, request)).json()) as T;
  }
}

/** False when the server has no such thing. */
export async function exists(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof RemoteHttpError && error.status === 404) return false;
    throw error;
  }
}
