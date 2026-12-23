// SPDX-License-Identifier: Apache-2.0
// Files that go into a session and what is kept of it afterwards.
import { readFileSync } from "node:fs";
import { debuglog } from "node:util";
import {
  type ArtifactStore,
  artifactKeys,
  badRequest,
  CatalogOpError,
  extensionRefusal,
  HttpError,
  inTurn,
  isSafeBasename,
  type LeaseTraceSummary,
  type LeaseUploadReceipt,
  listWorkspaceFiles,
  TRACE_CONTENT_TYPE,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { type StagedExtension, stageExtension } from "@belljar/engine";
import type { FinishedTrace, RuntimeSession } from "@belljar/runtime";
import type { Lease } from "./lease.ts";

const log = debuglog("belljar");
const { MAX_UPLOAD_BYTES, MAX_LEASE_UPLOAD_FILES, MAX_LEASE_UPLOAD_TOTAL_BYTES } = WIRE_LIMITS;

/** Streams an upload into the session. What others are still sending counts as already there. */
export async function receiveUpload(
  lease: Lease,
  runtime: RuntimeSession,
  filename: string,
  body: AsyncIterable<Uint8Array>,
  declaredBytes?: number,
): Promise<LeaseUploadReceipt> {
  if (!isSafeBasename(filename)) throw badRequest("invalid_filename");
  const others = [...runtime.listUploads().filter((file) => file.filename !== filename), ...lease.uploading];
  const room = MAX_LEASE_UPLOAD_TOTAL_BYTES - others.reduce((total, { bytes }) => total + bytes, 0);
  const isQuota = room < MAX_UPLOAD_BYTES || others.length >= MAX_LEASE_UPLOAD_FILES;
  const tooLarge = new HttpError(
    413,
    "payload_too_large",
    isQuota ? "lease_upload_quota_exceeded" : "upload_too_large",
  );
  const slot = { bytes: declaredBytes ?? Math.max(0, Math.min(MAX_UPLOAD_BYTES, room)) };
  if (others.length >= MAX_LEASE_UPLOAD_FILES || slot.bytes > Math.min(MAX_UPLOAD_BYTES, room))
    throw tooLarge;
  lease.uploading.add(slot);
  try {
    return await runtime.uploadFile(filename, body, slot.bytes);
  } catch (error) {
    throw error instanceof CatalogOpError && error.code === "payload_too_large" ? tooLarge : error;
  } finally {
    lease.uploading.delete(slot);
  }
}

/** Copies a workspace's files to where the session's uploads are. */
export async function mountWorkspace(
  store: ArtifactStore,
  principalId: string,
  workspaceId: string,
  runtime: RuntimeSession,
): Promise<void> {
  const prefix = artifactKeys.workspace(principalId, workspaceId);
  for (const { filename } of await listWorkspaceFiles(store, principalId, workspaceId)) {
    const found = await store.get(artifactKeys.in(prefix, filename));
    if (found) await runtime.uploadFile(filename, found.body);
  }
}

/** Stored extensions, checked again and unpacked. One request at a time: an archive unpacks in memory. */
export async function stageExtensions(
  store: ArtifactStore,
  principalId: string,
  extensionIds: readonly string[],
): Promise<StagedExtension[]> {
  if (!extensionIds.length) return [];
  return inTurn("stage extensions", async () => {
    const staged: StagedExtension[] = [];
    try {
      for (const id of extensionIds) {
        const found = await store.get(artifactKeys.in(artifactKeys.extensions(principalId), id));
        if (!found) throw new HttpError(404, "not_found", "extension_not_found");
        staged.push(stageExtension(found.body));
      }
      return staged;
    } catch (error) {
      for (const extension of staged) extension.cleanup();
      throw extensionRefusal(error);
    }
  });
}

export const traceSummary = (lease: Lease, { summary }: FinishedTrace): LeaseTraceSummary => ({
  ...summary,
  archived: lease.archivedTraces.has(summary.traceId),
});

export async function archiveTrace(store: ArtifactStore, lease: Lease, trace: FinishedTrace): Promise<void> {
  const { traceId } = trace.summary;
  if (lease.archivedTraces.has(traceId)) return;
  const key = artifactKeys.in(artifactKeys.archive(lease.principalId, lease.leaseId, "traces"), traceId);
  await store.put(key, trace.file, {
    contentType: TRACE_CONTENT_TYPE,
    about: { ...trace.summary, archived: true },
  });
  lease.archivedTraces.add(traceId);
}

/** Keeps a session's downloads and traces for its owner. One file that fails does not lose the others. */
export async function archiveLease(
  store: ArtifactStore,
  lease: Lease,
  runtime: RuntimeSession,
): Promise<void> {
  const attempt = (what: string, work: Promise<unknown>) =>
    work.catch((error: unknown) => log(`archive: ${lease.leaseId}: ${what} was not kept: ${error}`));
  if (runtime.tracer.active) await attempt("the running trace", runtime.stopTraceRecording());
  for (const trace of runtime.tracer.finished) await attempt("a trace", archiveTrace(store, lease, trace));
  const prefix = artifactKeys.archive(lease.principalId, lease.leaseId, "downloads");
  let room = MAX_LEASE_UPLOAD_TOTAL_BYTES;
  const downloads = (await runtime.finishedDownloads()).slice(0, MAX_LEASE_UPLOAD_FILES);
  for (const { id, path, entry } of downloads) {
    if (entry.bytes > Math.min(MAX_UPLOAD_BYTES, room)) continue;
    room -= entry.bytes;
    // Not under its name: two may be one to a disk that ignores case, and a long one is too long once it is encoded.
    const about = { ...entry, id, archivedAtMs: Date.now() };
    await attempt("a download", store.put(artifactKeys.in(prefix, id), readFileSync(path), { about }));
  }
}
