// SPDX-License-Identifier: Apache-2.0
// Single-owner HTTP route handler for `/v1/extensions` and `/v1/extensions/:id`, shared by daemon and FleetRouter.
import { debuglog } from "node:util";
import {
  type ArtifactStore,
  extensionMetaKey,
  extensionsPrefix,
  extensionZipKey,
  isValidExtensionId,
} from "./artifact-types.ts";
import {
  type ExtensionRecord,
  ExtensionValidationError,
  isForbiddenExtensionReason,
  type ListExtensionsReply,
  MAX_EXTENSION_ZIP_BYTES,
  MAX_EXTENSIONS_PER_PRINCIPAL,
  validateExtensionZip,
} from "./extension-validate.ts";
import type { WireErrorBody, WireErrorCode } from "./http-types.ts";
import { ZipError } from "./zip.ts";

const log = debuglog("belljar");

export type ExtensionAuditEvent = "extension.uploaded" | "extension.deleted";

export interface ExtensionAuditInfo {
  readonly principalId: string;
  readonly extensionId: string;
  readonly bytes?: number;
  readonly sha256?: string;
}

export type ExtensionAuditHook = (event: ExtensionAuditEvent, info: ExtensionAuditInfo) => void;

export interface ExtensionDeniedInfo {
  readonly status: number;
  readonly code: WireErrorCode;
  readonly reason: string;
  readonly principalId?: string;
  readonly extensionId?: string;
}

export type ExtensionDeniedHook = (info: ExtensionDeniedInfo) => void;

const ALLOWED_UPLOAD_TYPES = new Set([
  "application/zip",
  "application/octet-stream",
  "application/x-zip-compressed",
]);

/** Serializes concurrent PUT/DELETE writes per `(principalId, extensionId)` in-process so zip & meta stay paired. */
const writeQueues = new Map<string, Promise<unknown>>();

function serializeExtensionWrite<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(run, run);
  const cleanup = next.then(
    () => {
      if (writeQueues.get(key) === cleanup) writeQueues.delete(key);
    },
    () => {
      if (writeQueues.get(key) === cleanup) writeQueues.delete(key);
    },
  );
  writeQueues.set(key, cleanup);
  return next;
}

function jsonResponse(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

function errorResponse(status: number, code: WireErrorCode, reason: string, requestId: string): Response {
  const body: WireErrorBody = { error: { code, reason, requestId } };
  return jsonResponse(status, body, requestId);
}

async function readZipBody(
  req: Request,
): Promise<
  { ok: true; bytes: Uint8Array } | { ok: false; status: number; code: WireErrorCode; reason: string }
> {
  const rawCt =
    (req.headers.get("content-type") ?? "application/zip").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (rawCt && !ALLOWED_UPLOAD_TYPES.has(rawCt)) {
    await req.body
      ?.cancel("unsupported_media_type")
      .catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
    return { ok: false, status: 415, code: "unsupported_media_type", reason: "expected_zip_or_octet_stream" };
  }
  const declared = Number(req.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_EXTENSION_ZIP_BYTES) {
    await req.body
      ?.cancel("payload_too_large")
      .catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
    return { ok: false, status: 413, code: "payload_too_large", reason: "extension_too_large" };
  }
  const reader = req.body?.getReader();
  if (!reader) return { ok: false, status: 400, code: "bad_request", reason: "empty_body" };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_EXTENSION_ZIP_BYTES) {
        await reader
          .cancel("payload_too_large")
          .catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
        return { ok: false, status: 413, code: "payload_too_large", reason: "extension_too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return { ok: false, status: 400, code: "bad_request", reason: "empty_body" };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function getExtensionRecord(
  store: ArtifactStore,
  principalId: string,
  extensionId: string,
): Promise<ExtensionRecord | null> {
  if (!isValidExtensionId(extensionId)) return null;
  const obj = await store.get(extensionMetaKey(principalId, extensionId));
  if (!obj) return null;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(obj.body)) as ExtensionRecord;
  } catch (error) {
    log("extensions: corrupt metadata for %s: %s", extensionId, String(error));
    return null;
  }
}

async function listExtensionIds(
  store: ArtifactStore,
  principalId: string,
  limit = MAX_EXTENSIONS_PER_PRINCIPAL,
): Promise<string[]> {
  const prefix = extensionsPrefix(principalId);
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, cursor === undefined ? {} : { cursor });
    for (const item of page.items) {
      if (!item.key.endsWith(".meta.json")) continue;
      ids.push(item.key.slice(prefix.length, -".meta.json".length));
      if (ids.length >= limit) return ids;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return ids;
}

export async function listExtensions(store: ArtifactStore, principalId: string): Promise<ExtensionRecord[]> {
  const ids = await listExtensionIds(store, principalId, MAX_EXTENSIONS_PER_PRINCIPAL);
  const records: ExtensionRecord[] = [];
  for (const id of ids) {
    const rec = await getExtensionRecord(store, principalId, id);
    if (rec) records.push(rec);
  }
  return records.sort((a, b) => a.extensionId.localeCompare(b.extensionId));
}

/** Deletes metadata first so a partial delete never leaves a dangling entry visible to GET/LIST/leases. */
export async function deleteExtension(
  store: ArtifactStore,
  principalId: string,
  extensionId: string,
): Promise<boolean> {
  if (!isValidExtensionId(extensionId)) return false;
  return serializeExtensionWrite(`${principalId}\0${extensionId}`, async () => {
    const existing = await store.head(extensionMetaKey(principalId, extensionId));
    const delMeta = await store.delete(extensionMetaKey(principalId, extensionId));
    const delZip = await store.delete(extensionZipKey(principalId, extensionId));
    return Boolean(existing) || delMeta || delZip;
  });
}

