// SPDX-License-Identifier: Apache-2.0
// `/v1/workspaces`, `/v1/extensions` and the files of a closed lease: the same on a daemon and a router.
import { type Artifact, type ArtifactStore, artifactKeys, type LeaseArchive } from "./artifacts.ts";
import type { AuditLog } from "./audit.ts";
import {
  checkExtension,
  type ExtensionRecord,
  ExtensionValidationError,
  type ListExtensionsReply,
  MAX_EXTENSION_ZIP_BYTES,
  MAX_EXTENSIONS_PER_PRINCIPAL,
} from "./extensions.ts";
import { isSafeBasename } from "./file-transfer.ts";
import { badRequest, HttpError, jsonReply, readCapped } from "./http-server.ts";
import { WIRE_LIMITS } from "./http-types.ts";
import type { LeaseDownloadEntry } from "./pdf-types.ts";
import { isValidId, type LeaseTraceSummary, traceReplyHeaders } from "./traces.ts";
import { inTurn } from "./turns.ts";
import { ZipError } from "./zip.ts";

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

const OCTET = "application/octet-stream";
const notFound = (reason: string) => new HttpError(404, "not_found", reason);
const tooLarge = (reason: string) => new HttpError(413, "payload_too_large", reason);

export const fileReply = (
  body: BodyInit,
  file: { filename: string; bytes: number; sha256?: string; contentType?: string },
  requestId: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(body, {
    headers: {
      "content-type": file.contentType ?? OCTET,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      "content-length": String(file.bytes),
      ...(file.sha256 ? { etag: `"${file.sha256}"` } : {}),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-request-id": requestId,
      ...headers,
    },
  });

/** A path segment, or a refusal when it is not valid percent-encoding. */
export function decodeSegment(raw: string, reason: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw badRequest(reason);
  }
}

const toWorkspaceFile = ({ key, bytes, sha256, updatedAtMs, contentType }: Artifact): WorkspaceFileEntry => ({
  filename: decodeURIComponent(key.slice(key.lastIndexOf("/") + 1)),
  bytes,
  sha256,
  updatedAtMs,
  contentType,
});
export const listWorkspaceFiles = async (
  store: ArtifactStore,
  principalId: string,
  workspaceId: string,
): Promise<WorkspaceFileEntry[]> =>
  (await store.list(artifactKeys.workspace(principalId, workspaceId))).map(toWorkspaceFile);

export interface ArtifactRequest {
  readonly store: ArtifactStore | undefined;
  readonly principalId: string;
  readonly requestId: string;
  readonly audit: AuditLog;
}

async function serveWorkspace(
  req: Request,
  { principalId, requestId, audit }: ArtifactRequest,
  store: ArtifactStore,
  workspaceId: string,
  file: string | undefined,
): Promise<Response> {
  const prefix = artifactKeys.workspace(principalId, workspaceId);
  const record = (event: "workspace.put" | "workspace.deleted", resourceId: string, meta: object) =>
    audit.record({ event, principalId, resourceId, outcome: "ok", meta: { workspaceId, ...meta } });
  if (file === undefined) {
    if (req.method !== "DELETE") throw notFound("route_not_found");
    const files = await store.list(prefix);
    for (const { key } of files) await store.delete(key);
    record("workspace.deleted", workspaceId, { deletedFiles: files.length });
    return jsonReply(200, { ok: true, deleted: true, workspaceId, deletedFiles: files.length }, requestId);
  }
  if (file === "") {
    if (req.method !== "GET") throw notFound("route_not_found");
    return jsonReply(
      200,
      { workspaceId, files: await listWorkspaceFiles(store, principalId, workspaceId) },
      requestId,
    );
  }
  const filename = decodeSegment(file, "invalid_filename");
  if (!isSafeBasename(filename)) throw badRequest("invalid_filename");
  const key = artifactKeys.in(prefix, filename);
  if (req.method === "GET") {
    const found = await store.get(key);
    if (!found) throw notFound("workspace_file_not_found");
    return fileReply(found.body, { ...found, filename }, requestId);
  }
  if (req.method === "DELETE") {
    if (!(await store.delete(key))) throw notFound("workspace_file_not_found");
    record("workspace.deleted", `${workspaceId}/${filename}`, { deletedFiles: 1 });
    return jsonReply(200, { ok: true, deleted: true, filename }, requestId);
  }
  if (req.method !== "PUT") throw notFound("route_not_found");
  const body = await readCapped(req, WIRE_LIMITS.MAX_UPLOAD_BYTES);
  if (!body) throw tooLarge("upload_too_large");
  const type = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const contentType = /^[a-z0-9.+-]{1,64}\/[a-z0-9.+-]{1,64}$/.test(type) ? type : OCTET;
  const saved = await inTurn(prefix, async () => {
    const others = (await store.list(prefix)).filter((other) => other.key !== key);
    const bytes = others.reduce((total, other) => total + other.bytes, body.byteLength);
    if (
      others.length >= WIRE_LIMITS.MAX_LEASE_UPLOAD_FILES ||
      bytes > WIRE_LIMITS.MAX_LEASE_UPLOAD_TOTAL_BYTES
    )
      throw tooLarge("workspace_quota_exceeded");
    return store.put(key, body, { contentType });
  });
  record("workspace.put", `${workspaceId}/${filename}`, { bytes: body.byteLength });
  return jsonReply(201, saved && toWorkspaceFile(saved), requestId);
}

