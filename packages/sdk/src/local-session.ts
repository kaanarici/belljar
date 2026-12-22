// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import {
  attachSnapshotHelpers,
  CATALOG_VERSION,
  CatalogDispatcher,
  type CatalogInputMap,
  CatalogOpError,
  type CatalogOpName,
  type CatalogOutputMap,
  type CatalogTransport,
  catalogRightsForControl,
  saveAtomically,
  sha256Hex,
  streamWatchCatalog,
  toWireSnapshotOptions,
} from "@belljar/contracts";
import {
  isValidTraceId,
  type LeaseTraceSummary,
  type ListLeaseTracesReply,
  MAX_TRACE_BYTES,
  MAX_TRACES_PER_LEASE,
} from "@belljar/contracts/traces";
import {
  parseAndVerifyTrace,
  RuntimeSession,
  type RuntimeSessionOptions,
  runtimeCatalogHandlers,
  type SessionTraceHandle,
  type SessionTraceOptions,
  type WatchEvent,
  type WatchOptions,
} from "@belljar/runtime";
import { CatalogClient } from "./generated/catalog-client.ts";
import type { DownloadedLeaseTrace, DownloadTraceOptions } from "./remote-trace.ts";
import type { SessionOpsFacade } from "./session-ops.ts";

const localCatalogDispatcher = new CatalogDispatcher(runtimeCatalogHandlers);

/**
 * Local session adapter routing catalog operations (`snapshot`, `watch`) through the generated
 * `CatalogClient` and authenticated `CatalogDispatcher` (same contract as daemon and routed sessions).
 */
export class LocalSession extends RuntimeSession implements SessionOpsFacade {
  readonly isRemote = false;
  readonly #catalog: CatalogClient;
  readonly #catalogTransport: CatalogTransport;
  readonly #traces: Array<{ summary: LeaseTraceSummary; ndjson: string; bodySha256: string }> = [];
  #pendingSignal: AbortSignal | undefined;

  constructor(
    control: Contracts.BrowserControl,
    options: RuntimeSessionOptions & { readonly credentialId?: string } = {},
  ) {
    super(control, options);
    const principalId = options.principalId ?? "local";
    const credentialId = options.credentialId ?? control.leaseId;
    const baseSnapshot = super.snapshot.bind(this);
    const baseWatchPoll = super.watchPoll.bind(this);
    const baseWatchCursor = super.watchCursor.bind(this);
    const runtimeView = Object.assign(Object.create(this), {
      snapshot: baseSnapshot,
      watchPoll: baseWatchPoll,
      watchCursor: baseWatchCursor,
    }) as RuntimeSession;
    this.#catalogTransport = {
      transportKind: "local",
      invoke: async <K extends CatalogOpName>(
        op: K,
        args: CatalogInputMap[K],
        callOpts?: { clientVersion?: string },
      ): Promise<CatalogOutputMap[K]> => {
        const signal = this.#pendingSignal;
        this.#pendingSignal = undefined;
        const dispatched = await localCatalogDispatcher.invoke(
          { runtime: runtimeView, ...(signal ? { signal } : {}) },
          {
            op,
            args,
            clientVersion: callOpts?.clientVersion ?? CATALOG_VERSION,
            auth: {
              authenticated: !this.closed,
              principalId,
              credentialId,
              rights: catalogRightsForControl(control.role, control.capability),
              ...(this.closed ? { denyCode: "lease_expired" as const, denyReason: "lease_ended" } : {}),
            },
          },
        );
        return dispatched.value;
      },
    };
    this.#catalog = new CatalogClient(this.#catalogTransport);
  }

  get catalogTransport(): CatalogTransport {
    return this.#catalogTransport;
  }

  override async snapshot(
    options: Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput = {},
  ): Promise<Contracts.PageSnapshot> {
    this.#pendingSignal = options.signal;
    const result = await this.#catalog.snapshot(toWireSnapshotOptions(options));
    return attachSnapshotHelpers(result);
  }

  override watchPoll(options: Contracts.WatchCatalogInput = {}): Promise<Contracts.WatchCatalogResult> {
    return this.#catalog.watch(options);
  }

  override watch(options?: WatchOptions): AsyncGenerator<WatchEvent, void, void> {
    return streamWatchCatalog((args) => this.#catalog.watch(args), options);
  }

  override startTraceRecording(options?: SessionTraceOptions): SessionTraceHandle {
    const handle = super.startTraceRecording(options);
    return {
      get traceId() {
        return handle.traceId;
      },
      get startedAtMs() {
        return handle.startedAtMs;
      },
      get recorder() {
        return handle.recorder;
      },
      get droppedExchanges() {
        return handle.droppedExchanges;
      },
      stop: async (privateKeyPem?: string) => {
        const signed = await handle.stop(privateKeyPem);
        const bytes = new TextEncoder().encode(signed.ndjson);
        if (bytes.byteLength <= MAX_TRACE_BYTES) {
          const entry = {
            ndjson: signed.ndjson,
            bodySha256: signed.sha256,
            summary: {
              traceId: signed.traceId,
              sha256: sha256Hex(bytes),
              bytes: bytes.byteLength,
              entryCount: signed.entryCount,
              publicKeyPem: signed.publicKeyPem,
              droppedExchanges: signed.droppedExchanges ?? 0,
              startedAtMs: handle.startedAtMs,
              stoppedAtMs: Date.now(),
              archived: false,
            },
          };
          const idx = this.#traces.findIndex((t) => t.summary.traceId === signed.traceId);
          if (idx >= 0) this.#traces.splice(idx, 1);
          this.#traces.push(entry);
          while (this.#traces.length > MAX_TRACES_PER_LEASE) this.#traces.shift();
        }
        return signed;
      },
    };
  }

  async listTraces(): Promise<ListLeaseTracesReply> {
    const active = this.activeTraceRecording();
    return { ...(active ? { active } : {}), traces: this.#traces.map((t) => t.summary) };
  }

  async downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    if (!isValidTraceId(traceId)) throw new CatalogOpError("invalid_argument", "invalid_trace_id");
    const found = this.#traces.find((t) => t.summary.traceId === traceId);
    if (!found) throw new CatalogOpError("not_found", "trace_not_found");
    const verified = parseAndVerifyTrace(found.ndjson, options?.publicKeyPem);
    const bytes = new TextEncoder().encode(found.ndjson);
    if (destPath !== undefined) await saveAtomically(destPath, bytes, MAX_TRACE_BYTES);
    return {
      traceId: verified.header.traceId,
      ndjson: found.ndjson,
      sha256: found.summary.sha256,
      bodySha256: found.bodySha256,
      publicKeyPem: verified.publicKeyPem,
      keyPinned: verified.keyPinned,
      bytes: bytes.byteLength,
      ...(destPath !== undefined ? { path: destPath } : {}),
    };
  }

  override async close(): Promise<void> {
    this.#traces.length = 0;
    await super.close();
  }
}
