// SPDX-License-Identifier: Apache-2.0
// Copies a lease's finished `.belljartrace` files into the ArtifactStore (pure leaf shared by routes & reaper).
// The runtime session owns the recordings themselves and their limits.
import { debuglog } from "node:util";
import type { ArtifactStore } from "@belljar/contracts";
import {
  type ArchivedLeaseTrace,
  type ArchivedTracesIndex,
  type LeaseTraceSummary,
  leaseTraceFileKey,
  leaseTraceIndexKey,
  TRACE_CONTENT_TYPE,
} from "@belljar/contracts/traces";
import type { FinishedTrace, RuntimeSession } from "@belljar/runtime";
import type { ManagedLease } from "./lease-model.ts";

const log = debuglog("belljar");

/** Which recordings are safely stored, plus one write chain so index updates never race. */
interface TraceCustody {
  readonly archived: Set<string>;
  archiveTail: Promise<void>;
}

const custody = new WeakMap<ManagedLease, TraceCustody>();

function custodyOf(managed: ManagedLease): TraceCustody {
  let c = custody.get(managed);
  if (!c) {
    c = { archived: new Set(), archiveTail: Promise.resolve() };
    custody.set(managed, c);
  }
  return c;
}

/** The recording's summary with this lease's archive state. */
export function leaseTraceSummary(managed: ManagedLease, trace: FinishedTrace): LeaseTraceSummary {
  return { ...trace.summary, archived: custodyOf(managed).archived.has(trace.summary.traceId) };
}

/** Writes each unarchived trace, then merges them into the lease's `traces-index.json`. Never throws. */
export function archiveLeaseTraces(
  store: ArtifactStore,
  managed: ManagedLease,
  entries: readonly FinishedTrace[],
): Promise<void> {
  const c = custodyOf(managed);
  const { principalId, leaseId } = managed;
  const run = async () => {
    const fresh: FinishedTrace[] = [];
    for (const entry of entries) {
      if (c.archived.has(entry.summary.traceId)) continue;
      try {
        const key = leaseTraceFileKey(principalId, leaseId, entry.summary.traceId);
        await store.put(key, entry.file, { contentType: TRACE_CONTENT_TYPE });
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
      for (const entry of fresh) c.archived.add(entry.summary.traceId);
    } catch (error) {
      log(`lease-traces: writing the trace index for ${leaseId} failed: ${String(error)}`);
    }
  };
  const next = c.archiveTail.then(run, run);
  c.archiveTail = next;
  return next;
}

/** Stops the active recording; `undefined` when none was active or a concurrent stop won the race. */
export async function stopActiveLeaseTrace(runtime: RuntimeSession): Promise<FinishedTrace | undefined> {
  try {
    const signed = await runtime.stopActiveTraceRecording();
    return signed ? runtime.tracer.find(signed.traceId) : undefined;
  } catch (error) {
    log(`lease-traces: stop failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Teardown: stops a still-active recording and archives every unarchived one. Never throws. */
export async function finalizeAndArchiveLeaseTraces(
  store: ArtifactStore | undefined,
  managed: ManagedLease,
  runtime: RuntimeSession | undefined,
): Promise<void> {
  if (!runtime) return;
  await stopActiveLeaseTrace(runtime);
  if (store) await archiveLeaseTraces(store, managed, runtime.tracer.finished);
}
