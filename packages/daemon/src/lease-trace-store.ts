// SPDX-License-Identifier: Apache-2.0
// Per-lease finalized `.belljartrace` custody and ArtifactStore archival (pure leaf shared by routes & reaper).
import { createHash } from "node:crypto";
import { debuglog } from "node:util";
import type { ArtifactStore } from "@belljar/contracts";
import {
  type ArchivedLeaseTrace,
  type ArchivedTracesIndex,
  type LeaseTraceSummary,
  leaseTraceFileKey,
  leaseTraceIndexKey,
  MAX_TRACE_BYTES,
  TRACE_CONTENT_TYPE,
} from "@belljar/contracts/traces";
import type { RuntimeSession } from "@belljar/runtime";
import type { ManagedLease } from "./lease-model.ts";

const log = debuglog("belljar");

export interface StoredLeaseTrace {
  summary: LeaseTraceSummary;
  ndjson: Uint8Array;
  startedAtMs: number;
  stoppedAtMs: number;
  archivedAtMs?: number;
}

/** Finalized traces plus a per-lease archive chain and stop serialization so transitions never race. */
export interface TraceCustody {
  traces: StoredLeaseTrace[];
  archiveTail: Promise<void>;
  inFlightStop: Promise<void> | null;
  pendingTraceId: string | null;
  closed: boolean;
}

export type SignedTraceResult = NonNullable<Awaited<ReturnType<RuntimeSession["stopActiveTraceRecording"]>>>;

const custody = new WeakMap<ManagedLease, TraceCustody>();

export function traceCustodyOf(managed: ManagedLease): TraceCustody {
  let c = custody.get(managed);
  if (!c) {
    c = {
      traces: [],
      archiveTail: Promise.resolve(),
      inFlightStop: null,
      pendingTraceId: null,
      closed: false,
    };
    custody.set(managed, c);
  }
  return c;
}

export function existingTraceCustody(managed: ManagedLease): TraceCustody | undefined {
  return custody.get(managed);
}

/** Turns a signed trace into a stored entry, or `undefined` when it exceeds `MAX_TRACE_BYTES`. */
export function toStoredLeaseTrace(
  signed: SignedTraceResult,
  startedAtMs: number,
): StoredLeaseTrace | undefined {
  const ndjson = new TextEncoder().encode(signed.ndjson);
  if (ndjson.byteLength > MAX_TRACE_BYTES) return undefined;
  const stoppedAtMs = Date.now();
  const summary: LeaseTraceSummary = {
    traceId: signed.traceId,
    sha256: createHash("sha256").update(ndjson).digest("hex"),
    bytes: ndjson.byteLength,
    entryCount: signed.entryCount,
    publicKeyPem: signed.publicKeyPem,
    droppedExchanges: signed.droppedExchanges ?? 0,
    startedAtMs,
    stoppedAtMs,
    archived: false,
  };
  return { summary, ndjson, startedAtMs, stoppedAtMs };
}

/** Writes each unarchived trace, then merges them into the lease's `traces-index.json`. Never throws. */
export function archiveLeaseTraces(
  store: ArtifactStore,
  managed: ManagedLease,
  c: TraceCustody,
  entries: readonly StoredLeaseTrace[],
): Promise<void> {
  const { principalId, leaseId } = managed;
  const run = async () => {
    const fresh: StoredLeaseTrace[] = [];
    for (const entry of entries) {
      if (entry.archivedAtMs !== undefined) continue;
      try {
        const key = leaseTraceFileKey(principalId, leaseId, entry.summary.traceId);
        await store.put(key, entry.ndjson, { contentType: TRACE_CONTENT_TYPE });
        fresh.push(entry);
      } catch (error) {
        log(`lease-traces: archiving ${entry.summary.traceId} failed: ${String(error)}`);
      }
    }
    if (fresh.length === 0) return;
    try {
      const indexKey = leaseTraceIndexKey(principalId, leaseId);
      const prior = await store.get(indexKey);
      let traces: ArchivedLeaseTrace[] = [];
      if (prior) {
        const parsed = JSON.parse(new TextDecoder().decode(prior.body)) as Partial<ArchivedTracesIndex>;
        if (parsed.leaseId === leaseId && Array.isArray(parsed.traces)) traces = [...parsed.traces];
      }
      const archivedAtMs = Date.now();
      for (const entry of fresh) {
        const { archived: _archived, ...summary } = entry.summary;
        traces = traces.filter((t) => t.traceId !== summary.traceId);
        traces.push({ ...summary, archivedAtMs });
      }
      const index: ArchivedTracesIndex = { leaseId, traces };
      await store.put(indexKey, new TextEncoder().encode(JSON.stringify(index)), {
        contentType: "application/json",
      });
      for (const entry of fresh) {
        entry.archivedAtMs = archivedAtMs;
        entry.summary = { ...entry.summary, archived: true };
      }
    } catch (error) {
      log(`lease-traces: writing the trace index for ${leaseId} failed: ${String(error)}`);
    }
  };
  const next = c.archiveTail.then(run, run);
  c.archiveTail = next;
  return next;
}

/** Stops the active recording; `null` when none was active or a concurrent stop won the race. */
export async function stopActiveLeaseTrace(
  runtime: RuntimeSession,
): Promise<{ signed: SignedTraceResult; startedAtMs: number } | null> {
  const active = runtime.activeTraceRecording();
  if (!active) return null;
  try {
    const signed = await runtime.stopActiveTraceRecording();
    return signed ? { signed, startedAtMs: active.startedAtMs } : null;
  } catch (error) {
    log(`lease-traces: stop failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Teardown: stops a still-active recording, archives every unarchived trace under the lease's principal,
 * and releases the in-memory buffers. Never throws; returns how many traces are archived for the lease.
 */
export async function finalizeAndArchiveLeaseTraces(
  store: ArtifactStore | undefined,
  managed: ManagedLease,
  runtime: RuntimeSession | undefined,
): Promise<number> {
  const c = traceCustodyOf(managed);
  c.closed = true;
  try {
    if (c.inFlightStop) await c.inFlightStop;
    const stopped = runtime ? await stopActiveLeaseTrace(runtime) : null;
    if (stopped) {
      const entry = toStoredLeaseTrace(stopped.signed, stopped.startedAtMs);
      if (entry) c.traces.push(entry);
      else log(`lease-traces: dropping ${stopped.signed.traceId} over ${MAX_TRACE_BYTES} bytes`);
    }
    const snapshot = [...c.traces];
    if (store) {
      await archiveLeaseTraces(store, managed, c, snapshot);
      await c.archiveTail;
    }
    return snapshot.filter((t) => t.archivedAtMs !== undefined).length;
  } catch (error) {
    log(`lease-traces: finalizing traces for ${managed.leaseId} failed: ${String(error)}`);
    return 0;
  } finally {
    c.traces = [];
  }
}
