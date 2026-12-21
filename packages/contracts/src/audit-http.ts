// SPDX-License-Identifier: Apache-2.0
// Audit CLI configuration and the `/v1/audit` routes, shared by @belljar/daemon and @belljar/fleet.
import { debuglog } from "node:util";
import type { ArtifactStore } from "./artifact-types.ts";
import { AuditService, SiemWebhookDispatcher } from "./audit-siem.ts";
import { createAuditStore, decodeAuditCursor } from "./audit-store.ts";
import {
  AUDIT_EXPORT_MAX_EVENTS,
  AUDIT_QUERY_MAX_LIMIT,
  type AuditExportRequest,
  type AuditQuery,
  type AuditStore,
  isAuditEventType,
} from "./audit-types.ts";
import { readBoundedJson, readSecretFile } from "./http-security.ts";
import type { WireErrorBody, WireErrorCode } from "./http-types.ts";

const log = debuglog("belljar");

const AUDIT_OPTIONS = {
  "audit-db": { type: "string" },
  "audit-siem-url": { type: "string" },
  "audit-siem-secret-file": { type: "string" },
  "audit-export-interval-ms": { type: "string" },
} as const;
type AuditFlag = keyof typeof AUDIT_OPTIONS;
/** Non-secret audit settings: safe to log and forward. The SIEM secret stays in its file or env. */
export type AuditSettings = Partial<Record<AuditFlag, string>>;

const FLAGS = Object.keys(AUDIT_OPTIONS) as AuditFlag[];
const FORBIDDEN_SECRET_FLAGS = ["--audit-siem-secret", "--audit-siem-token", "--audit-siem-key"] as const;
const SECRET_ENV = "BELLJAR_AUDIT_SIEM_SECRET";
const envName = (flag: AuditFlag) => `BELLJAR_${flag.toUpperCase().replaceAll("-", "_")}`;

const USAGE = [
  "  --audit-db <path|:memory:>         Durable SQLite audit log (env: BELLJAR_AUDIT_DB); default in-memory",
  "  --audit-siem-url <https-url>       Stream signed audit batches to a SIEM webhook (env: BELLJAR_AUDIT_SIEM_URL)",
  "  --audit-siem-secret-file <file>    HMAC secret for the SIEM webhook, 0600 file (or BELLJAR_AUDIT_SIEM_SECRET env).",
  "                                     Raw secrets on argv are refused.",
  "  --audit-export-interval-ms <ms>    Export new audit events to the artifact store on this interval",
  "                                     (env: BELLJAR_AUDIT_EXPORT_INTERVAL_MS; needs an artifact store)",
] as const;

type OpenResult = { ok: true; service: AuditService } | { ok: false; error: string };

