// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { CatalogOpError, isValidTraceId, MAX_TRACE_BYTES, saveAtomically } from "@belljar/contracts";
import { parseAndVerifyTrace, RuntimeSession } from "@belljar/runtime";
import type { DownloadedLeaseTrace, DownloadTraceOptions } from "./remote-trace.ts";
import type { SessionOpsFacade } from "./session-ops.ts";

/** A session on a browser this process started. */
export class LocalSession extends RuntimeSession implements SessionOpsFacade {
  readonly isRemote = false;

  async listTraces(): Promise<Contracts.ListLeaseTracesReply> {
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
