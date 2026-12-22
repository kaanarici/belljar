// SPDX-License-Identifier: Apache-2.0
// Audit log wire types, zero-secret redaction, tamper-evident hash chain and export archive verification.
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { canonicalWireJson } from "./router-assertion.ts";

export const AUDIT_EVENT_TYPES = [
  "lease.created",
  "lease.ended",
  "lease.lost",
  "lease.proxy_rotated",
  "fetch.executed",
  "auth.grant_issued",
  "auth.grant_revoked",
  "auth.denied",
  "auth.anon_denied_bucket",
  "egress.blocked",
  "secret.registered",
  "secret.deleted",
  "secret.filled",
  "secret.exfil_blocked",
  "profile.saved",
  "profile.loaded",
  "profile.deleted",
  "profile.revoked",
  "file.uploaded",
  "file.downloaded",
  "workspace.put",
  "workspace.deleted",
  "extension.uploaded",
  "extension.deleted",
  "extension.loaded",
  "admin.drain",
  "webhook.created",
  "webhook.deleted",
  "graduated_read.registered",
  "graduated_read.executed",
  "graduated_read.quarantined",
  "trace.started",
  "trace.stopped",
  "trace.downloaded",
  "audit.exported",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];
export type AuditEventOutcome = "ok" | "denied" | "error";
export type AuditMetaValue = string | number | boolean;

export const AUDIT_GENESIS_HASH = "0".repeat(64);
export const AUDIT_QUERY_MAX_LIMIT = 500;
export const AUDIT_EXPORT_MAX_EVENTS = 100_000;

export const isAuditEventType = (raw: unknown): raw is AuditEventType =>
  typeof raw === "string" && (AUDIT_EVENT_TYPES as readonly string[]).includes(raw);
const isOutcome = (raw: unknown): raw is AuditEventOutcome =>
  raw === "ok" || raw === "denied" || raw === "error";

export interface AuditEventInput {
  event: AuditEventType;
  nodeId: string;
  principalId: string | null;
  outcome: AuditEventOutcome;
  tsMs?: number;
  /** Caller-chosen identity: appending an `id` already in the store returns the stored event unchanged. */
  id?: string;
  credentialId?: string;
  leaseId?: string;
  resourceId?: string;
  reason?: string;
  meta?: Readonly<Record<string, unknown>>;
}

export interface AuditEvent {
  readonly seq: number;
  readonly id: string;
  readonly tsMs: number;
  readonly nodeId: string;
  readonly event: AuditEventType;
  readonly principalId: string | null;
  readonly credentialId?: string;
  readonly leaseId?: string;
  readonly resourceId?: string;
  readonly outcome: AuditEventOutcome;
  readonly reason?: string;
  readonly meta?: Readonly<Record<string, AuditMetaValue>>;
  readonly prevHash: string;
  readonly hash: string;
}
/** A sanitized event before the store assigns `seq`, `prevHash` and `hash`. */
export type AuditEventBody = Omit<AuditEvent, "seq" | "prevHash" | "hash">;

const SECRET_KEY_RE =
  /secret|password|passwd|token|cookie|authorization|api.?key|private.?key|bearer|credential|ciphertext|master.?key|passphrase/i;
const SECRET_VALUE_RE =
  /belljar_(?:sk|adm|cap|svc|g1|t1|local)_|Bearer\s+\S+|Basic\s+\S+|-----BEGIN\s+[A-Z ]+-----|:[/]{2}[^\s/@]{1,128}@/i;
// Strip C0/C1 control characters, including CR, LF and TAB.
const CONTROL_RE = /\p{Cc}+/gu;
const META_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_META_KEYS = 16;
export const REDACTED = "[redacted]";

/** Removes control characters, replaces any secret-shaped value with `[redacted]`, truncates to `max`. */
export function sanitizeAuditText(raw: string, max: number): string {
  if (SECRET_VALUE_RE.test(raw)) return REDACTED;
  return raw.replace(CONTROL_RE, " ").trim().slice(0, max);
}

