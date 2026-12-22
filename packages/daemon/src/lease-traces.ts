// SPDX-License-Identifier: Apache-2.0
// `/v1/leases/:id/traces*`: start, stop, list, and download signed `.belljartrace` recordings. The daemon
// signs with an ephemeral key it generates; clients never send key material. Finalized traces are archived
// into the ArtifactStore (scoped to the lease's principal) so the owner's API key can read them after close.
import { WIRE_LIMITS } from "@belljar/contracts";
import {
  decodeStartLeaseTraceRequest,
  isValidTraceId,
  type ListLeaseTracesReply,
  MAX_TRACES_PER_LEASE,
  type StartLeaseTraceReply,
  serveArchivedTraces,
  traceFileResponse,
} from "@belljar/contracts/traces";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";
import { badRequest, makeJsonResponse, readBoundedJson, requireIfMatchGeneration } from "./http-request.ts";
import type { ManagedLease } from "./lease-model.ts";
import {
  archiveLeaseTraces,
  existingTraceCustody,
  stopActiveLeaseTrace,
  toStoredLeaseTrace,
  traceCustodyOf,
} from "./lease-trace-store.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const TRACES_PATH = "/traces";
const stale = () => new DaemonHttpError(409, "stale_generation", "generation_mismatch");
const notActive = () => new DaemonHttpError(404, "not_found", "trace_not_active");

/** Full grant and If-Match on the live generation; returns what the caller must re-verify after awaits. */
function authorizeWrite(req: Request, leaseId: string, manager: DaemonLeaseManager) {
  const bearer = extractBearerToken(req);
  const { managed, runtime } = manager.access.authorizeLeaseFiles(leaseId, bearer, "full");
  const generation = requireIfMatchGeneration(req);
  if (generation !== manager.generationOf(managed)) throw stale();
  return { bearer, managed, runtime, generation };
}

/** Audits a trace event on a live lease; `resourceId` is the trace id, never trace content. */
function recordTrace(
  manager: DaemonLeaseManager,
  managed: ManagedLease,
  event: "trace.started" | "trace.stopped",
  traceId: string,
  extra: { outcome?: "error"; reason?: string; meta?: Record<string, string | number | boolean> },
) {
  const { principalId, credentialId, leaseId } = managed;
  const base = { event, principalId, credentialId, leaseId, resourceId: traceId, outcome: "ok" as const };
  manager.audit?.record({ ...base, ...extra });
}

async function readStartBody(req: Request): Promise<unknown> {
  if (req.body === null || req.headers.get("content-length") === "0") return undefined;
  return await readBoundedJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
}

async function startTrace(req: Request, leaseId: string, manager: DaemonLeaseManager, requestId: string) {
  const { bearer, generation } = authorizeWrite(req, leaseId, manager);
  const decoded = decodeStartLeaseTraceRequest(await readStartBody(req));
  if (!decoded.ok) throw badRequest(decoded.reason);
  // Re-verify after the async body read so a revoked grant or a rebound lease cannot start recording.
  const { managed, runtime } = manager.access.authorizeLeaseFiles(leaseId, bearer, "full");
  if (generation !== manager.generationOf(managed)) throw stale();
  if (!managed.runtime) throw new DaemonHttpError(409, "lease_not_ready", "lease_not_ready");
  const c = traceCustodyOf(managed);
  if (c.closed) throw new DaemonHttpError(410, "lease_expired", "lease_ended");
  if (c.inFlightStop !== null || runtime.activeTraceRecording()) {
    throw new DaemonHttpError(409, "operation_busy", "trace_already_active", undefined, { retryable: false });
  }
  if (c.traces.length >= MAX_TRACES_PER_LEASE) {
    throw new DaemonHttpError(429, "operation_busy", "trace_limit_exceeded", undefined, { retryable: false });
  }
  const wanted = decoded.value.traceId;
  if (
    wanted !== undefined &&
    (c.pendingTraceId === wanted || c.traces.some((t) => t.summary.traceId === wanted))
  ) {
    throw new DaemonHttpError(409, "bad_request", "trace_already_exists");
  }
  const handle = runtime.startTraceRecording(decoded.value);
  const recordCredentialedGets = decoded.value.recordCredentialedGets === true;
  recordTrace(manager, managed, "trace.started", handle.traceId, { meta: { recordCredentialedGets } });
  const reply: StartLeaseTraceReply = {
    traceId: handle.traceId,
    active: true,
    startedAtMs: handle.startedAtMs,
    recordCredentialedGets,
  };
  return makeJsonResponse(201, reply, requestId);
}

