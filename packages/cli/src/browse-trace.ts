// SPDX-License-Identifier: Apache-2.0
// `belljar browse trace start|stop|status|list|download` mirroring `browse-recording.ts`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { formatGenerationEtag } from "@belljar/contracts";
import {
  isValidTraceId,
  type LeaseTraceSummary,
  type ListLeaseTracesReply,
  type StartLeaseTraceReply,
  type StopLeaseTraceReply,
  TRACE_V1_ROUTES,
} from "@belljar/contracts/traces";
import { TraceVerificationError } from "@belljar/sdk";
import { verifyDownloadedTraceResponse } from "@belljar/sdk/traces";
import { getTrimmedString } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";
import { parseJson, type WireFailure, wireExit, wireRequest } from "./browse-wire.ts";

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

async function fetchAndSaveTrace(
  url: string,
  bearer: string,
  expected: { traceId: string; expectedSha256?: string; responsePublicKeyPem?: string },
  explicitOutPath?: string,
): Promise<{ ok: true; path: string; bytes: number; sha256: string; publicKeyPem: string } | WireFailure> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${bearer}` }, redirect: "error" });
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: null,
      message: err instanceof Error ? err.message : "network_error",
    };
  }
  if (!res.ok) {
    const error = (parseJson(await res.text()) ?? null) as Contracts.WireErrorBody | null;
    const message = error?.error ? `${error.error.code}: ${error.error.reason ?? ""}` : `HTTP ${res.status}`;
    return { ok: false, status: res.status, error, message };
  }
  const createdTempDir =
    explicitOutPath === undefined ? mkdtempSync(join(tmpdir(), "belljar-trace-")) : undefined;
  const path = explicitOutPath ?? join(createdTempDir as string, `${expected.traceId}.belljartrace`);
  try {
    const { downloaded } = await verifyDownloadedTraceResponse(res, expected, path);
    const { bytes, sha256, publicKeyPem } = downloaded;
    return { ok: true, path, bytes, sha256, publicKeyPem };
  } catch (error) {
    if (createdTempDir) rmSync(createdTempDir, { recursive: true, force: true });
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
  const fileUrl = (traceId: string) => `${endpoint}${TRACE_V1_ROUTES.leaseTrace(cursor.handle, traceId)}`;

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
      const saved = await fetchAndSaveTrace(
        fileUrl(res.data.traceId),
        bearer,
        {
          traceId: res.data.traceId,
          expectedSha256: res.data.sha256,
          responsePublicKeyPem: res.data.publicKeyPem,
        },
        outPath,
      );
      if (!saved.ok) return failed(saved);
      return success({ trace: { ...res.data, path: saved.path } }, saved.path);
    } catch (error) {
      const code = error instanceof TraceVerificationError ? error.code : "trace_verify_failed";
      return fail(code, error instanceof Error ? error.message : String(error));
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
      const saved = await fetchAndSaveTrace(fileUrl(arg), bearer, { traceId: arg }, outPath);
      if (!saved.ok) return failed(saved);
      return success(
        {
          trace: {
            traceId: arg,
            sha256: saved.sha256,
            bytes: saved.bytes,
            publicKeyPem: saved.publicKeyPem,
            path: saved.path,
          },
        },
        saved.path,
      );
    } catch (error) {
      const code = error instanceof TraceVerificationError ? error.code : "trace_verify_failed";
      return fail(code, error instanceof Error ? error.message : String(error));
    }
  }

  return badRequest(`Usage: belljar browse ${USAGE}`);
}
