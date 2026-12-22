// SPDX-License-Identifier: Apache-2.0
// Artifact store contract: errors, object types, key rules, tenant key builders and workspace wire types.
import { BelljarError } from "./errors.ts";
import type { LeaseDownloadEntry } from "./pdf-types.ts";
import { normalizeEtag, sha256Hex } from "./s3-sigv4.ts";

export type ArtifactConflictReason = "already_exists" | "etag_mismatch";

/** A conditional `put` lost: the key already exists (`ifNoneMatch: "*"`) or its ETag moved (`ifMatch`). */
export class ArtifactConflictError extends BelljarError {
  readonly code = "ARTIFACT_CONFLICT" as const;
  constructor(
    readonly key: string,
    readonly reason: ArtifactConflictReason,
  ) {
    super(`artifact ${reason}: ${key}`);
    this.name = "ArtifactConflictError";
  }
}

/** Bad input, bad configuration or a backend failure; `status` is the backend HTTP status when there was one. */
export class ArtifactStoreError extends BelljarError {
  readonly code = "ARTIFACT_STORE_ERROR" as const;
  constructor(
    readonly reason: string,
    readonly status?: number,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(status === undefined ? reason : `${reason} (HTTP ${status})`, options);
    this.name = "ArtifactStoreError";
  }
}

export interface ArtifactMeta {
  readonly key: string;
  readonly bytes: number;
  /** Opaque per backend (SHA-256 for memory and local, the S3 ETag for S3); pass it back as `ifMatch`. */
  readonly etag: string;
  readonly contentType?: string;
  readonly sha256?: string;
  readonly updatedAtMs: number;
  readonly metadata?: Readonly<Record<string, string>>;
}
export type ArtifactObject = ArtifactMeta & { readonly body: Uint8Array };
export interface ArtifactPutOptions {
  readonly contentType?: string;
  /** Keys `[a-z0-9-]`, values printable ASCII; at most 2 KiB in total. */
  readonly metadata?: Readonly<Record<string, string>>;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: "*";
}
export interface ArtifactListOptions {
  readonly limit?: number;
  readonly cursor?: string;
}
export interface ArtifactListResult {
  readonly items: readonly ArtifactMeta[];
  readonly nextCursor?: string;
}
export interface ArtifactStore {
  readonly kind: "memory" | "local" | "s3";
  get(key: string): Promise<ArtifactObject | null>;
  head(key: string): Promise<ArtifactMeta | null>;
  put(key: string, body: Uint8Array, options?: ArtifactPutOptions): Promise<ArtifactMeta>;
  /** `true` when removed. S3 answers 204 whether or not the key existed, so S3 reports `true` for absent keys. */
  delete(key: string): Promise<boolean>;
  /** Keys starting with `prefix` (`""` or a key, optionally ending in `/`), sorted, at most `limit` (1..1000). */
  list(prefix: string, options?: ArtifactListOptions): Promise<ArtifactListResult>;
}

/** One file in a persistent workspace. */
export interface WorkspaceFileEntry {
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly updatedAtMs: number;
  readonly contentType?: string;
}
export interface ListWorkspaceFilesReply {
  readonly workspaceId: string;
  readonly files: readonly WorkspaceFileEntry[];
}
/** A lease download copied to the artifact store so it outlives the lease. */
export type ArchivedLeaseDownload = LeaseDownloadEntry & { readonly archivedAtMs: number };
export interface ArchivedDownloadsIndex {
  readonly leaseId: string;
  readonly downloads: readonly ArchivedLeaseDownload[];
}
/** A finalized `.belljartrace` archived to the artifact store so it outlives the lease. */
export interface ArchivedLeaseTrace {
  readonly traceId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly entryCount: number;
  readonly publicKeyPem: string;
  readonly droppedExchanges: number;
  readonly droppedEntries: number;
  readonly startedAtMs: number;
  readonly stoppedAtMs: number;
  readonly archivedAtMs: number;
}
export interface ArchivedTracesIndex {
  readonly leaseId: string;
  readonly traces: readonly ArchivedLeaseTrace[];
}

export const RESERVED_SUFFIXES = [".belljar-meta.json", ".belljar-lock", ".belljar-tmp"] as const;
const MAX_KEY_LENGTH = 512;
const MAX_LIST_LIMIT = 1000;

const invalidKey = (detail: string) => new ArtifactStoreError(`invalid_key:${detail}`);

/** Returns `raw` when it is a safe relative key; throws `ArtifactStoreError` (`invalid_key:*`) otherwise. */
export function normalizeArtifactKey(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) throw invalidKey("empty");
  if (raw.length > MAX_KEY_LENGTH) throw invalidKey("too_long");
  if (/[\p{Cc}\\?#]/u.test(raw)) throw invalidKey("forbidden_character");
  if (raw.startsWith("/") || raw.endsWith("/")) throw invalidKey("edge_slash");
  for (const segment of raw.split("/")) {
    if (segment === "") throw invalidKey("empty_segment");
    if (segment === "." || segment === "..") throw invalidKey("dot_segment");
  }
  if (RESERVED_SUFFIXES.some((suffix) => raw.endsWith(suffix))) throw invalidKey("reserved_suffix");
  return raw;
}

/** `""`, or a valid key with an optional trailing `/`. */
export function normalizeArtifactPrefix(raw: string): string {
  if (raw === "") return "";
  const slash = raw.endsWith("/");
  return `${normalizeArtifactKey(slash ? raw.slice(0, -1) : raw)}${slash ? "/" : ""}`;
}

/** Same namespace hash as profile storage: principals never appear in bucket paths. */
export function tenantArtifactPrefix(principalId: string): string {
  return sha256Hex(principalId).slice(0, 32);
}

export function isValidWorkspaceId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw);
}