async function handlePutExtension(
  req: Request,
  store: ArtifactStore,
  principalId: string,
  extensionId: string,
  requestId: string,
  onAudit?: ExtensionAuditHook,
  onDenied?: ExtensionDeniedHook,
): Promise<Response> {
  const body = await readZipBody(req);
  if (!body.ok) return errorResponse(body.status, body.code, body.reason, requestId);
  let validated: ReturnType<typeof validateExtensionZip>;
  try {
    validated = validateExtensionZip(body.bytes);
  } catch (error) {
    if (error instanceof ExtensionValidationError) {
      const forbidden = isForbiddenExtensionReason(error.reason);
      const status = forbidden ? 403 : 400;
      const code: WireErrorCode = forbidden ? "forbidden" : "bad_request";
      if (forbidden) onDenied?.({ status, code, reason: error.reason, principalId, extensionId });
      return errorResponse(status, code, error.reason, requestId);
    }
    if (error instanceof ZipError) {
      const tooLarge = error.reason === "archive_too_large" || error.reason === "uncompressed_size_exceeded";
      return errorResponse(
        tooLarge ? 413 : 400,
        tooLarge ? "payload_too_large" : "bad_request",
        `invalid_zip:${error.reason}`,
        requestId,
      );
    }
    throw error;
  }

  return serializeExtensionWrite(`${principalId}\0${extensionId}`, async () => {
    const existing = await store.head(extensionMetaKey(principalId, extensionId));
    if (!existing) {
      const ids = await listExtensionIds(store, principalId, MAX_EXTENSIONS_PER_PRINCIPAL);
      if (ids.length >= MAX_EXTENSIONS_PER_PRINCIPAL) {
        onDenied?.({
          status: 403,
          code: "forbidden",
          reason: "extension_quota_exceeded",
          principalId,
          extensionId,
        });
        return errorResponse(403, "forbidden", "extension_quota_exceeded", requestId);
      }
    }
    const record: ExtensionRecord = {
      extensionId,
      name: validated.manifest.name,
      version: validated.manifest.version,
      manifestVersion: 3,
      permissions: validated.manifest.permissions,
      optionalPermissions: validated.manifest.optionalPermissions,
      hostPermissions: validated.manifest.hostPermissions,
      optionalHostPermissions: validated.manifest.optionalHostPermissions,
      bytes: validated.bytes,
      unpackedBytes: validated.unpackedBytes,
      fileCount: validated.fileCount,
      sha256: validated.sha256,
      uploadedAtMs: Date.now(),
    };
    // Write zip before metadata so a reader never observes a metadata entry whose zip is absent.
    await store.put(extensionZipKey(principalId, extensionId), body.bytes, {
      contentType: "application/zip",
    });
    await store.put(
      extensionMetaKey(principalId, extensionId),
      new TextEncoder().encode(JSON.stringify(record)),
      { contentType: "application/json" },
    );
    onAudit?.("extension.uploaded", {
      principalId,
      extensionId,
      bytes: record.bytes,
      sha256: record.sha256,
    });
    return jsonResponse(201, record, requestId);
  });
}

/** Handles `GET /v1/extensions` and `GET|PUT|DELETE /v1/extensions/:id`. */
export async function serveExtensionRoute(
  req: Request,
  path: string,
  store: ArtifactStore | undefined,
  principalId: string | undefined,
  requestId: string,
  onAudit?: ExtensionAuditHook,
  onDenied?: ExtensionDeniedHook,
): Promise<Response> {
  if (!principalId) {
    await req.body?.cancel("unauthorized").catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
    const reason = req.headers.get("authorization") ? "invalid_api_key" : "missing_credentials";
    onDenied?.({ status: 401, code: "unauthorized", reason });
    return errorResponse(401, "unauthorized", "invalid_api_key", requestId);
  }
  if (!store) {
    await req.body?.cancel("unavailable").catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
    return errorResponse(400, "bad_request", "artifact_store_unavailable", requestId);
  }

  if (path === "/v1/extensions") {
    if (req.method !== "GET") return errorResponse(404, "not_found", "route_not_found", requestId);
    const extensions = await listExtensions(store, principalId);
    const reply: ListExtensionsReply = { extensions };
    return jsonResponse(200, reply, requestId);
  }

  const match = /^\/v1\/extensions\/([^/]+)$/.exec(path);
  if (!match?.[1]) return errorResponse(404, "not_found", "route_not_found", requestId);
  let extensionId: string;
  try {
    extensionId = decodeURIComponent(match[1]);
  } catch {
    return errorResponse(400, "bad_request", "invalid_extension_id", requestId);
  }
  if (!isValidExtensionId(extensionId)) {
    return errorResponse(400, "bad_request", "invalid_extension_id", requestId);
  }

  if (req.method === "GET") {
    const rec = await getExtensionRecord(store, principalId, extensionId);
    if (!rec) return errorResponse(404, "not_found", "extension_not_found", requestId);
    return jsonResponse(200, rec, requestId);
  }

  if (req.method === "DELETE") {
    const deleted = await deleteExtension(store, principalId, extensionId);
    if (deleted) onAudit?.("extension.deleted", { principalId, extensionId });
    return jsonResponse(200, { deleted }, requestId);
  }

  if (req.method === "PUT") {
    return handlePutExtension(req, store, principalId, extensionId, requestId, onAudit, onDenied);
  }

  return errorResponse(404, "not_found", "route_not_found", requestId);
}
