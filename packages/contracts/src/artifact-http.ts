// SPDX-License-Identifier: Apache-2.0
// Single-owner CLI configuration and HTTP route handlers for workspaces and archived lease downloads,
// shared by @belljar/daemon and @belljar/fleet so both enforce identical quotas, headers and error shapes.
import { readFileSync } from "node:fs";
import { debuglog } from "node:util";
import { createArtifactStore } from "./artifact-store.ts";
import {
  type ArchivedDownloadsIndex,
  type ArtifactMeta,
  type ArtifactStore,
  isValidWorkspaceId,
  leaseDownloadFileKey,
  leaseDownloadIndexKey,
  type WorkspaceFileEntry,
  workspaceFileKey,
  workspaceFilesPrefix,
} from "./artifact-types.ts";
import { isSafeBasename } from "./file-transfer.ts";
import { WIRE_LIMITS, type WireErrorBody, type WireErrorCode } from "./http-types.ts";

const log = debuglog("belljar");
const { MAX_UPLOAD_BYTES, MAX_LEASE_UPLOAD_FILES, MAX_LEASE_UPLOAD_TOTAL_BYTES } = WIRE_LIMITS;
const OCTET = "application/octet-stream";
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

const ARTIFACT_STORE_OPTIONS = {
  "artifact-store-dir": { type: "string" },
  "artifact-store-s3-bucket": { type: "string" },
  "artifact-store-s3-region": { type: "string" },
  "artifact-store-s3-endpoint": { type: "string" },
  "artifact-store-s3-prefix": { type: "string" },
  "artifact-store-s3-sse": { type: "string" },
  "artifact-store-s3-kms-key-id": { type: "string" },
  "artifact-store-s3-access-key-file": { type: "string" },
  "artifact-store-s3-secret-key-file": { type: "string" },
} as const;

type ArtifactFlag = keyof typeof ARTIFACT_STORE_OPTIONS;
/** Non-secret artifact-store settings (paths, bucket, region): safe to persist and forward to session owners. */
export type ArtifactStoreSettings = Partial<Record<ArtifactFlag, string>>;

const FLAGS = Object.keys(ARTIFACT_STORE_OPTIONS) as ArtifactFlag[];
const FORBIDDEN_SECRET_FLAGS = [
  "--artifact-store-s3-access-key",
  "--artifact-store-s3-access-key-id",
  "--artifact-store-s3-secret-key",
  "--artifact-store-s3-secret-access-key",
  "--artifact-store-s3-session-token",
] as const;
const envName = (flag: ArtifactFlag) => `BELLJAR_${flag.toUpperCase().replaceAll("-", "_")}`;

const USAGE = [
  "  --artifact-store-dir <dir>         Keep post-close downloads and workspaces in a local dir",
  "                                     (env: BELLJAR_ARTIFACT_STORE_DIR)",
  "  --artifact-store-s3-bucket <name>  ...or in a BYO S3/R2/MinIO bucket (env: BELLJAR_ARTIFACT_STORE_S3_BUCKET);",
  "                                     also -region, -endpoint, -prefix, -sse <AES256|aws:kms>, -kms-key-id,",
  "                                     -access-key-file and -secret-key-file (or *_S3_ACCESS_KEY_ID and",
  "                                     *_S3_SECRET_ACCESS_KEY env). Raw keys on argv are refused.",
] as const;

function readSecret(file: string | undefined, envValue: string | undefined): string | undefined {
  const value = file ? readFileSync(file, "utf8").trim() : envValue?.trim();
  return value || undefined;
}

