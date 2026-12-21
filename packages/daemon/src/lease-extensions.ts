// SPDX-License-Identifier: Apache-2.0
// Daemon `/v1/extensions` routes and defense-in-depth MV3 archive hydration for leases.
import { debuglog } from "node:util";
import type { ArtifactStore } from "@belljar/contracts";
import {
  type ExtensionAuditHook,
  type ExtensionDeniedHook,
  ExtensionValidationError,
  extensionZipKey,
  getExtensionRecord,
  isForbiddenExtensionReason,
  isValidExtensionId,
  MAX_EXTENSIONS_PER_LEASE,
  serveExtensionRoute,
  validateExtensionZip,
  ZipError,
} from "@belljar/contracts/extensions";
import { writeStampedExtensionTree } from "@belljar/engine";
import type { DaemonAudit } from "./audit-wiring.ts";
import type { DaemonAuthStore } from "./auth.ts";
import { DaemonHttpError } from "./ops.ts";

const log = debuglog("belljar");
const MAX_CONCURRENT_EXTENSION_HYDRATIONS = 2;
const MAX_QUEUED_EXTENSION_HYDRATIONS = 8;

let activeHydrations = 0;
const hydrationQueue: Array<() => void> = [];

async function withHydrationSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeHydrations >= MAX_CONCURRENT_EXTENSION_HYDRATIONS) {
    if (hydrationQueue.length >= MAX_QUEUED_EXTENSION_HYDRATIONS) {
      throw new DaemonHttpError(429, "operation_busy", "extension_hydration_busy", 1_000);
    }
    await new Promise<void>((resolve) => {
      hydrationQueue.push(resolve);
    });
  }
  activeHydrations += 1;
  try {
    return await run();
  } finally {
    activeHydrations -= 1;
    const next = hydrationQueue.shift();
    if (next) next();
  }
}

export interface HydratedExtensions {
  readonly dirs: string[];
  cleanup(): void;
}

function mapLoadError(error: unknown): DaemonHttpError {
  if (error instanceof ExtensionValidationError) {
    const forbidden = isForbiddenExtensionReason(error.reason);
    return new DaemonHttpError(forbidden ? 403 : 400, forbidden ? "forbidden" : "bad_request", error.reason);
  }
  if (error instanceof ZipError) {
    return new DaemonHttpError(400, "bad_request", `invalid_zip:${error.reason}`);
  }
  throw error;
}

/** Handles daemon `/v1/extensions` HTTP routes with API key / router-assertion auth and audit bridging. */
export function serveDaemonExtensionRoute(
  req: Request,
  path: string,
  store: ArtifactStore | undefined,
  auth: DaemonAuthStore,
  requestId: string,
  audit?: DaemonAudit,
  onHttpDenial?: (err: DaemonHttpError) => void,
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
  const onDenied: ExtensionDeniedHook = (info) => {
    const err = new DaemonHttpError(info.status, info.code, info.reason, undefined, {
      ...(actor ? { principalId: actor.principalId, credentialId: actor.keyId } : {}),
    });
    onHttpDenial?.(err);
    if (audit && actor && info.status === 403) {
      audit.record({
        event: "extension.uploaded",
        principalId: actor.principalId,
        credentialId: actor.keyId,
        ...(info.extensionId ? { resourceId: info.extensionId } : {}),
        outcome: "denied",
        reason: info.reason,
      });
    }
  };
  return serveExtensionRoute(req, path, store, actor?.principalId, requestId, onAudit, onDenied);
}

/** Fetches, re-validates (defense-in-depth + metadata sha256 check), and unpacks MV3 extensions into stamped `0700` dirs. */
export async function hydrateLeaseExtensions(
  store: ArtifactStore | undefined,
  principalId: string,
  extensionIds: readonly string[],
): Promise<HydratedExtensions> {
  if (!store) throw new DaemonHttpError(400, "bad_request", "artifact_store_unavailable");
  if (extensionIds.length > MAX_EXTENSIONS_PER_LEASE) {
    throw new DaemonHttpError(400, "bad_request", "invalid_extensionIds");
  }
  const uniqueIds = [...new Set(extensionIds)];
  for (const extId of uniqueIds) {
    if (!isValidExtensionId(extId)) throw new DaemonHttpError(400, "bad_request", "invalid_extensionIds");
  }
  return withHydrationSlot(async () => {
    const dirs: string[] = [];
    const cleanups: Array<() => void> = [];
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch (error) {
          log("extensions: cleanup failed: %s", String(error));
        }
      }
    };
    try {
      for (let i = 0; i < uniqueIds.length; i++) {
        if (i > 0) await new Promise<void>((r) => setImmediate(r));
        const extId = uniqueIds[i] as string;
        const [obj, meta] = await Promise.all([
          store.get(extensionZipKey(principalId, extId)),
          getExtensionRecord(store, principalId, extId),
        ]);
        if (!obj) throw new DaemonHttpError(404, "not_found", "extension_not_found");
        let validated: ReturnType<typeof validateExtensionZip>;
        try {
          validated = validateExtensionZip(obj.body);
        } catch (error) {
          throw mapLoadError(error);
        }
        if (meta && meta.sha256 !== validated.sha256) {
          throw new DaemonHttpError(409, "stale_generation", "extension_metadata_mismatch");
        }
        const staged = writeStampedExtensionTree(validated.files, "belljar-lease-ext-");
        dirs.push(staged.extDir);
        cleanups.push(staged.cleanup);
      }
      return { dirs, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  });
}

/** Checks capacity before hydrating, maps hydration busy/validation errors, and releases pending journal rows on client error. */
export async function hydrateForNewLease(params: {
  store: ArtifactStore | undefined;
  principalId: string;
  extensionIds: readonly string[];
  capacity: () => { state: string; activeSlots: number; maxActiveSlots: number };
  refuse: (reason: string, retryAfterMs: number) => DaemonHttpError;
  releasePending: () => void;
}): Promise<HydratedExtensions> {
  const cap = params.capacity();
  if (cap.state !== "accepting" || (cap.maxActiveSlots > 0 && cap.activeSlots >= cap.maxActiveSlots)) {
    throw params.refuse("max_active_slots_reached", 1_000);
  }
  try {
    return await hydrateLeaseExtensions(params.store, params.principalId, params.extensionIds);
  } catch (error) {
    if (error instanceof DaemonHttpError && error.status === 429) {
      throw params.refuse(error.reason ?? "extension_hydration_busy", error.retryAfterMs ?? 1_000);
    }
    params.releasePending();
    throw error;
  }
}

export function cleanupStagedExtensions(managed: { stagedExtensionCleanup?: () => void }): void {
  managed.stagedExtensionCleanup?.();
  managed.stagedExtensionCleanup = undefined;
}

export function recordExtensionsLoaded(
  audit: DaemonAudit | undefined,
  actor: { readonly principalId: string; readonly credentialId: string },
  leaseId: string,
  ids: readonly string[],
): void {
  if (!audit || ids.length === 0) return;
  audit.record({
    event: "extension.loaded",
    principalId: actor.principalId,
    credentialId: actor.credentialId,
    leaseId,
    outcome: "ok",
    meta: { count: ids.length, extensionIds: ids.join(",") },
  });
}
