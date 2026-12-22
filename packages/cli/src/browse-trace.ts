// SPDX-License-Identifier: Apache-2.0
// `belljar browse trace start|stop|status|list|download` mirroring `browse-recording.ts`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatGenerationEtag,
  isValidTraceId,
  type LeaseTraceSummary,
  type ListLeaseTracesReply,
  type StartLeaseTraceReply,
  type StopLeaseTraceReply,
  TRACE_V1_ROUTES,
} from "@belljar/contracts";
import { RemoteFiles, RemoteHttpError, RemoteServer, TraceVerificationError } from "@belljar/sdk";
import { getTrimmedString } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";
import { type WireFailure, wireExit, wireRequest } from "./browse-wire.ts";

const USAGE =
  "trace start [--id <traceId>] [--credentialed-gets] | stop [--out <path>] | status | list | download <traceId> [--out <path>]";

function formatList(reply: ListLeaseTracesReply): string {
  const lines: string[] = [];
  if (reply.active) {
    lines.push(
      `active ${reply.active.traceId} startedAt=${reply.active.startedAtMs} dropped=${reply.active.droppedExchanges}`,
    );
  }
  for (const t of reply.traces) {
    lines.push(
      `${t.traceId}  entries=${t.entryCount}  bytes=${t.bytes}  sha256=${t.sha256.slice(0, 12)}  archived=${t.archived}${t.droppedEntries > 0 ? `  incomplete=${t.droppedEntries}` : ""}`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : "No traces recorded.";
}

/** Saves a trace whose signature holds, in a folder of its own unless told where. */
async function saveTrace(
  files: RemoteFiles,
  traceId: string,
  outPath: string | undefined,
  signer?: Pick<LeaseTraceSummary, "publicKeyPem">,
) {
  const dir = outPath === undefined ? mkdtempSync(join(tmpdir(), "belljar-trace-")) : undefined;
  const path = outPath ?? join(dir ?? "", `${traceId}.belljartrace`);
  try {
    const { bytes, sha256, publicKeyPem } = await files.trace(traceId, path, signer);
    return { path, bytes, sha256, publicKeyPem };
  } catch (error) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** `belljar browse trace start|stop|status|list|download`. */
export async function runBrowseTraceCommand(
  { pos, values, fail, success, badRequest }: BrowseRequest,
  cursor: BrowseSessionCursor,
  bearer: string,
  endpoint: string,
): Promise<number> {
  const [action, arg, ...extra] = pos;
  if (!action || extra.length > 0) return badRequest(`Usage: belljar browse ${USAGE}`);
  const failed = (res: WireFailure) =>
    fail(res.error?.error.reason ?? res.error?.error.code ?? "op_failed", res.message, wireExit(res));
  const listPath = `${endpoint}${TRACE_V1_ROUTES.leaseTraces(cursor.handle)}`;
  const files = new RemoteFiles(new RemoteServer({ endpoint }), cursor.handle, { token: bearer });
  const unsaved = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof RemoteHttpError))
      return fail(error instanceof TraceVerificationError ? error.code : "trace_verify_failed", message);
    const { status, code, reason } = error;
    const exit = wireExit({ ok: false, status, error: { error: { code, requestId: "" } }, message });
    return fail(reason ?? code, message, exit);
  };

  if (action === "start") {
    if (arg !== undefined) return badRequest(`Usage: belljar browse ${USAGE}`);
    const traceId = getTrimmedString(values.id);
    if (traceId !== undefined && !isValidTraceId(traceId)) return badRequest(`Invalid --id: "${traceId}"`);
    const body = {
      ...(traceId !== undefined ? { traceId } : {}),
      ...(values["credentialed-gets"] === true ? { recordCredentialedGets: true } : {}),
    };
    const res = await wireRequest<StartLeaseTraceReply>(
      `${endpoint}${TRACE_V1_ROUTES.leaseTraceStart(cursor.handle)}`,
      { method: "POST", bearer, headers: { "if-match": formatGenerationEtag(cursor.generation) }, body },
    );
    if (!res.ok) return failed(res);
    return success({ trace: res.data }, `Trace ${res.data.traceId} started`);
  }

  if (action === "stop") {
    if (arg !== undefined) return badRequest(`Usage: belljar browse ${USAGE}`);
    const res = await wireRequest<StopLeaseTraceReply>(
      `${endpoint}${TRACE_V1_ROUTES.leaseTraceStop(cursor.handle)}`,
      { method: "POST", bearer, headers: { "if-match": formatGenerationEtag(cursor.generation) }, body: {} },
    );
    if (!res.ok) return failed(res);
    const outPath = getTrimmedString(values.out);
    if (!outPath) {
      const summary: LeaseTraceSummary = res.data;
      return success(
        { trace: summary },
        `Trace ${summary.traceId} stopped (${summary.entryCount} entries, ${summary.bytes} bytes)`,
      );
    }
    try {
      const saved = await saveTrace(files, res.data.traceId, outPath, res.data);
      return success({ trace: { ...res.data, path: saved.path } }, saved.path);
    } catch (error) {
      return unsaved(error);
    }
  }

  if (action === "status" || action === "list") {
    if (arg !== undefined) return badRequest(`Usage: belljar browse ${USAGE}`);
    const res = await wireRequest<ListLeaseTracesReply>(listPath, { method: "GET", bearer });
    if (!res.ok) return failed(res);
    return success(res.data, formatList(res.data));
  }

  if (action === "download") {
    if (!arg || !isValidTraceId(arg)) return badRequest(`Usage: belljar browse ${USAGE}`);
    const outPath = getTrimmedString(values.out);
    try {
      const saved = await saveTrace(files, arg, outPath);
      return success({ trace: { traceId: arg, ...saved } }, saved.path);
    } catch (error) {
      return unsaved(error);
    }
  }

  return badRequest(`Usage: belljar browse ${USAGE}`);
}