function openFromSettings(
  settings: ArtifactStoreSettings,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { ok: true; store?: ArtifactStore } | { ok: false; error: string } {
  const dir = settings["artifact-store-dir"];
  const bucket = settings["artifact-store-s3-bucket"];
  const s3Flags = FLAGS.filter((f) => f.startsWith("artifact-store-s3-") && settings[f] !== undefined);
  if (dir && bucket)
    return { ok: false, error: "Pass --artifact-store-dir or --artifact-store-s3-bucket, not both" };
  if (!bucket && s3Flags.length > 0) {
    return { ok: false, error: `--${s3Flags[0]} requires --artifact-store-s3-bucket` };
  }
  try {
    if (dir) return { ok: true, store: createArtifactStore({ kind: "local", rootDir: dir }) };
    if (!bucket) return { ok: true };
    const accessKeyId = readSecret(
      settings["artifact-store-s3-access-key-file"],
      env.BELLJAR_ARTIFACT_STORE_S3_ACCESS_KEY_ID,
    );
    const secretAccessKey = readSecret(
      settings["artifact-store-s3-secret-key-file"],
      env.BELLJAR_ARTIFACT_STORE_S3_SECRET_ACCESS_KEY,
    );
    if (!accessKeyId || !secretAccessKey) {
      return { ok: false, error: "S3 artifact store needs an access key id and secret (files or env)" };
    }
    const sse = settings["artifact-store-s3-sse"];
    if (sse !== undefined && sse !== "AES256" && sse !== "aws:kms") {
      return { ok: false, error: `Invalid --artifact-store-s3-sse: ${sse} (expected AES256|aws:kms)` };
    }
    const endpoint = settings["artifact-store-s3-endpoint"];
    const kmsKeyId = settings["artifact-store-s3-kms-key-id"];
    const prefix = settings["artifact-store-s3-prefix"];
    const sessionToken = env.BELLJAR_ARTIFACT_STORE_S3_SESSION_TOKEN?.trim();
    const store = createArtifactStore({
      kind: "s3",
      bucket,
      region: settings["artifact-store-s3-region"] ?? "us-east-1",
      accessKeyId,
      secretAccessKey,
      ...(sessionToken ? { sessionToken } : {}),
      ...(endpoint ? { endpoint, allowLoopbackHttp: true } : {}),
      ...(prefix ? { prefix } : {}),
      ...(sse ? { serverSideEncryption: sse } : {}),
      ...(kmsKeyId ? { kmsKeyId } : {}),
    });
    return { ok: true, store };
  } catch (error) {
    return { ok: false, error: `artifact store: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export const ArtifactCli = {
  OPTIONS: ARTIFACT_STORE_OPTIONS,
  SECRET_FLAGS: FORBIDDEN_SECRET_FLAGS,
  USAGE,
  refuseSecretArgv(argv: readonly string[]): string | undefined {
    for (const arg of argv) {
      const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if ((FORBIDDEN_SECRET_FLAGS as readonly string[]).includes(name)) {
        return `Refusing secret on CLI argv (${name} is visible via ps). Use --artifact-store-s3-access-key-file / --artifact-store-s3-secret-key-file or BELLJAR_ARTIFACT_STORE_S3_* env instead.`;
      }
    }
    return undefined;
  },
  readSettings(
    values: Readonly<Record<string, unknown>>,
    env: Readonly<Record<string, string | undefined>>,
  ): ArtifactStoreSettings {
    const out: ArtifactStoreSettings = {};
    for (const flag of FLAGS) {
      const raw = values[flag];
      const value = (typeof raw === "string" ? raw.trim() : "") || env[envName(flag)]?.trim();
      if (value) out[flag] = value;
    }
    return out;
  },
  toArgv(settings: ArtifactStoreSettings): string[] {
    return FLAGS.flatMap((flag) => (settings[flag] ? [`--${flag}`, settings[flag]] : []));
  },
  open: openFromSettings,
} as const;

class HttpRouteFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: WireErrorCode,
    readonly reason: string,
  ) {
    super(reason);
  }
}
const fail = (status: number, code: WireErrorCode, reason: string) =>
  new HttpRouteFailure(status, code, reason);

function jsonResponse(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

function wireErrorResponse(status: number, code: WireErrorCode, reason: string, requestId: string): Response {
  const body: WireErrorBody = { error: { code, reason, requestId } };
  return jsonResponse(status, body, requestId);
}

async function runHttp(requestId: string, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof HttpRouteFailure) {
      return wireErrorResponse(error.status, error.code, error.reason, requestId);
    }
    throw error;
  }
}

function fileResponse(
  body: BodyInit,
  file: { filename: string; bytes: number; contentType?: string; etag?: string },
  requestId: string,
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": file.contentType ?? OCTET,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      "content-length": String(file.bytes),
      ...(file.etag ? { etag: `"${file.etag.replace(/"/g, "")}"` } : {}),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-request-id": requestId,
    },
  });
}

