// SPDX-License-Identifier: Apache-2.0
// Daemon `/v1/extensions` routes and defense-in-depth MV3 archive hydration for leases.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { debuglog } from "node:util";
import type { ArtifactStore } from "@belljar/contracts";
import {
  type ExtensionAuditHook,
  ExtensionValidationError,
  extensionZipKey,
  isValidExtensionId,
  MAX_EXTENSIONS_PER_LEASE,
  serveExtensionRoute,
  validateExtensionZip,
  ZipError,
} from "@belljar/contracts/extensions";
import type { AuthenticatedApiKey } from "./actor-policy.ts";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { DaemonHttpError } from "./ops.ts";

const log = debuglog("belljar");
export interface HydratedExtensions {
  readonly dirs: string[];
  cleanup(): void;
}

const isForbidden = (r: string) =>
  r.startsWith("blocked_permission:") ||
  r.startsWith("forbidden_manifest_field:") ||
  r === "unsafe_content_security_policy";

function mapLoadError(error: unknown): DaemonHttpError {
  if (error instanceof ExtensionValidationError) {
    return new DaemonHttpError(
      isForbidden(error.reason) ? 403 : 400,
      isForbidden(error.reason) ? "forbidden" : "bad_request",
      error.reason,
    );
  }
  if (error instanceof ZipError)
    return new DaemonHttpError(400, "bad_request", `invalid_zip:${error.reason}`);
  throw error;
}

function writePrivateEntries(root: string, files: ReturnType<typeof validateExtensionZip>["files"]): void {
  for (const file of files) {
    const target = resolve(root, file.path);
    if (!target.startsWith(`${root}${sep}`))
      throw new DaemonHttpError(400, "bad_request", "invalid_extension_path");
    const targetDir = dirname(target);
    for (
      let cursor = root, i = 0, segs = targetDir === root ? [] : targetDir.slice(root.length + 1).split(sep);
      i < segs.length;
      i++
    ) {
      cursor = join(cursor, segs[i] as string);
      mkdirSync(cursor, { recursive: true, mode: 0o700 });
      chmodSync(cursor, 0o700);
    }
    writeFileSync(target, file.data, { mode: 0o600 });
    chmodSync(target, 0o600);
  }
}

/** Handles daemon `/v1/extensions` HTTP routes with API key / router-assertion auth and audit bridging. */
export function serveDaemonExtensionRoute(
  req: Request,
  path: string,
  store: ArtifactStore | undefined,
  auth: DaemonAuthStore,
  requestId: string,
  audit?: DaemonAudit,
): Promise<Response> {
  const actor = auth.authenticateRequestActor(req);
  const onAudit: ExtensionAuditHook | undefined =
    audit && actor
      ? (event, { principalId, extensionId, bytes, sha256 }) =>
          audit.record({
            event,
            principalId,
            credentialId: actor.keyId,
            resourceId: extensionId,
            outcome: "ok",
            meta: {
              extensionId,
              ...(bytes !== undefined ? { bytes } : {}),
              ...(sha256 !== undefined ? { sha256 } : {}),
            },
          })
      : undefined;
  return serveExtensionRoute(req, path, store, actor?.principalId, requestId, onAudit);
}

/** Fetches, re-validates (defense-in-depth), and unpacks MV3 extensions into `0700` temp dirs. */
export async function hydrateLeaseExtensions(
  store: ArtifactStore | undefined,
  principalId: string,
  extensionIds: readonly string[],
): Promise<HydratedExtensions> {
  if (!store) throw new DaemonHttpError(400, "bad_request", "artifact_store_unavailable");
  if (extensionIds.length > MAX_EXTENSIONS_PER_LEASE)
    throw new DaemonHttpError(400, "bad_request", "invalid_extensionIds");
  const dirs: string[] = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        log(`extensions: cleanup failed for ${dir}: ${String(error)}`);
      }
    }
  };
  try {
    for (const extId of [...new Set(extensionIds)]) {
      if (!isValidExtensionId(extId)) throw new DaemonHttpError(400, "bad_request", "invalid_extensionIds");
      const obj = await store.get(extensionZipKey(principalId, extId));
      if (!obj) throw new DaemonHttpError(404, "not_found", "extension_not_found");
      let validated: ReturnType<typeof validateExtensionZip>;
      try {
        validated = validateExtensionZip(obj.body);
      } catch (error) {
        throw mapLoadError(error);
      }
      const root = resolve(mkdtempSync(join(tmpdir(), "belljar-lease-ext-")));
      dirs.push(root);
      chmodSync(root, 0o700);
      writePrivateEntries(root, validated.files);
    }
    return { dirs, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function cleanupStagedExtensions(managed: { stagedExtensionCleanup?: () => void }): void {
  managed.stagedExtensionCleanup?.();
  managed.stagedExtensionCleanup = undefined;
}

export function recordExtensionsLoaded(
  audit: DaemonAudit | undefined,
  actor: AuthenticatedApiKey,
  leaseId: string,
  ids: readonly string[],
): void {
  if (!audit || ids.length === 0) return;
  audit.record({
    event: "extension.loaded",
    principalId: actor.principalId,
    credentialId: actor.keyId,
    leaseId,
    outcome: "ok",
    meta: { count: ids.length, extensionIds: ids.join(",") },
  });
}