async function openService(
  settings: AuditSettings,
  env: Readonly<Record<string, string | undefined>>,
  ctx: {
    nodeId: string;
    artifactStore?: ArtifactStore;
    allowLoopbackWebhooks?: boolean;
    store?: AuditStore;
    ownsStore?: boolean;
  },
): Promise<OpenResult> {
  const url = settings["audit-siem-url"];
  const secretFile = settings["audit-siem-secret-file"];
  const rawInterval = settings["audit-export-interval-ms"];
  let secret: string | undefined;
  try {
    secret = secretFile
      ? readSecretFile(secretFile, { label: "Audit SIEM secret" })
      : env[SECRET_ENV]?.trim();
  } catch (error) {
    return { ok: false, error: `audit: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!url && (secretFile || secret))
    return { ok: false, error: "--audit-siem-secret-file needs --audit-siem-url" };
  if (url && !secret)
    return { ok: false, error: "--audit-siem-url needs --audit-siem-secret-file or env secret" };
  if (url && secret && [...secret].length < 16) return { ok: false, error: "audit SIEM secret is too short" };
  let exportIntervalMs: number | undefined;
  if (rawInterval !== undefined) {
    exportIntervalMs = /^\d{1,10}$/.test(rawInterval) ? Number(rawInterval) : Number.NaN;
    if (!(exportIntervalMs >= 1000))
      return { ok: false, error: "--audit-export-interval-ms must be >= 1000" };
    if (!ctx.artifactStore) return { ok: false, error: "--audit-export-interval-ms needs an artifact store" };
  }
  let siem: SiemWebhookDispatcher | undefined;
  if (url && secret) {
    siem = new SiemWebhookDispatcher({
      nodeId: ctx.nodeId,
      url,
      secret,
      ...(ctx.allowLoopbackWebhooks ? { allowLoopback: true } : {}),
    });
    if (!(await siem.validate()))
      return { ok: false, error: "audit SIEM destination refused (public https only)" };
  }
  const db = settings["audit-db"];
  let store: AuditStore;
  let ownsStore = ctx.ownsStore ?? true;
  if (ctx.store && !db) {
    store = ctx.store;
    ownsStore = ctx.ownsStore ?? false;
  } else {
    try {
      store = createAuditStore(db && db !== ":memory:" ? { kind: "sqlite", path: db } : { kind: "memory" });
      ownsStore = true;
    } catch (error) {
      return { ok: false, error: `audit store: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const service = new AuditService({
    nodeId: ctx.nodeId,
    store,
    ownsStore,
    ...(ctx.artifactStore ? { artifactStore: ctx.artifactStore } : {}),
    ...(siem ? { siem } : {}),
    ...(exportIntervalMs !== undefined ? { exportIntervalMs } : {}),
  });
  return { ok: true, service };
}

export const AuditCli = {
  OPTIONS: AUDIT_OPTIONS,
  SECRET_FLAGS: FORBIDDEN_SECRET_FLAGS,
  USAGE,
  refuseSecretArgv(argv: readonly string[]): string | undefined {
    for (const arg of argv) {
      const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if ((FORBIDDEN_SECRET_FLAGS as readonly string[]).includes(name)) {
        return `Refusing secret on CLI argv (${name} is visible via ps). Use --audit-siem-secret-file or ${SECRET_ENV} instead.`;
      }
    }
    return undefined;
  },
  readSettings(
    values: Readonly<Record<string, unknown>>,
    env: Readonly<Record<string, string | undefined>>,
  ): AuditSettings {
    const out: AuditSettings = {};
    for (const flag of FLAGS) {
      const raw = values[flag];
      const value = (typeof raw === "string" ? raw.trim() : "") || env[envName(flag)]?.trim();
      if (value) out[flag] = value;
    }
    return out;
  },
  openService,
} as const;

class AuditRouteFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: WireErrorCode,
    readonly reason: string,
  ) {
    super(reason);
  }
}
const fail = (status: number, code: WireErrorCode, reason: string) =>
  new AuditRouteFailure(status, code, reason);

function json(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

const QUERY_PARAMS = new Set(["sinceMs", "untilMs", "event", "leaseId", "principalId", "cursor", "limit"]);
const ID_RE = /^[\x21-\x7e]{1,128}$/;

function intParam(raw: string, name: string, min: number, max: number): number {
  const value = /^\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max)) throw fail(400, "bad_request", `invalid_${name}`);
  return value;
}

function parseQuery(url: URL): AuditQuery & { principalId?: string } {
  const out: { -readonly [K in keyof AuditQuery]: AuditQuery[K] } = {};
  for (const name of new Set(url.searchParams.keys())) {
    if (!QUERY_PARAMS.has(name)) throw fail(400, "bad_request", `unknown_query_param:${name.slice(0, 32)}`);
    const values = url.searchParams.getAll(name);
    if (values.length !== 1) throw fail(400, "bad_request", `duplicate_query_param:${name}`);
    const raw = values[0] ?? "";
    if (name === "sinceMs" || name === "untilMs") out[name] = intParam(raw, name, 0, Number.MAX_SAFE_INTEGER);
    else if (name === "limit") out.limit = intParam(raw, "limit", 1, AUDIT_QUERY_MAX_LIMIT);
    else if (name === "event") {
      if (!isAuditEventType(raw)) throw fail(400, "bad_request", "invalid_event");
      out.event = raw;
    } else if (name === "cursor") {
      if (decodeAuditCursor(raw) === null) throw fail(400, "bad_request", "invalid_cursor");
      out.cursor = raw;
    } else if (name === "leaseId" || name === "principalId") {
      if (!ID_RE.test(raw)) throw fail(400, "bad_request", `invalid_${name}`);
      out[name] = raw;
    }
  }
  return out as AuditQuery & { principalId?: string };
}