async function listAll(store: ArtifactStore, prefix: string): Promise<ArtifactMeta[]> {
  const out: ArtifactMeta[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list(prefix, cursor === undefined ? {} : { cursor });
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return out;
}

function workspaceEntry(prefix: string, meta: ArtifactMeta): WorkspaceFileEntry {
  return {
    filename: decodeURIComponent(meta.key.slice(prefix.length)),
    bytes: meta.bytes,
    sha256: meta.sha256 ?? meta.etag,
    updatedAtMs: meta.updatedAtMs,
    ...(meta.contentType ? { contentType: meta.contentType } : {}),
  };
}

async function listWorkspaceFiles(
  store: ArtifactStore,
  principalId: string,
  workspaceId: string,
): Promise<WorkspaceFileEntry[]> {
  const prefix = workspaceFilesPrefix(principalId, workspaceId);
  // S3 listings carry only the ETag; the SHA-256 and content type come back on HEAD.
  const full = async (meta: ArtifactMeta) => (meta.sha256 ? meta : ((await store.head(meta.key)) ?? meta));
  return Promise.all(
    (await listAll(store, prefix)).map(async (meta) => workspaceEntry(prefix, await full(meta))),
  );
}

async function readCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > cap) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decodeSegment(raw: string | undefined, reason: string): string {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    throw fail(400, "bad_request", reason);
  }
}

async function putWorkspaceFile(
  req: Request,
  store: ArtifactStore,
  principalId: string,
  workspaceId: string,
  filename: string,
): Promise<WorkspaceFileEntry> {
  const others = (await listWorkspaceFiles(store, principalId, workspaceId)).filter(
    (f) => f.filename !== filename,
  );
  if (others.length + 1 > MAX_LEASE_UPLOAD_FILES)
    throw fail(413, "payload_too_large", "workspace_quota_exceeded");
  const room = MAX_LEASE_UPLOAD_TOTAL_BYTES - others.reduce((sum, f) => sum + f.bytes, 0);
  const overLimit = room < MAX_UPLOAD_BYTES ? "workspace_quota_exceeded" : "upload_too_large";
  const cap = Math.max(0, Math.min(MAX_UPLOAD_BYTES, room));
  if (Number(req.headers.get("content-length") ?? Number.NaN) > cap)
    throw fail(413, "payload_too_large", overLimit);
  const body = await readCapped(req.body, cap);
  if (!body) throw fail(413, "payload_too_large", overLimit);
  const type = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const prefix = workspaceFilesPrefix(principalId, workspaceId);
  const meta = await store.put(workspaceFileKey(principalId, workspaceId, filename), body, {
    contentType: MIME_RE.test(type) ? type : OCTET,
  });
  return workspaceEntry(prefix, meta);
}