/** The HTTP answer to an extension that may not be used. */
export function extensionRefusal(error: unknown): unknown {
  if (error instanceof ExtensionValidationError) {
    const { isForbidden, reason } = error;
    return new HttpError(isForbidden ? 403 : 400, isForbidden ? "forbidden" : "bad_request", reason);
  }
  return error instanceof ZipError ? badRequest(`invalid_zip:${error.reason}`) : error;
}

async function serveExtension(
  req: Request,
  { principalId, requestId, audit }: ArtifactRequest,
  store: ArtifactStore,
  extensionId: string | undefined,
): Promise<Response> {
  const prefix = artifactKeys.extensions(principalId);
  const records = async () => (await store.list(prefix)).map(({ about }) => about as ExtensionRecord);
  if (extensionId === undefined) {
    if (req.method !== "GET") throw notFound("route_not_found");
    return jsonReply(200, { extensions: await records() } satisfies ListExtensionsReply, requestId);
  }
  const key = artifactKeys.in(prefix, extensionId);
  const seen = { principalId, resourceId: extensionId } as const;
  if (req.method === "GET") {
    const found = (await records()).find((record) => record.extensionId === extensionId);
    if (!found) throw notFound("extension_not_found");
    return jsonReply(200, found, requestId);
  }
  if (req.method === "DELETE") {
    const deleted = await store.delete(key);
    if (deleted) audit.record({ event: "extension.deleted", ...seen, outcome: "ok" });
    return jsonReply(200, { deleted }, requestId);
  }
  if (req.method !== "PUT") throw notFound("route_not_found");
  if (
    !/^application\/(?:zip|octet-stream|x-zip-compressed)\b/i.test(req.headers.get("content-type") ?? OCTET)
  )
    throw new HttpError(415, "unsupported_media_type", "expected_zip_or_octet_stream");
  const archive = await readCapped(req, MAX_EXTENSION_ZIP_BYTES);
  if (!archive) throw tooLarge("extension_too_large");
  if (!archive.byteLength) throw badRequest("empty_body");
  try {
    const { files: _files, ...checked } = checkExtension(archive);
    const record: ExtensionRecord = { extensionId, ...checked, uploadedAtMs: Date.now() };
    await inTurn(prefix, async () => {
      const others = (await records()).filter((other) => other.extensionId !== extensionId);
      if (others.length >= MAX_EXTENSIONS_PER_PRINCIPAL)
        throw new HttpError(403, "forbidden", "extension_quota_exceeded");
      await store.put(key, archive, { contentType: "application/zip", about: record });
    });
    const { bytes, sha256 } = record;
    audit.record({ event: "extension.uploaded", ...seen, outcome: "ok", meta: { bytes, sha256 } });
    return jsonReply(201, record, requestId);
  } catch (error) {
    const refusal = extensionRefusal(error);
    if (refusal instanceof HttpError && refusal.status === 403)
      audit.record({ event: "extension.uploaded", ...seen, outcome: "denied", reason: refusal.reason });
    throw refusal;
  }
}

/** `/v1/workspaces/:id[/files[/:name]]` and `/v1/extensions[/:id]`; undefined for any other path. */
export function serveArtifacts(req: Request, request: ArtifactRequest): Promise<Response> | undefined {
  const { pathname } = new URL(req.url);
  const [, workspace, files, file = ""] =
    /^\/v1\/workspaces\/([^/]+)(\/files(?:\/([^/]+))?)?$/.exec(pathname) ?? [];
  const [isExtension, extension] = /^\/v1\/extensions(?:\/([^/]+))?$/.exec(pathname) ?? [];
  if (!workspace && !isExtension) return undefined;
  const { store } = request;
  if (!store) throw badRequest("artifact_store_unavailable");
  const id = decodeSegment(workspace ?? extension ?? "", "invalid_id");
  if (extension === undefined && !workspace) return serveExtension(req, request, store, undefined);
  if (!isValidId(id)) throw badRequest(workspace ? "invalid_workspace_id" : "invalid_extension_id");
  return workspace
    ? serveWorkspace(req, request, store, id, files && file)
    : serveExtension(req, request, store, id);
}

/** A closed lease's downloads or traces, or the one called `name`. */
export async function serveLeaseArchive(
  { store, principalId, requestId, audit }: ArtifactRequest,
  leaseId: string,
  kind: LeaseArchive,
  name: string | undefined,
): Promise<Response> {
  const prefix = artifactKeys.archive(principalId, leaseId, kind);
  const listed = store ? await store.list(prefix) : [];
  if (!store || !listed.length) throw notFound("lease_not_found");
  const entries = listed.map(({ about }) => about as LeaseDownloadEntry & LeaseTraceSummary);
  if (name === undefined) return jsonReply(200, { [kind]: entries, archived: true }, requestId);
  const isTrace = kind === "traces";
  let chosen = entries.find((entry) => (isTrace ? entry.traceId : entry.filename) === name);
  if (!chosen && !isTrace) {
    const [suggested, another] = entries.filter((entry) => entry.suggestedFilename === name);
    if (another) throw new HttpError(409, "bad_request", "download_ambiguous");
    chosen = suggested;
  }
  const found =
    chosen && (await store.get(artifactKeys.in(prefix, isTrace ? chosen.traceId : chosen.filename)));
  if (!chosen || !found) throw notFound(isTrace ? "trace_not_found" : "download_not_found");
  if (!isTrace) return fileReply(found.body, { ...found, filename: chosen.filename }, requestId);
  const meta = { bytes: found.bytes, archived: true };
  audit.record({ event: "trace.downloaded", principalId, leaseId, resourceId: name, outcome: "ok", meta });
  const file = { ...found, filename: `${name}.belljartrace` };
  return fileReply(found.body, file, requestId, traceReplyHeaders(chosen));
}