const EXPORT_FIELDS: Record<keyof AuditExportRequest, [number, number]> = {
  fromSeq: [1, Number.MAX_SAFE_INTEGER],
  sinceMs: [0, Number.MAX_SAFE_INTEGER],
  untilMs: [0, Number.MAX_SAFE_INTEGER],
  maxEvents: [1, AUDIT_EXPORT_MAX_EVENTS],
};

async function parseExportBody(req: Request, maxBytes: number): Promise<AuditExportRequest> {
  if (!req.body || req.headers.get("content-length") === "0") return {};
  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw fail(415, "unsupported_media_type", "expected_application_json");
  const input = await readBoundedJson(req, maxBytes);
  if (!input.ok) throw fail(input.reason === "payload_too_large" ? 413 : 400, "bad_request", input.reason);
  const value = input.value;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw fail(400, "bad_request", "invalid_body");
  const out: { -readonly [K in keyof AuditExportRequest]: AuditExportRequest[K] } = {};
  for (const [key, raw] of Object.entries(value)) {
    const range = EXPORT_FIELDS[key as keyof AuditExportRequest] as [number, number] | undefined;
    if (!range) throw fail(400, "bad_request", `unknown_field:${key.slice(0, 32)}`);
    if (!Number.isSafeInteger(raw) || raw < range[0] || raw > range[1])
      throw fail(400, "bad_request", `invalid_${key}`);
    out[key as keyof AuditExportRequest] = raw;
  }
  return out;
}

export interface AuditRouteContext {
  readonly service: AuditService | undefined;
  /** The authenticated tenant; `undefined` for anonymous or admin-only callers. */
  readonly principalId?: string;
  readonly isAdmin: boolean;
  /** Whether admin credentials exist at all; export is refused outright when they do not. */
  readonly adminConfigured: boolean;
  readonly requestId: string;
  /** Export request body cap; default 4096 bytes. */
  readonly maxBodyBytes?: number;
}

async function route(req: Request, url: URL, ctx: AuditRouteContext): Promise<Response> {
  if (url.pathname === "/v1/audit") {
    if (req.method !== "GET") throw fail(404, "not_found", "route_not_found");
    if (!ctx.isAdmin && ctx.principalId === undefined) throw fail(401, "unauthorized", "invalid_api_key");
    if (!ctx.service) throw fail(400, "bad_request", "audit_log_unavailable");
    const query = parseQuery(url);
    if (!ctx.isAdmin) {
      if (query.principalId !== undefined && query.principalId !== ctx.principalId)
        throw fail(403, "forbidden", "principal_mismatch");
      query.principalId = ctx.principalId;
    }
    const page = await ctx.service.query(query);
    return json(
      200,
      { events: page.events, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      ctx.requestId,
    );
  }
  if (url.pathname === "/v1/audit/export") {
    if (req.method !== "POST") throw fail(404, "not_found", "route_not_found");
    if (!ctx.adminConfigured) throw fail(403, "forbidden", "admin_audit_export_disabled");
    if (!ctx.isAdmin) throw fail(401, "unauthorized", "invalid_admin_credential");
    if (!ctx.service) throw fail(400, "bad_request", "audit_log_unavailable");
    if (!ctx.service.hasArtifactStore) throw fail(400, "bad_request", "artifact_store_unavailable");
    const reply = await ctx.service.exportNow(await parseExportBody(req, ctx.maxBodyBytes ?? 4096));
    return json(reply.exported ? 201 : 200, reply, ctx.requestId);
  }
  throw fail(404, "not_found", "route_not_found");
}

export const AuditHttp = {
  /** Serves `GET /v1/audit` (tenant-scoped, admin sees the node) and admin-only `POST /v1/audit/export`. */
  async serveAuditRoute(req: Request, url: URL, ctx: AuditRouteContext): Promise<Response> {
    try {
      return await route(req, url, ctx);
    } catch (error) {
      const known = error instanceof AuditRouteFailure;
      if (!known) log(`audit: ${req.method} ${url.pathname} failed: ${error}`);
      const status = known ? error.status : 500;
      const code: WireErrorCode = known ? error.code : "internal_error";
      const body: WireErrorBody = {
        error: { code, reason: known ? error.reason : "audit_request_failed", requestId: ctx.requestId },
      };
      if (!req.bodyUsed)
        await req.body?.cancel("audit_refused").catch((e: unknown) => log(`audit: cancel failed: ${e}`));
      return json(status, body, ctx.requestId);
    }
  },
} as const;
