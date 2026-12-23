// SPDX-License-Identifier: Apache-2.0
// Files and traces of one session, and of workspaces, as a server keeps them.
import { openAsBlob } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import {
  assertFree,
  CatalogOpError,
  HTTP_V1_ROUTES,
  isSafeBasename,
  isValidId,
  isValidTraceId,
  MAX_TRACE_BYTES,
  readCapped,
  saveAtomically,
  sha256Hex,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { parseAndVerifyTrace, RecordingExportError, TraceVerificationError } from "@belljar/runtime";
import { exists, type RemoteRequest, type RemoteServer } from "./remote-http.ts";

/** A file waiting in a session; `path` is what `act({ op: "upload", files })` takes. */
export interface StagedLeaseUpload {
  readonly filename: string;
  readonly path: string;
  readonly bytes: number;
}

export interface DownloadTraceOptions {
  /** The signer's key, from wherever you trust it to come from. */
  readonly publicKeyPem?: string;
}

export interface DownloadedLeaseTrace {
  readonly traceId: string;
  readonly entryCount: number;
  readonly ndjson: string;
  /** Of the whole file, as `sha256sum` prints it. */
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** Checked against the caller's own key, not only the one in the file. */
  readonly keyPinned: boolean;
  readonly bytes: number;
  readonly path?: string;
}

/** `name` as one path segment. */
function segment(name: string, isValid: (name: string) => boolean, reason: string): string {
  if (!isValid(name)) throw new CatalogOpError("invalid_argument", reason);
  return encodeURIComponent(name);
}
const fileSegment = (filename: string) => segment(filename, isSafeBasename, "invalid_filename");
export const idSegment = (id: string, reason: string): string => segment(id, isValidId, reason);

/** Bytes, or the file at a path. */
async function bodyOf(source: Uint8Array | string): Promise<BodyInit> {
  const body = typeof source === "string" ? await openAsBlob(source) : (source as Uint8Array<ArrayBuffer>);
  if ((body instanceof Blob ? body.size : body.byteLength) > WIRE_LIMITS.MAX_UPLOAD_BYTES)
    throw new CatalogOpError("payload_too_large", "upload_too_large");
  return body;
}

/** The file in an answer: written to `destPath`, or held in memory if it is not too large for that. */
async function fileOf(
  res: Response,
  requested: string,
  destPath: string | undefined,
  how?: { readonly isNew?: boolean },
): Promise<Contracts.DownloadedFile> {
  const [, served] = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "") ?? [];
  const filename = served ? decodeURIComponent(served) : requested;
  if (destPath)
    return {
      filename,
      ...(await saveAtomically(destPath, res.body ?? new Uint8Array(), Number.POSITIVE_INFINITY, how)),
      path: destPath,
    };
  const data = await readCapped(res, WIRE_LIMITS.MAX_UPLOAD_BYTES);
  if (data) return { filename, bytes: data.byteLength, sha256: sha256Hex(data), data };
  throw new CatalogOpError("payload_too_large", "download_too_large", "Pass destPath to stream it to disk");
}

/** A trace whose signature holds. */
export async function openTraceFile(
  file: Uint8Array,
  traceId: string,
  destPath: string | undefined,
  { publicKeyPem }: DownloadTraceOptions = {},
): Promise<DownloadedLeaseTrace> {
  const ndjson = new TextDecoder().decode(file);
  const { header, entries, sha256, ...signer } = parseAndVerifyTrace(ndjson, publicKeyPem);
  if (header.traceId !== traceId)
    throw new TraceVerificationError("invalid_format", `asked for ${traceId}, got ${header.traceId}`);
  if (destPath) await saveAtomically(destPath, file, MAX_TRACE_BYTES);
  return {
    traceId,
    ndjson,
    sha256,
    publicKeyPem: signer.publicKeyPem,
    keyPinned: signer.keyPinned,
    bytes: file.byteLength,
    path: destPath,
    entryCount: entries.length + 1,
  };
}

/** One session's files, by its own grant or by the API key. By the key they stay readable after it closes. */
export class RemoteFiles {
  constructor(
    private readonly server: RemoteServer,
    private readonly handle: string,
    private readonly access: Pick<RemoteRequest, "token" | "lease"> = {},
  ) {}