function sanitizeMeta(raw: Readonly<Record<string, unknown>> | undefined): Record<string, AuditMetaValue> {
  const out: Record<string, AuditMetaValue> = {};
  if (!raw || typeof raw !== "object") return out;
  const keys = Object.keys(raw)
    .filter((k) => META_KEY_RE.test(k) && !SECRET_KEY_RE.test(k))
    .sort();
  for (const key of keys) {
    if (Object.keys(out).length >= MAX_META_KEYS) break;
    const value = raw[key];
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string") out[key] = sanitizeAuditText(value, 256);
  }
  return out;
}

function optionalId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return sanitizeAuditText(raw, 128) || undefined;
}

/** Validates and redacts an input. Throws `TypeError` on an unknown event, outcome or bad timestamp. */
export function sanitizeAuditEventInput(input: AuditEventInput, nowMs = Date.now()): AuditEventBody {
  if (!isAuditEventType(input.event)) throw new TypeError("invalid_audit_event");
  if (!isOutcome(input.outcome)) throw new TypeError("invalid_audit_outcome");
  const tsMs = input.tsMs ?? nowMs;
  if (!Number.isSafeInteger(tsMs) || tsMs < 0) throw new TypeError("invalid_audit_timestamp");
  const nodeId = optionalId(input.nodeId);
  if (!nodeId) throw new TypeError("invalid_audit_node_id");
  const credentialId = optionalId(input.credentialId);
  const leaseId = optionalId(input.leaseId);
  const resourceId = optionalId(input.resourceId);
  const reason = typeof input.reason === "string" ? sanitizeAuditText(input.reason, 96) : "";
  const meta = sanitizeMeta(input.meta);
  return {
    id: optionalId(input.id) ?? randomUUID(),
    tsMs,
    nodeId,
    event: input.event,
    principalId: input.principalId === null ? null : (optionalId(input.principalId) ?? null),
    ...(credentialId ? { credentialId } : {}),
    ...(leaseId ? { leaseId } : {}),
    ...(resourceId ? { resourceId } : {}),
    outcome: input.outcome,
    ...(reason ? { reason } : {}),
    ...(Object.keys(meta).length ? { meta } : {}),
  };
}

export function computeAuditEventHash(body: Omit<AuditEvent, "hash">): string {
  return createHash("sha256").update(canonicalWireJson(body)).digest("hex");
}

/** Links `body` after `prev` (or the genesis hash) and seals it. */
export function sealAuditEvent(body: AuditEventBody, prev: { seq: number; hash: string } | null): AuditEvent {
  const unsealed = { seq: (prev?.seq ?? 0) + 1, ...body, prevHash: prev?.hash ?? AUDIT_GENESIS_HASH };
  return { ...unsealed, hash: computeAuditEventHash(unsealed) };
}

export type AuditChainVerificationResult =
  | { ok: true; count: number; firstSeq: number; lastSeq: number; firstHash: string; lastHash: string }
  | { ok: false; index: number; seq: number; reason: string };

const HASH_RE = /^[0-9a-f]{64}$/;

export function verifyAuditChain(
  events: readonly AuditEvent[],
  options: { expectedFirstPrevHash?: string; requireContiguous?: boolean } = {},
): AuditChainVerificationResult {
  const contiguous = options.requireContiguous ?? true;
  let prev: AuditEvent | undefined;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const seq = typeof event?.seq === "number" ? event.seq : -1;
    const bad = (reason: string) => ({ ok: false, index, seq, reason }) as const;
    if (!event || typeof event !== "object" || !Number.isSafeInteger(seq) || seq < 1)
      return bad("invalid_seq");
    if (!HASH_RE.test(String(event.hash)) || !HASH_RE.test(String(event.prevHash)))
      return bad("invalid_hash");
    if (prev) {
      if (seq <= prev.seq) return bad("seq_not_increasing");
      if (contiguous && seq !== prev.seq + 1) return bad("seq_gap");
      if (event.prevHash !== prev.hash) return bad("prev_hash_mismatch");
    } else {
      if (seq === 1 && event.prevHash !== AUDIT_GENESIS_HASH) return bad("genesis_mismatch");
      const expected = options.expectedFirstPrevHash;
      if (expected !== undefined && event.prevHash !== expected) return bad("prev_hash_mismatch");
    }
    const { hash, ...body } = event;
    if (computeAuditEventHash(body) !== hash) return bad("hash_mismatch");
    prev = event;
  }
  const first = events[0];
  const anchor = options.expectedFirstPrevHash ?? AUDIT_GENESIS_HASH;
  return {
    ok: true,
    count: events.length,
    firstSeq: first?.seq ?? 0,
    lastSeq: prev?.seq ?? 0,
    firstHash: first?.hash ?? anchor,
    lastHash: prev?.hash ?? anchor,
  };
}

