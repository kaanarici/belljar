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
  streamWatchCatalog,
  toWireSnapshotOptions,
} from "@belljar/contracts";
import { isValidTraceId, type ListLeaseTracesReply, MAX_TRACE_BYTES } from "@belljar/contracts/traces";
import {
  parseAndVerifyTrace,
  RuntimeSession,
  type RuntimeSessionOptions,
  runtimeCatalogHandlers,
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

  async listTraces(): Promise<ListLeaseTracesReply> {
    const active = this.activeTraceRecording();
    return { ...(active ? { active } : {}), traces: this.tracer.finished.map((t) => t.summary) };
  }

  async downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    if (!isValidTraceId(traceId)) throw new CatalogOpError("invalid_argument", "invalid_trace_id");
    const found = this.tracer.find(traceId);
    if (!found) throw new CatalogOpError("not_found", "trace_not_found");
    const ndjson = new TextDecoder().decode(found.file);
    const verified = parseAndVerifyTrace(ndjson, options?.publicKeyPem);
    if (destPath !== undefined) await saveAtomically(destPath, found.file, MAX_TRACE_BYTES);
    return {
      traceId: verified.header.traceId,
      ndjson,
      sha256: found.summary.sha256,
      bodySha256: verified.sha256,
      publicKeyPem: verified.publicKeyPem,
      keyPinned: verified.keyPinned,
      bytes: found.file.byteLength,
      ...(destPath !== undefined ? { path: destPath } : {}),
    };
  }

  override async close(): Promise<void> {
    this.tracer.releaseFinished();
    await super.close();
  }
}
