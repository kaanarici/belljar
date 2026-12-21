// SPDX-License-Identifier: Apache-2.0
// Confined Manifest V3 extensions: upload/list/get/delete clients and per-session local staging.
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { debuglog } from "node:util";
import { type ArtifactStore, HTTP_V1_ROUTES } from "@belljar/contracts";
import {
  type ExtensionRecord,
  ExtensionValidationError,
  extensionZipKey,
  getExtensionRecord,
  isValidExtensionId,
  type ListExtensionsReply,
  MAX_EXTENSIONS_PER_LEASE,
  serveExtensionRoute,
  validateExtensionZip,
} from "@belljar/contracts/extensions";
import {
  packExtensionDir,
  readExtensionZipFile,
  type StagedExtension,
  stageExtensionSource,
  stageExtensionZipBytes,
} from "@belljar/engine";
import { failure } from "./remote-artifacts.ts";
import { RemoteHttpError } from "./remote-control.ts";

const log = debuglog("belljar");
/** Principal that local (`artifactStore`) extension uploads and `open({ extensionIds })` lookups share. */
export const LOCAL_EXTENSIONS_PRINCIPAL = "local";

export interface ExtensionsClient {
  /** Raw `.zip` bytes, a `.zip` path, or an unpacked directory (packed and validated before any upload). */
  upload(id: string, source: string | Uint8Array): Promise<ExtensionRecord>;
  list(): Promise<ExtensionRecord[]>;
  /** `null` when no extension has this id. */
  get(id: string): Promise<ExtensionRecord | null>;
  delete(id: string): Promise<boolean>;
}

/** Validated zip bytes for a source, so a blocked permission or MV2 manifest fails before the network. */
function validatedZip(source: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof source === "string") {
    const st = lstatSync(source);
    if (st.isSymbolicLink()) throw new ExtensionValidationError("extension_symlink_refused");
    if (st.isDirectory()) return packExtensionDir(source);
    if (!st.isFile()) throw new ExtensionValidationError("extension_source_not_file_or_directory");
    const bytes = readExtensionZipFile(source);
    validateExtensionZip(bytes);
    return bytes;
  }
  validateExtensionZip(source);
  return new Uint8Array(source);
}

export function checkExtensionId(id: string): string {
  if (!isValidExtensionId(id)) throw new ExtensionValidationError("invalid_extension_id");
  return id;
}

/** Extensions on a remote daemon or FleetRouter (`/v1/extensions`), authenticated with the API key. */
export class RemoteExtensionsClient implements ExtensionsClient {
  constructor(
    private readonly origin: string,
    private readonly apiKey: string,
    private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  ) {}

  private async send<T>(path: string, method = "GET", body?: Uint8Array<ArrayBuffer>): Promise<T> {
    const res = await this.fetchImpl(`${this.origin}${path}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body ? { "content-type": "application/zip" } : {}),
      },
      ...(body ? { body } : {}),
    });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as T;
  }

  async upload(id: string, source: string | Uint8Array): Promise<ExtensionRecord> {
    const path = HTTP_V1_ROUTES.extension(checkExtensionId(id));
    return this.send<ExtensionRecord>(path, "PUT", validatedZip(source));
  }

  async list(): Promise<ExtensionRecord[]> {
    return [...(await this.send<ListExtensionsReply>(HTTP_V1_ROUTES.extensions)).extensions];
  }

  async get(id: string): Promise<ExtensionRecord | null> {
    try {
      return await this.send<ExtensionRecord>(HTTP_V1_ROUTES.extension(checkExtensionId(id)));
    } catch (error) {
      if (!(error instanceof RemoteHttpError && error.status === 404)) throw error;
      log("extensions: %s not found", id);
      return null;
    }
  }

  async delete(id: string): Promise<boolean> {
    const path = HTTP_V1_ROUTES.extension(checkExtensionId(id));
    return (await this.send<{ deleted: boolean }>(path, "DELETE")).deleted;
  }
}

/**
 * Extensions in a local `ArtifactStore`, served in-process by the same route handler the daemon uses. Without a
 * store every call fails with `artifact_store_unavailable`; pass `createBrowser({ artifactStore })`.
 */
export class LocalExtensionsClient extends RemoteExtensionsClient {
  constructor(
    readonly store: ArtifactStore | undefined,
    readonly principalId = LOCAL_EXTENSIONS_PRINCIPAL,
  ) {
    super("http://belljar.local", "local", async (input: string, init: RequestInit) => {
      const req = new Request(input, init);
      return serveExtensionRoute(req, new URL(req.url).pathname, store, principalId, randomUUID());
    });
  }
}

export interface ResolveLocalExtensionDirsOptions {
  extensions?: readonly (string | Uint8Array)[];
  extensionIds?: readonly string[];
  artifactStore?: ArtifactStore;
  principalId: string;
}

/** Stages local sources and stored ids as private validated snapshots; nothing stays staged when it throws. */
export async function resolveLocalExtensionDirs(
  options: ResolveLocalExtensionDirsOptions,
): Promise<{ dirs: string[]; cleanup(): void }> {
  const sources = options.extensions ?? [];
  const rawIds = options.extensionIds ?? [];
  if (sources.length + rawIds.length > MAX_EXTENSIONS_PER_LEASE) {
    throw new ExtensionValidationError("too_many_extensions");
  }
  const ids = [...new Set(rawIds)];
  const { artifactStore: store, principalId } = options;
  if (ids.length > 0 && !store) {
    const message = "open({ extensionIds }) on a local browser needs createBrowser({ artifactStore })";
    throw new RemoteHttpError({
      status: 400,
      code: "bad_request",
      reason: "artifact_store_unavailable",
      message,
    });
  }
  const staged: StagedExtension[] = [];
  const cleanup = () => {
    for (const s of staged.splice(0)) s.cleanup();
  };
  try {
    for (const source of sources) staged.push(stageExtensionSource(source));
    for (const id of ids) {
      const validId = checkExtensionId(id);
      const [zip, meta] = store
        ? await Promise.all([
            store.get(extensionZipKey(principalId, validId)),
            getExtensionRecord(store, principalId, validId),
          ])
        : [null, null];
      const message = `Extension "${id}" is not uploaded`;
      if (!zip)
        throw new RemoteHttpError({ status: 404, code: "not_found", reason: "extension_not_found", message });
      const validated = validateExtensionZip(zip.body);
      if (meta && meta.sha256 !== validated.sha256) {
        throw new RemoteHttpError({
          status: 409,
          code: "stale_generation",
          reason: "extension_metadata_mismatch",
          message: `Extension "${id}" zip does not match stored metadata`,
        });
      }
      staged.push(stageExtensionZipBytes(zip.body));
    }
  } catch (error) {
    log("extensions: staging failed, removing %d staged dirs", staged.length);
    cleanup();
    throw error;
  }
  return { dirs: staged.map((s) => s.dir), cleanup };
}
