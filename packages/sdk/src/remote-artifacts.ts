// SPDX-License-Identifier: Apache-2.0
// API-key clients for persistent workspaces and lease downloads that outlive `session.close()`.
import { openAsBlob, statSync } from "node:fs";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  HTTP_V1_ROUTES,
  isSafeBasename,
  isValidWorkspaceId,
  saveAtomically,
  sha256Hex,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { isValidTraceId, type ListLeaseTracesReply, TRACE_V1_ROUTES } from "@belljar/contracts/traces";
import { RemoteHttpError } from "./remote-control.ts";
import {
  type DownloadedLeaseTrace,
  type DownloadTraceOptions,
  verifyDownloadedTraceResponse,
} from "./remote-trace.ts";

const log = debuglog("belljar");

/** A file staged in a live lease's uploads dir; `path` is what `act({ op: "upload", files })` takes. */
export interface StagedLeaseUpload {
  readonly filename: string;
  readonly path: string;
  readonly bytes: number;
}

/** A principal-scoped file store that survives across sessions; mount it with `open({ workspaceId })`. */
export interface WorkspaceHandle {
  readonly id: string;
  list(): Promise<Contracts.WorkspaceFileEntry[]>;
  /** Bytes, or a local file path. */
  put(filename: string, source: Uint8Array | string): Promise<Contracts.WorkspaceFileEntry>;
  /** In memory, or streamed atomically to `destPath`. */
  get(filename: string, destPath?: string): Promise<Contracts.DownloadedFile>;
  delete(filename: string): Promise<boolean>;
  /** Deletes every file in the workspace. */
  destroy(): Promise<{ deletedFiles: number }>;
}

export async function failure(res: Response): Promise<RemoteHttpError> {
  let wire: Partial<Contracts.WireErrorBody> | null = null;
  try {
    wire = JSON.parse(await res.text()) as Partial<Contracts.WireErrorBody>;
  } catch (error) {
    log(`remote-artifacts: unparsable error body (HTTP ${res.status}): ${String(error)}`);
  }
  const error = wire?.error;
  return new RemoteHttpError({
    status: res.status,
    code: error?.code ?? "internal_error",
    ...(error?.reason ? { reason: error.reason } : {}),
    ...(error?.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error?.requestId ? { requestId: error.requestId } : {}),
  });
}

function badArgument(reason: string): RemoteHttpError {
  return new RemoteHttpError({ status: 400, code: "bad_request", reason });
}

/** The served filename (`filename*=UTF-8''...`), else the requested one. */
function servedName(res: Response, requested: string): string {
  const match = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "");
  try {
    return match?.[1] ? decodeURIComponent(match[1]) : requested;
  } catch (error) {
    log(`remote-artifacts: bad content-disposition: ${String(error)}`);
    return requested;
  }
}

/** A file reply as a `DownloadedFile`: on disk with `destPath`, else in memory up to `MAX_UPLOAD_BYTES`. */
async function readFile(
  res: Response,
  requested: string,
  destPath?: string,
): Promise<Contracts.DownloadedFile> {
  const filename = servedName(res, requested);
  if (destPath) {
    const written = await saveAtomically(destPath, res.body ?? new Uint8Array(0), Number.POSITIVE_INFINITY);
    return { filename, ...written, path: destPath };
  }
  const limit = WIRE_LIMITS.MAX_UPLOAD_BYTES;
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  const tooLarge = () =>
    new RemoteHttpError({ status: 413, code: "payload_too_large", reason: "pass destPath" });
  if (declared > limit) {
    await res.body?.cancel().catch((e: unknown) => log(`remote-artifacts: cancel failed: ${String(e)}`));
    throw tooLarge();
  }
  // Stream with a running cap so chunked or misdeclared responses never buffer past `MAX_UPLOAD_BYTES`.
  let data = new Uint8Array(Number.isSafeInteger(declared) && declared >= 0 ? declared : 64 * 1024);
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > limit) {
      await res.body?.cancel().catch((e: unknown) => log(`remote-artifacts: cancel failed: ${String(e)}`));
      throw tooLarge();
    }
    if (end > data.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, data.byteLength * 2)));
      grown.set(data.subarray(0, bytes));
      data = grown;
    }
    data.set(chunk, bytes);
    bytes = end;
  }
  const view = data.subarray(0, bytes);
  return { filename, bytes, sha256: sha256Hex(view), data: view };
}

/**
 * Workspaces and lease files over the remote daemon or FleetRouter, authenticated with the API key, so lease
 * downloads stay readable after the session closes (and, behind a router, after its daemon is gone).
 */
export class RemoteArtifactsClient {
  /** Route handles of ended leases (most recent 256), so their archived downloads stay addressable. */
  readonly #ended = new Map<string, string>();

  constructor(
    private readonly origin: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof globalThis.fetch,
    private readonly leases: { getHandleForLease(leaseId: string): string | undefined },
  ) {}