async function stopTrace(req: Request, leaseId: string, manager: DaemonLeaseManager, requestId: string) {
  const { managed, runtime } = authorizeWrite(req, leaseId, manager);
  const c = traceCustodyOf(managed);
  const active = runtime.activeTraceRecording();
  if (c.inFlightStop !== null || !active) throw notActive();
  const gate = Promise.withResolvers<void>();
  c.inFlightStop = gate.promise;
  c.pendingTraceId = active.traceId;
  try {
    const stopped = await stopActiveLeaseTrace(runtime);
    if (!stopped) throw notActive();
    const entry = toStoredLeaseTrace(stopped.signed, stopped.startedAtMs);
    const traceId = stopped.signed.traceId;
    if (!entry) {
      recordTrace(manager, managed, "trace.stopped", traceId, {
        outcome: "error",
        reason: "trace_too_large",
      });
      throw new DaemonHttpError(413, "payload_too_large", "trace_too_large");
    }
    c.traces.push(entry);
    const store = manager.artifactStore;
    if (store) await archiveLeaseTraces(store, managed, c, [entry]);
    const { summary } = entry;
    recordTrace(manager, managed, "trace.stopped", traceId, {
      meta: {
        bytes: summary.bytes,
        entryCount: summary.entryCount,
        droppedExchanges: summary.droppedExchanges,
        archived: summary.archived,
      },
    });
    return makeJsonResponse(200, summary, requestId);
  } finally {
    c.pendingTraceId = null;
    if (c.inFlightStop === gate.promise) c.inFlightStop = null;
    gate.resolve();
  }
}

function decodeTraceId(subPath: string): string | undefined {
  if (subPath === TRACES_PATH) return undefined;
  let traceId: string;
  try {
    traceId = decodeURIComponent(subPath.slice(TRACES_PATH.length + 1));
  } catch {
    throw badRequest("invalid_trace_id");
  }
  if (!isValidTraceId(traceId)) throw badRequest("invalid_trace_id");
  return traceId;
}

/**
 * Reads: a session grant (any capability) reads the live lease; an API key reads its principal's live
 * lease, then the traces archived when the lease closed.
 */
async function readTraces(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
  auth: DaemonAuthStore,
): Promise<Response> {
  const traceId = decodeTraceId(subPath);
  const token = extractBearerToken(req);
  const isGrant = token?.startsWith("belljar_g1_") === true;
  const actor = isGrant ? undefined : auth.authenticateRequestActor(req);
  if (!isGrant && !actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
  const live = actor
    ? manager.access.ownedLeaseFiles(leaseId, actor.principalId)
    : manager.access.authorizeLeaseFiles(leaseId, token, "read");
  const downloaded = (principalId: string, credentialId: string | undefined, bytes: number) =>
    manager.audit?.record({
      event: "trace.downloaded",
      principalId,
      ...(credentialId ? { credentialId } : {}),
      leaseId,
      resourceId: traceId,
      outcome: "ok",
      meta: { bytes },
    });
  if (live) {
    const traces = existingTraceCustody(live.managed)?.traces ?? [];
    if (traceId === undefined) {
      const active = live.runtime.activeTraceRecording();
      const reply: ListLeaseTracesReply = {
        ...(active ? { active } : {}),
        traces: traces.map((t) => t.summary),
      };
      return makeJsonResponse(200, reply, requestId);
    }
    const entry = traces.find((t) => t.summary.traceId === traceId);
    if (!entry) throw new DaemonHttpError(404, "not_found", "trace_not_found");
    downloaded(live.managed.principalId, actor?.keyId ?? live.managed.credentialId, entry.summary.bytes);
    return traceFileResponse(entry.ndjson as Uint8Array<ArrayBuffer>, entry.summary, requestId);
  }
  const store = manager.artifactStore;
  if (!actor || !store) throw new DaemonHttpError(404, "not_found", "lease_not_found");
  const archived = await serveArchivedTraces(store, actor.principalId, leaseId, traceId, requestId);
  if (traceId !== undefined && archived.ok) {
    downloaded(actor.principalId, actor.keyId, Number(archived.headers.get("content-length") ?? 0));
  }
  return archived;
}

/** Serves `/traces`, `/traces/start`, `/traces/stop`, and `/traces/:traceId`; `null` for any other path. */
export async function handleLeaseTracesRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
  auth: DaemonAuthStore,
): Promise<Response | null> {
  if (subPath !== TRACES_PATH && !subPath.startsWith(`${TRACES_PATH}/`)) return null;
  if (req.method === "POST" && subPath === `${TRACES_PATH}/start`) {
    return await startTrace(req, leaseId, manager, requestId);
  }
  if (req.method === "POST" && subPath === `${TRACES_PATH}/stop`) {
    return await stopTrace(req, leaseId, manager, requestId);
  }
  if (req.method === "GET") return await readTraces(req, subPath, leaseId, manager, requestId, auth);
  throw new DaemonHttpError(404, "not_found", "route_not_found");
}
