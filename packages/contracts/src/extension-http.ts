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
  type ListExtensionsReply,
  MAX_EXTENSION_ZIP_BYTES,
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

const ALLOWED_UPLOAD_TYPES = new Set([
  "application/zip",
  "application/octet-stream",
  "application/x-zip-compressed",
]);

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

export async function listExtensions(store: ArtifactStore, principalId: string): Promise<ExtensionRecord[]> {
  const prefix = extensionsPrefix(principalId);
  const records: ExtensionRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, cursor === undefined ? {} : { cursor });
    for (const item of page.items) {
      if (!item.key.endsWith(".meta.json")) continue;
      const id = item.key.slice(prefix.length, -".meta.json".length);
      const rec = await getExtensionRecord(store, principalId, id);
      if (rec) records.push(rec);
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return records.sort((a, b) => a.extensionId.localeCompare(b.extensionId));
}

export async function deleteExtension(
  store: ArtifactStore,
  principalId: string,
  extensionId: string,
): Promise<boolean> {
  if (!isValidExtensionId(extensionId)) return false;
  const existing = await store.head(extensionMetaKey(principalId, extensionId));
  const [delZip, delMeta] = await Promise.all([
    store.delete(extensionZipKey(principalId, extensionId)),
    store.delete(extensionMetaKey(principalId, extensionId)),
  ]);
  return Boolean(existing) || delZip || delMeta;
}

/** Handles `GET /v1/extensions` and `GET|PUT|DELETE /v1/extensions/:id`. */
export async function serveExtensionRoute(
  req: Request,
  path: string,
  store: ArtifactStore | undefined,
  principalId: string | undefined,
  requestId: string,
  onAudit?: ExtensionAuditHook,
): Promise<Response> {
  if (!principalId) {
    await req.body?.cancel("unauthorized").catch((e: unknown) => log("ext: cancel failed: %s", String(e)));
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
    const body = await readZipBody(req);
    if (!body.ok) return errorResponse(body.status, body.code, body.reason, requestId);
    let validated: ReturnType<typeof validateExtensionZip>;
    try {
      validated = validateExtensionZip(body.bytes);
    } catch (error) {
      if (error instanceof ExtensionValidationError) {
        const forbidden =
          error.reason.startsWith("blocked_permission:") ||
          error.reason.startsWith("forbidden_manifest_field:") ||
          error.reason === "unsafe_content_security_policy";
        return errorResponse(
          forbidden ? 403 : 400,
          forbidden ? "forbidden" : "bad_request",
          error.reason,
          requestId,
        );
      }
      if (error instanceof ZipError) {
        const tooLarge =
          error.reason === "archive_too_large" || error.reason === "uncompressed_size_exceeded";
        return errorResponse(
          tooLarge ? 413 : 400,
          tooLarge ? "payload_too_large" : "bad_request",
          `invalid_zip:${error.reason}`,
          requestId,
        );
      }
      throw error;
    }
    const record: ExtensionRecord = {
      extensionId,
      name: validated.manifest.name,
      version: validated.manifest.version,
      manifestVersion: 3,
      permissions: validated.manifest.permissions,
      optionalPermissions: validated.manifest.optionalPermissions,
      hostPermissions: validated.manifest.hostPermissions,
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
  }

  return errorResponse(404, "not_found", "route_not_found", requestId);
}