  /** Called when a lease ends so its id keeps resolving to its route handle. */
  remember(leaseId: string, handle: string): void {
    this.#ended.delete(leaseId);
    this.#ended.set(leaseId, handle);
    const oldest = this.#ended.keys().next().value;
    if (this.#ended.size > 256 && oldest !== undefined) this.#ended.delete(oldest);
  }

  /** A lease id this client opened maps to its route handle; anything else is sent as given. */
  private handleFor(leaseIdOrHandle: string): string {
    return (
      this.leases.getHandleForLease(leaseIdOrHandle) ?? this.#ended.get(leaseIdOrHandle) ?? leaseIdOrHandle
    );
  }

  private async send(
    path: string,
    init: { method: string; body?: BodyInit; contentType?: string } = { method: "GET" },
  ) {
    const res = await this.fetchImpl(`${this.origin}${path}`, {
      method: init.method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(init.contentType ? { "content-type": init.contentType } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    if (!res.ok) throw await failure(res);
    return res;
  }

  private async json<T>(path: string, init?: { method: string; body?: BodyInit; contentType?: string }) {
    return (await (await this.send(path, init)).json()) as T;
  }

  /** Completed downloads of a live lease, or the ones archived when it closed. */
  async listLeaseDownloads(leaseIdOrHandle: string): Promise<Contracts.LeaseDownloadEntry[]> {
    const path = HTTP_V1_ROUTES.leaseDownloads(this.handleFor(leaseIdOrHandle));
    return (await this.json<{ downloads: Contracts.LeaseDownloadEntry[] }>(path)).downloads;
  }

  /** One download by on-disk or unique suggested filename, live or archived. */
  async downloadLeaseArtifact(
    leaseIdOrHandle: string,
    filename: string,
    destPath?: string,
  ): Promise<Contracts.DownloadedFile> {
    if (!isSafeBasename(filename)) throw badArgument("invalid_filename");
    const res = await this.send(HTTP_V1_ROUTES.leaseDownload(this.handleFor(leaseIdOrHandle), filename));
    return readFile(res, filename, destPath);
  }

  /** Files staged in a live lease's uploads dir (`uploadFile` or a workspace mount) with their paths. */
  async listLeaseUploads(leaseIdOrHandle: string): Promise<StagedLeaseUpload[]> {
    const path = `${HTTP_V1_ROUTES.lease(this.handleFor(leaseIdOrHandle))}/uploads`;
    return (await this.json<{ uploads: StagedLeaseUpload[] }>(path)).uploads;
  }

  /** Finalized traces (plus any active recording) of a live lease, or archived ones after close. */
  async listLeaseTraces(leaseIdOrHandle: string): Promise<ListLeaseTracesReply> {
    return this.json<ListLeaseTracesReply>(TRACE_V1_ROUTES.leaseTraces(this.handleFor(leaseIdOrHandle)));
  }

  /** One `.belljartrace` (live or archived), checked against transport headers and optional out-of-band `publicKeyPem`. */
  async downloadLeaseTrace(
    leaseIdOrHandle: string,
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    if (!isValidTraceId(traceId)) throw badArgument("invalid_trace_id");
    const res = await this.send(TRACE_V1_ROUTES.leaseTrace(this.handleFor(leaseIdOrHandle), traceId));
    return (
      await verifyDownloadedTraceResponse(
        res,
        {
          traceId,
          ...(options?.publicKeyPem !== undefined ? { pinnedPublicKeyPem: options.publicKeyPem } : {}),
        },
        destPath,
      )
    ).downloaded;
  }

  workspace(id: string): WorkspaceHandle {
    if (!isValidWorkspaceId(id)) throw badArgument("invalid_workspace_id");
    const file = (filename: string) => {
      if (!isSafeBasename(filename)) throw badArgument("invalid_filename");
      return HTTP_V1_ROUTES.workspaceFile(id, filename);
    };
    return {
      id,
      list: async () =>
        (await this.json<Contracts.ListWorkspaceFilesReply>(HTTP_V1_ROUTES.workspaceFiles(id))).files.slice(),
      put: async (filename, source) => {
        const path = file(filename);
        const size = typeof source === "string" ? statSync(source).size : source.byteLength;
        if (size > WIRE_LIMITS.MAX_UPLOAD_BYTES) {
          throw new RemoteHttpError({ status: 413, code: "payload_too_large", reason: "upload_too_large" });
        }
        const body =
          typeof source === "string" ? await openAsBlob(source) : (source as Uint8Array<ArrayBuffer>);
        return this.json<Contracts.WorkspaceFileEntry>(path, {
          method: "PUT",
          body,
          contentType: "application/octet-stream",
        });
      },
      get: async (filename, destPath) => readFile(await this.send(file(filename)), filename, destPath),
      delete: async (filename) => {
        try {
          return (await this.json<{ deleted: boolean }>(file(filename), { method: "DELETE" })).deleted;
        } catch (error) {
          if (error instanceof RemoteHttpError && error.status === 404) return false;
          throw error;
        }
      },
      destroy: async () => {
        const reply = await this.json<{ deletedFiles: number }>(HTTP_V1_ROUTES.workspace(id), {
          method: "DELETE",
        });
        return { deletedFiles: reply.deletedFiles };
      },
    };
  }
}