  #path(rest: string): string {
    return `${HTTP_V1_ROUTES.lease(this.handle)}${rest}`;
  }

  async downloads(): Promise<Contracts.LeaseDownloadEntry[]> {
    type Reply = { downloads: Contracts.LeaseDownloadEntry[] };
    return (await this.server.json<Reply>(this.#path("/downloads"), this.access)).downloads;
  }

  async download(
    filename: string,
    destPath?: string,
    { replace = false }: Contracts.SaveOptions = {},
  ): Promise<Contracts.DownloadedFile> {
    if (destPath && !replace) assertFree(destPath);
    const path = this.#path(`/downloads/${fileSegment(filename)}`);
    return fileOf(await this.server.send(path, this.access), filename, destPath, { isNew: !replace });
  }

  async uploads(): Promise<StagedLeaseUpload[]> {
    type Reply = { uploads: StagedLeaseUpload[] };
    return (await this.server.json<Reply>(this.#path("/uploads"), this.access)).uploads;
  }

  async upload(filename: string, source: Uint8Array | string): Promise<Contracts.LeaseUploadReceipt> {
    return this.server.json(this.#path(`/uploads?filename=${fileSegment(filename)}`), {
      ...this.access,
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: await bodyOf(source),
    });
  }

  traces(): Promise<Contracts.ListLeaseTracesReply> {
    return this.server.json(this.#path("/traces"), this.access);
  }

  async trace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    const path = this.#path(`/traces/${segment(traceId, isValidTraceId, "invalid_trace_id")}`);
    const file = await readCapped(await this.server.send(path, this.access), MAX_TRACE_BYTES);
    if (!file) throw new CatalogOpError("payload_too_large", "trace_too_large");
    return openTraceFile(file, traceId, destPath, options);
  }

  /** The recording that was stopped last, as an MP4 of one tab or of the whole session. */
  async recordingVideo(
    destPath: string,
    { tabId }: Contracts.RecordingVideoOptions = {},
  ): Promise<Contracts.RecordingVideoExport> {
    const query = tabId ? `?tab=${encodeURIComponent(tabId)}` : "";
    const path = this.#path(`/live/recording/export${query}`);
    const { headers, body } = await this.server.send(path, this.access);
    const about = headers.get("x-belljar-recording");
    if (!about || !body || headers.get("content-type") !== "video/mp4") {
      await body?.cancel();
      throw new RecordingExportError("recording_export_invalid", "The answer is not a recording");
    }
    const video: Contracts.RecordingVideoExport = JSON.parse(about);
    const { bytes } = await saveAtomically(destPath, body, Number.POSITIVE_INFINITY);
    return { ...video, path: destPath, bytes };
  }
}

/** Files that outlive sessions. Mount them in one with `open({ workspaceId })`. */
export class WorkspaceHandle {
  readonly #path: string;

  constructor(
    private readonly server: RemoteServer,
    readonly id: string,
  ) {
    idSegment(id, "invalid_workspace_id");
    this.#path = HTTP_V1_ROUTES.workspace(id);
  }

  #file(filename: string): string {
    return `${this.#path}/files/${fileSegment(filename)}`;
  }

  async list(): Promise<Contracts.WorkspaceFileEntry[]> {
    return [...(await this.server.json<Contracts.ListWorkspaceFilesReply>(`${this.#path}/files`)).files];
  }
  /** Bytes, or the file at a path. */
  async put(filename: string, source: Uint8Array | string): Promise<Contracts.WorkspaceFileEntry> {
    const headers = { "content-type": "application/octet-stream" };
    return this.server.json(this.#file(filename), { method: "PUT", headers, body: await bodyOf(source) });
  }
  /** In memory, or written to `destPath`. */
  async get(filename: string, destPath?: string): Promise<Contracts.DownloadedFile> {
    return fileOf(await this.server.send(this.#file(filename)), filename, destPath);
  }
  delete(filename: string): Promise<boolean> {
    return exists(this.server.send(this.#file(filename), { method: "DELETE" }));
  }
  /** Deletes every file in it. */
  async destroy(): Promise<{ deletedFiles: number }> {
    const { deletedFiles } = await this.server.json<{ deletedFiles: number }>(this.#path, {
      method: "DELETE",
    });
    return { deletedFiles };
  }
}
