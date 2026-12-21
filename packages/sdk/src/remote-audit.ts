// SPDX-License-Identifier: Apache-2.0
// HTTP client for `/v1/audit` queries and admin-only `/v1/audit/export`.
import { debuglog } from "node:util";
import type { WireErrorBody } from "@belljar/contracts";
import {
  type AuditExportReply,
  type AuditExportRequest,
  type AuditQuery,
  type AuditQueryPage,
  decodeAuditExportManifest,
} from "@belljar/contracts/audit";
import { RemoteHttpError } from "./remote-control.ts";
import { validateRemoteEndpointUrl } from "./remote-provider.ts";

const log = debuglog("belljar");

const MAX_AUDIT_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_RESPONSE_BYTES = 64 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export interface RemoteAuditClientOptions {
  /** Remote daemon or FleetRouter origin (HTTPS, or literal loopback HTTP). */
  endpoint: string;
  apiKey?: string;
  adminToken?: string;
  fetch?: typeof globalThis.fetch;
  allowInsecureLoopback?: boolean;
}

const payloadTooLarge = () =>
  new RemoteHttpError({ status: 413, code: "payload_too_large", reason: "response_too_large" });

async function readBoundedBytes(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    await res.body?.cancel().catch((e: unknown) => log(`remote-audit: cancel failed: ${String(e)}`));
    throw payloadTooLarge();
  }
  const initial = Number.isSafeInteger(declared) && declared >= 0 ? Math.min(declared, limit) : 4096;
  let data = new Uint8Array(initial);
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > limit) {
      await res.body?.cancel().catch((e: unknown) => log(`remote-audit: cancel failed: ${String(e)}`));
      throw payloadTooLarge();
    }
    if (end > data.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, data.byteLength * 2)));
      grown.set(data.subarray(0, bytes));
      data = grown;
    }
    data.set(chunk, bytes);
    bytes = end;
  }
  return data.subarray(0, bytes);
}

async function failure(res: Response): Promise<RemoteHttpError> {
  let wire: Partial<WireErrorBody> | null = null;
  try {
    const bytes = await readBoundedBytes(res, MAX_ERROR_BYTES);
    wire = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as Partial<WireErrorBody>;
  } catch (error) {
    log(`remote-audit: unparsable error body (HTTP ${res.status}): ${String(error)}`);
  }
  const error = wire?.error;
  return new RemoteHttpError({
    status: res.status,
    code: error?.code ?? "internal_error",
    ...(error?.reason ? { reason: error.reason } : {}),
    ...(error?.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error?.requestId ? { requestId: error.requestId } : {}),
  });
}

async function readBoundedJson<T>(res: Response, limit: number): Promise<T> {
  const bytes = await readBoundedBytes(res, limit);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
  } catch (error) {
    log(`remote-audit: invalid JSON response: ${String(error)}`);
    throw new RemoteHttpError({ status: 502, code: "internal_error", reason: "invalid_json_response" });
  }
}

function buildAuditQueryString(query?: AuditQuery): string {
  if (!query) return "";
  if (query.principalId === null) {
    throw new RemoteHttpError({
      status: 400,
      code: "bad_request",
      reason: "unsupported_null_principal_filter",
    });
  }
  const params = new URLSearchParams();
  if (query.sinceMs !== undefined) params.set("sinceMs", String(query.sinceMs));
  if (query.untilMs !== undefined) params.set("untilMs", String(query.untilMs));
  if (query.event !== undefined) params.set("event", query.event);
  if (query.leaseId !== undefined) params.set("leaseId", query.leaseId);
  if (query.principalId !== undefined) params.set("principalId", query.principalId);
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

function buildExportBody(options?: AuditExportRequest): Record<string, number> {
  const body: Record<string, number> = {};
  if (!options) return body;
  if (options.fromSeq !== undefined) body.fromSeq = options.fromSeq;
  if (options.sinceMs !== undefined) body.sinceMs = options.sinceMs;
  if (options.untilMs !== undefined) body.untilMs = options.untilMs;
  if (options.maxEvents !== undefined) body.maxEvents = options.maxEvents;
  return body;
}

function parseExportReply(raw: unknown): AuditExportReply {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RemoteHttpError({ status: 502, code: "internal_error", reason: "invalid_export_reply" });
  }
  const obj = raw as Record<string, unknown>;
  if (obj.exported === false && obj.count === 0) return { exported: false, count: 0 };
  if (obj.exported === true && typeof obj.count === "number" && Number.isSafeInteger(obj.count)) {
    const manifest = decodeAuditExportManifest(obj.manifest);
    if (manifest) return { exported: true, count: obj.count, manifest };
  }
  throw new RemoteHttpError({ status: 502, code: "internal_error", reason: "invalid_export_reply" });
}

/** Client for querying tamper-evident audit logs and triggering admin-only exports. */
export class RemoteAuditClient {
  private readonly origin: string;
  private readonly apiKey: string | undefined;
  private readonly adminToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: RemoteAuditClientOptions & { readonly timeoutMs?: number }) {
    this.origin = validateRemoteEndpointUrl(options.endpoint, options.allowInsecureLoopback ?? true).origin;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.adminToken = options.adminToken?.trim() || undefined;
    this.timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : 30_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private bearer(overrideToken: string | undefined, missingReason: string, adminOnly: boolean): string {
    const token = overrideToken?.trim() || this.adminToken || (adminOnly ? undefined : this.apiKey);
    if (!token) throw new RemoteHttpError({ status: 401, code: "unauthorized", reason: missingReason });
    return token;
  }

  /** Lists audit events matching `query` via `GET /v1/audit` (tenant-scoped unless admin token is used). */
  async listAuditEvents(query?: AuditQuery & { adminToken?: string }): Promise<AuditQueryPage> {
    const token = this.bearer(query?.adminToken, "missing_credential", false);
    const qs = buildAuditQueryString(query);
    const res = await this.fetchImpl(`${this.origin}/v1/audit${qs}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw await failure(res);
    return readBoundedJson<AuditQueryPage>(res, MAX_AUDIT_RESPONSE_BYTES);
  }

  /** Exports contiguous audit events via `POST /v1/audit/export` (requires admin credential). */
  async exportAuditLogs(options?: AuditExportRequest & { adminToken?: string }): Promise<AuditExportReply> {
    const token = this.bearer(options?.adminToken, "missing_admin_credential", true);
    const res = await this.fetchImpl(`${this.origin}/v1/audit/export`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(buildExportBody(options)),
    });
    if (!res.ok) throw await failure(res);
    return parseExportReply(await readBoundedJson<unknown>(res, MAX_EXPORT_RESPONSE_BYTES));
  }
}