export const ArtifactHttp = {
  fileResponse,
  listAll,
  listWorkspaceFiles,
  /** Serves archived lease downloads (listing or single file), strictly scoped to `principalId`. */
  serveArchivedDownloads(
    store: ArtifactStore,
    principalId: string,
    leaseId: string,
    filename: string | undefined,
    requestId: string,
  ): Promise<Response> {
    return runHttp(requestId, async () => {
      const found = await store.get(leaseDownloadIndexKey(principalId, leaseId));
      const index = found
        ? (JSON.parse(new TextDecoder().decode(found.body)) as Partial<ArchivedDownloadsIndex>)
        : undefined;
      if (index?.leaseId !== leaseId || !Array.isArray(index.downloads)) {
        throw fail(404, "not_found", "lease_not_found");
      }
      const { downloads } = index;
      if (filename === undefined) return jsonResponse(200, { downloads, archived: true }, requestId);
      if (!isSafeBasename(filename)) throw fail(400, "bad_request", "invalid_filename");
      let entry = downloads.find((d) => d.filename === filename);
      if (!entry) {
        const named = downloads.filter((d) => d.suggestedFilename === filename);
        if (named.length > 1) throw fail(409, "bad_request", "download_ambiguous");
        entry = named[0];
      }
      if (!entry) throw fail(404, "not_found", "download_not_found");
      const object = await store.get(leaseDownloadFileKey(principalId, leaseId, entry.filename));
      if (!object) throw fail(404, "not_found", "download_not_found");
      return fileResponse(
        object.body as Uint8Array<ArrayBuffer>,
        { filename: entry.filename, bytes: object.body.byteLength },
        requestId,
      );
    });
  },
  /** Serves `/v1/workspaces/:id`, `/files`, and `/files/:filename` for an authenticated principal. */
  serveWorkspaceRoute(
    req: Request,
    path: string,
    store: ArtifactStore | undefined,
    principalId: string | undefined,
    requestId: string,
  ): Promise<Response> {
    return runHttp(requestId, async () => {
      const match = /^\/v1\/workspaces\/([^/]+)(\/files(?:\/([^/]+))?)?$/.exec(path);
      if (!match) throw fail(404, "not_found", "route_not_found");
      if (principalId === undefined) throw fail(401, "unauthorized", "invalid_api_key");
      if (!store) throw fail(400, "bad_request", "artifact_store_unavailable");
      const workspaceId = decodeSegment(match[1], "invalid_workspace_id");
      if (!isValidWorkspaceId(workspaceId)) throw fail(400, "bad_request", "invalid_workspace_id");
      if (match[2] === undefined) {
        if (req.method !== "DELETE") throw fail(404, "not_found", "route_not_found");
        const keys = (await listAll(store, workspaceFilesPrefix(principalId, workspaceId))).map((m) => m.key);
        for (const key of keys) await store.delete(key);
        return jsonResponse(
          200,
          { ok: true, deleted: true, workspaceId, deletedFiles: keys.length },
          requestId,
        );
      }
      if (match[3] === undefined) {
        if (req.method !== "GET") throw fail(404, "not_found", "route_not_found");
        const files = await listWorkspaceFiles(store, principalId, workspaceId);
        return jsonResponse(200, { workspaceId, files }, requestId);
      }
      const filename = decodeSegment(match[3], "invalid_filename");
      if (!isSafeBasename(filename)) throw fail(400, "bad_request", "invalid_filename");
      const key = workspaceFileKey(principalId, workspaceId, filename);
      if (req.method === "PUT") {
        try {
          return jsonResponse(
            201,
            await putWorkspaceFile(req, store, principalId, workspaceId, filename),
            requestId,
          );
        } catch (error) {
          await req.body
            ?.cancel("upload_refused")
            .catch((e: unknown) => log(`workspace: cancel failed: ${e}`));
          throw error;
        }
      }
      if (req.method === "GET") {
        const object = await store.get(key);
        if (!object) throw fail(404, "not_found", "workspace_file_not_found");
        return fileResponse(
          object.body as Uint8Array<ArrayBuffer>,
          {
            filename,
            bytes: object.body.byteLength,
            contentType: object.contentType ?? OCTET,
            etag: object.sha256 ?? object.etag,
          },
          requestId,
        );
      }
      if (req.method === "DELETE") {
        if (!(await store.head(key))) throw fail(404, "not_found", "workspace_file_not_found");
        await store.delete(key);
        return jsonResponse(200, { ok: true, deleted: true, filename }, requestId);
      }
      throw fail(404, "not_found", "route_not_found");
    });
  },
} as const;