export function isValidExtensionId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw);
}

export function isValidTraceId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw !== "start" &&
    raw !== "stop" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw)
  );
}

function workspaceBase(principalId: string, workspaceId: string): string {
  if (!isValidWorkspaceId(workspaceId)) throw new ArtifactStoreError("invalid_workspace_id");
  return `workspaces/${tenantArtifactPrefix(principalId)}/${workspaceId}`;
}
const leaseBase = (principalId: string, leaseId: string) =>
  `leases/${tenantArtifactPrefix(principalId)}/${encodeURIComponent(leaseId)}`;
export const profileArtifactKey = (principalId: string, profileId: string) =>
  normalizeArtifactKey(`profiles/${tenantArtifactPrefix(principalId)}/${encodeURIComponent(profileId)}.json`);
export const leaseDownloadIndexKey = (principalId: string, leaseId: string) =>
  normalizeArtifactKey(`${leaseBase(principalId, leaseId)}/downloads-index.json`);
export const leaseDownloadFileKey = (principalId: string, leaseId: string, filename: string) =>
  normalizeArtifactKey(`${leaseBase(principalId, leaseId)}/downloads/${encodeURIComponent(filename)}`);
export const leaseTraceIndexKey = (principalId: string, leaseId: string) =>
  normalizeArtifactKey(`${leaseBase(principalId, leaseId)}/traces-index.json`);
export const leaseTraceFileKey = (principalId: string, leaseId: string, traceId: string) => {
  if (!isValidTraceId(traceId)) throw new ArtifactStoreError("invalid_trace_id");
  return normalizeArtifactKey(`${leaseBase(principalId, leaseId)}/traces/${traceId}.belljartrace`);
};
export const workspaceFilesPrefix = (principalId: string, workspaceId: string) =>
  `${workspaceBase(principalId, workspaceId)}/files/`;
export const workspaceFileKey = (principalId: string, workspaceId: string, filename: string) =>
  normalizeArtifactKey(`${workspaceFilesPrefix(principalId, workspaceId)}${encodeURIComponent(filename)}`);
export const extensionsPrefix = (principalId: string) => `extensions/${tenantArtifactPrefix(principalId)}/`;
export const extensionZipKey = (principalId: string, extensionId: string) => {
  if (!isValidExtensionId(extensionId)) throw new ArtifactStoreError("invalid_extension_id");
  return normalizeArtifactKey(`${extensionsPrefix(principalId)}${extensionId}.zip`);
};
export const extensionMetaKey = (principalId: string, extensionId: string) => {
  if (!isValidExtensionId(extensionId)) throw new ArtifactStoreError("invalid_extension_id");
  return normalizeArtifactKey(`${extensionsPrefix(principalId)}${extensionId}.meta.json`);
};

export function validatePutOptions(options: ArtifactPutOptions): void {
  if (options.contentType !== undefined && !/^[\x20-\x7e]{1,256}$/.test(options.contentType)) {
    throw new ArtifactStoreError("invalid_content_type");
  }
  if (options.ifNoneMatch !== undefined && options.ifNoneMatch !== "*") {
    throw new ArtifactStoreError("invalid_if_none_match");
  }
  if (options.ifMatch !== undefined && !/^[\x21-\x7e]{1,256}$/.test(options.ifMatch)) {
    throw new ArtifactStoreError("invalid_if_match");
  }
  let total = 0;
  for (const [name, value] of Object.entries(options.metadata ?? {})) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || name.startsWith("belljar-")) {
      throw new ArtifactStoreError(`invalid_metadata_key:${name}`);
    }
    if (!/^[\x20-\x7e]{0,1024}$/.test(value)) throw new ArtifactStoreError(`invalid_metadata_value:${name}`);
    total += name.length + value.length;
  }
  if (total > 2048) throw new ArtifactStoreError("metadata_too_large");
}

export function checkPreconditions(
  key: string,
  currentEtag: string | undefined,
  options: ArtifactPutOptions,
): void {
  if (options.ifNoneMatch === "*" && currentEtag !== undefined)
    throw new ArtifactConflictError(key, "already_exists");
  if (options.ifMatch !== undefined && normalizeEtag(options.ifMatch) !== currentEtag) {
    throw new ArtifactConflictError(key, "etag_mismatch");
  }
}

export function contentMeta(key: string, body: Uint8Array, options: ArtifactPutOptions): ArtifactMeta {
  const sha256 = sha256Hex(body);
  return {
    key,
    bytes: body.byteLength,
    etag: sha256,
    sha256,
    updatedAtMs: Date.now(),
    ...(options.contentType !== undefined ? { contentType: options.contentType } : {}),
    ...(options.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
  };
}

export function listLimit(options: ArtifactListOptions): number {
  const limit = options.limit ?? MAX_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
    throw new ArtifactStoreError("invalid_limit");
  return limit;
}

/** Cursor pagination over sorted keys: the cursor is the last key of the previous page. */
export function pageKeys(
  keys: string[],
  options: ArtifactListOptions,
): { page: string[]; nextCursor?: string } {
  const limit = listLimit(options);
  const sorted = keys.sort();
  const after = options.cursor;
  const start = after === undefined ? 0 : sorted.findIndex((k) => k > after);
  const rest = start < 0 ? [] : sorted.slice(start);
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return rest.length > limit && last !== undefined ? { page, nextCursor: last } : { page };
}
