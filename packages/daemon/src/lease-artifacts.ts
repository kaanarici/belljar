// SPDX-License-Identifier: Apache-2.0
// Daemon-local lease download archival and workspace file hydration over the shared ArtifactStore.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import {
  type ArchivedDownloadsIndex,
  type ArchivedLeaseDownload,
  ArtifactHttp,
  type ArtifactStore,
  isSafeBasename,
  leaseDownloadFileKey,
  leaseDownloadIndexKey,
  WIRE_LIMITS,
  workspaceFileKey,
} from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import {
  type LeaseFilesHolder,
  leaseFilesDir,
  listLeaseDownloads,
  resolveLeaseDownload,
} from "./lease-files.ts";
import { DaemonHttpError } from "./ops.ts";

const log = debuglog("belljar");
const { MAX_UPLOAD_BYTES, MAX_LEASE_UPLOAD_FILES, MAX_LEASE_UPLOAD_TOTAL_BYTES } = WIRE_LIMITS;
const OCTET = "application/octet-stream";

export interface ArchivableLease extends LeaseFilesHolder {
  readonly leaseId: string;
  readonly principalId: string;
}

export const artifactStoreUnavailable = () =>
  new DaemonHttpError(400, "bad_request", "artifact_store_unavailable");
export const fileResponse = ArtifactHttp.fileResponse;
export const listWorkspaceFiles = ArtifactHttp.listWorkspaceFiles;
export const serveArchivedDownloads = ArtifactHttp.serveArchivedDownloads;
export const serveWorkspaceRoute = ArtifactHttp.serveWorkspaceRoute;

/**
 * Copies every completed download into the store before the lease files dir is wiped. Never throws: a
 * failed or skipped file is logged and teardown continues.
 */
export async function archiveLeaseDownloads(
  store: ArtifactStore | undefined,
  lease: ArchivableLease,
  runtime: RuntimeSession | undefined,
): Promise<number> {
  if (!store || !runtime) return 0;
  const archived: ArchivedLeaseDownload[] = [];
  try {
    let total = 0;
    for (const entry of await listLeaseDownloads(lease, runtime)) {
      if (archived.length >= MAX_LEASE_UPLOAD_FILES) {
        log(`lease-artifacts: archive file limit (${MAX_LEASE_UPLOAD_FILES}) reached for ${lease.leaseId}`);
        break;
      }
      if (entry.bytes > MAX_UPLOAD_BYTES || total + entry.bytes > MAX_LEASE_UPLOAD_TOTAL_BYTES) {
        log(`lease-artifacts: skipping ${entry.filename} (${entry.bytes} bytes) over the archive cap`);
        continue;
      }
      try {
        const { path } = resolveLeaseDownload(lease, runtime, entry.filename);
        const key = leaseDownloadFileKey(lease.principalId, lease.leaseId, entry.filename);
        await store.put(key, new Uint8Array(readFileSync(path)), { contentType: OCTET });
        total += entry.bytes;
        archived.push({ ...entry, archivedAtMs: Date.now() });
      } catch (error) {
        log(`lease-artifacts: archiving ${entry.filename} failed: ${String(error)}`);
      }
    }
    if (archived.length === 0) return 0;
    const index: ArchivedDownloadsIndex = { leaseId: lease.leaseId, downloads: archived };
    await store.put(
      leaseDownloadIndexKey(lease.principalId, lease.leaseId),
      new TextEncoder().encode(JSON.stringify(index)),
      { contentType: "application/json" },
    );
    return archived.length;
  } catch (error) {
    log(`lease-artifacts: archiving lease ${lease.leaseId} failed: ${String(error)}`);
    return 0;
  }
}

/**
 * Writes a workspace's files into the lease's `uploads/` dir (where `uploadFile` stages them), so `upload`
 * steps and CDP file inputs can use them. Throws when the store fails: the caller asked for these files.
 */
export async function hydrateWorkspace(
  store: ArtifactStore,
  lease: ArchivableLease,
  runtime: RuntimeSession,
  workspaceId: string,
): Promise<number> {
  const root = (await runtime.enableDownloads()) ?? leaseFilesDir(lease);
  const dir = join(root, "uploads");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let total = 0;
  let count = 0;
  for (const file of await ArtifactHttp.listWorkspaceFiles(store, lease.principalId, workspaceId)) {
    if (count >= MAX_LEASE_UPLOAD_FILES || total + file.bytes > MAX_LEASE_UPLOAD_TOTAL_BYTES) {
      log(`lease-artifacts: workspace ${workspaceId} over the lease upload quota at ${file.filename}`);
      break;
    }
    if (!isSafeBasename(file.filename)) continue;
    const object = await store.get(workspaceFileKey(lease.principalId, workspaceId, file.filename));
    if (!object) continue;
    if (
      object.body.byteLength > MAX_UPLOAD_BYTES ||
      total + object.body.byteLength > MAX_LEASE_UPLOAD_TOTAL_BYTES
    ) {
      log(`lease-artifacts: workspace ${workspaceId} actual bytes exceed quota at ${file.filename}`);
      break;
    }
    writeFileSync(join(dir, file.filename), object.body, { mode: 0o600 });
    total += object.body.byteLength;
    count += 1;
  }
  return count;
}

/** Files staged in the lease's `uploads/` dir (by `uploadFile` or a workspace mount), with their paths. */
export function listStagedUploads(lease: LeaseFilesHolder, runtime: RuntimeSession) {
  const root = runtime.downloadDirectory ?? lease.downloadDir;
  const dir = root === undefined ? undefined : join(root, "uploads");
  const names =
    dir === undefined || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? [] : readdirSync(dir);
  return names.flatMap((filename) => {
    const path = join(dir ?? "", filename);
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st?.isFile() ? [{ filename, path, bytes: st.size }] : [];
  });
}