export interface AuditExportManifest {
  readonly version: 1;
  readonly nodeId: string;
  readonly exportedAtMs: number;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly count: number;
  readonly firstPrevHash: string;
  readonly firstHash: string;
  readonly lastHash: string;
  readonly archiveKey: string;
  readonly archiveSha256: string;
  readonly archiveBytes: number;
  readonly compression: "gzip";
  readonly format: "jsonl";
}

/** Fail-closed decoder for a manifest read back from an artifact store. */
export function decodeAuditExportManifest(raw: unknown): AuditExportManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const ints = ["exportedAtMs", "fromSeq", "toSeq", "count", "archiveBytes"];
  const hashes = ["firstPrevHash", "firstHash", "lastHash", "archiveSha256"];
  if (m.version !== 1 || m.compression !== "gzip" || m.format !== "jsonl") return null;
  if (typeof m.nodeId !== "string" || typeof m.archiveKey !== "string") return null;
  if (!ints.every((k) => Number.isSafeInteger(m[k]) && Number(m[k]) >= 0)) return null;
  if (!hashes.every((k) => typeof m[k] === "string" && HASH_RE.test(m[k]))) return null;
  return m as unknown as AuditExportManifest;
}

const CLEAN_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

function safeNodeId(nodeId: string): string {
  if (CLEAN_NODE_ID_RE.test(nodeId)) return nodeId;
  const base =
    nodeId
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/^\.+/, "_")
      .slice(0, 48) || "node";
  const suffix = createHash("sha256").update(nodeId).digest("hex").slice(0, 12);
  return `${base}-${suffix}`;
}

function datePath(dateUtc: Date | number): string {
  const d = new Date(dateUtc);
  if (Number.isNaN(d.getTime())) throw new TypeError("invalid_audit_export_date");
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
}
const exportBase = (
  dateUtc: Date | number,
  nodeId: string,
  fromSeq: number,
  toSeq: number,
  anchor?: string,
) => {
  const tag = anchor ? `-${anchor.slice(0, 12)}` : "";
  return `audit/${datePath(dateUtc)}/${safeNodeId(nodeId)}-${fromSeq}-${toSeq}${tag}`;
};

export const auditExportArchiveKey = (
  date: Date | number,
  nodeId: string,
  fromSeq: number,
  toSeq: number,
  anchor?: string,
) => `${exportBase(date, nodeId, fromSeq, toSeq, anchor)}.jsonl.gz`;
export const auditExportManifestKey = (
  date: Date | number,
  nodeId: string,
  fromSeq: number,
  toSeq: number,
  anchor?: string,
) => `${exportBase(date, nodeId, fromSeq, toSeq, anchor)}.manifest.json`;
export const auditWatermarkKey = (nodeId: string) => `audit/_watermark/${safeNodeId(nodeId)}.json`;

export const DEFAULT_MAX_ARCHIVE_INFLATED_BYTES = 64 * 1024 * 1024;

export type AuditArchiveVerificationResult =
  | { ok: true; count: number; fromSeq: number; toSeq: number; events: readonly AuditEvent[] }
  | { ok: false; reason: string; index?: number; seq?: number };

/** Gunzips and checks an export archive (and its manifest when given). Never throws. */
export function verifyAuditExportArchive(
  gzipBytes: Uint8Array,
  manifest?: AuditExportManifest,
  options: { maxInflatedBytes?: number } = {},
): AuditArchiveVerificationResult {
  const fail = (reason: string, extra?: { index?: number; seq?: number }) =>
    ({ ok: false, reason, ...extra }) as const;
  if (manifest !== undefined) {
    if (!decodeAuditExportManifest(manifest)) return fail("invalid_manifest");
    if (gzipBytes.byteLength !== manifest.archiveBytes) return fail("archive_bytes_mismatch");
    if (createHash("sha256").update(gzipBytes).digest("hex") !== manifest.archiveSha256)
      return fail("archive_sha256_mismatch");
  }
  const maxOutputLength = options.maxInflatedBytes ?? DEFAULT_MAX_ARCHIVE_INFLATED_BYTES;
  let text: string;
  try {
    const inflated = gunzipSync(gzipBytes, { maxOutputLength });
    text = new TextDecoder("utf-8", { fatal: true }).decode(inflated);
  } catch (error) {
    return fail(`archive_unreadable:${error instanceof Error ? error.message.slice(0, 64) : "unknown"}`);
  }
  const events: AuditEvent[] = [];
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (let i = 0; i < lines.length; i++) {
    try {
      events.push(JSON.parse(lines[i] ?? "") as AuditEvent);
    } catch {
      return fail(`invalid_json_line:${i + 1}`, { index: i });
    }
  }
  if (!events.length) return fail("empty_archive");
  let chain: AuditChainVerificationResult;
  try {
    chain = verifyAuditChain(events, {
      requireContiguous: true,
      ...(manifest ? { expectedFirstPrevHash: manifest.firstPrevHash } : {}),
    });
  } catch (error) {
    return fail(`chain_error:${error instanceof Error ? error.message.slice(0, 64) : "unknown"}`);
  }
  if (!chain.ok) {
    return fail(`chain_${chain.reason}:${chain.index}`, {
      index: chain.index,
      ...(chain.seq !== undefined ? { seq: chain.seq } : {}),
    });
  }
  if (manifest) {
    if (chain.count !== manifest.count) return fail("count_mismatch");
    if (chain.firstSeq !== manifest.fromSeq || chain.lastSeq !== manifest.toSeq)
      return fail("range_mismatch");
    if (chain.firstHash !== manifest.firstHash || chain.lastHash !== manifest.lastHash)
      return fail("hash_anchor_mismatch");
  }
  return { ok: true, count: chain.count, fromSeq: chain.firstSeq, toSeq: chain.lastSeq, events };
}

/**
 * `principalId`: `undefined` = every principal, `null` = system events only, a string = that principal.
 * `sinceMs` is inclusive, `untilMs` exclusive; `cursor` is the previous page's `nextCursor`.
 */
export interface AuditQuery {
  readonly principalId?: string | null;
  readonly event?: AuditEventType;
  readonly leaseId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly cursor?: string;
  readonly limit?: number;
}
export interface AuditQueryPage {
  readonly events: readonly AuditEvent[];
  readonly nextCursor?: string;
}
/**
 * Selects one contiguous `seq` run so the archive verifies as an unbroken chain: it starts at the first
 * event with `seq >= fromSeq` and `tsMs >= sinceMs`, and stops before the first later event with
 * `tsMs >= untilMs` or after `maxEvents` (default 10,000, at most 100,000).
 */
export interface AuditExportRequest {
  readonly fromSeq?: number;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly maxEvents?: number;
}
export type AuditExportReply =
  | { readonly exported: true; readonly count: number; readonly manifest: AuditExportManifest }
  | { readonly exported: false; readonly count: 0 };

export interface AuditStore {
  readonly kind: "memory" | "sqlite" | "postgres";
  append(input: AuditEventInput): Promise<AuditEvent>;
  query(query: AuditQuery): Promise<AuditQueryPage>;
  exportRange(request: AuditExportRequest): Promise<readonly AuditEvent[]>;
  /** Last `seq` and `hash` (`0` and the genesis hash when empty). */
  latest(): Promise<{ seq: number; hash: string }>;
  close(): Promise<void>;
}

export interface AuditSqlResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount?: number | null;
}
export interface AuditSqlCheckedOutClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<AuditSqlResult<Row>>;
  release(): void | Promise<void>;
}
/** Structurally the same as fleet's `PostgresQueryClient` (`pg.Pool`, `Bun.SQL` wrapper). */
export interface AuditSqlClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<AuditSqlResult<Row>>;
  connect(): Promise<AuditSqlCheckedOutClient>;
  close?(): Promise<void> | void;
  end?(): Promise<void> | void;
}
export type AuditStoreConfig =
  | { readonly kind: "memory"; readonly maxEvents?: number }
  | { readonly kind: "sqlite"; readonly path: string }
  | { readonly kind: "postgres"; readonly client: AuditSqlClient; readonly tableName?: string };
