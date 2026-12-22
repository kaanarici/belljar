// SPDX-License-Identifier: Apache-2.0
// Files that outlive a session: downloads, traces, workspaces, profiles and extensions. One artifact is one
// file or S3 object: a line of JSON about it, then its bytes.
import { createHash, randomUUID } from "node:crypto";
import { appendFile, link, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { isLoopbackHost } from "./ip.ts";

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

export interface Artifact {
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly updatedAtMs: number;
  readonly contentType?: string;
  /** Whatever its writer wants listed with it. */
  readonly about?: unknown;
}
export type ArtifactWithBody = Artifact & { readonly body: Uint8Array<ArrayBuffer> };

interface Files {
  /** The first `maxBytes`, or all; undefined when there is no such key. */
  read(key: string, maxBytes?: number): Promise<Uint8Array<ArrayBuffer> | undefined>;
  /** False, writing nothing, when `isNew` and the key exists. */
  write(key: string, parts: readonly [Uint8Array, Uint8Array], isNew: boolean): Promise<boolean>;
  remove(key: string): Promise<void>;
  /** Every key under a prefix ending in `/`. */
  keys(prefix: string): Promise<string[]>;
}

const NEWLINE = 10;
/** Longer than any JSON line. */
const HEAD_BYTES = 64 * 1024;

export class ArtifactStore {
  constructor(
    readonly kind: "local" | "s3",
    private readonly files: Files,
  ) {}

  async get(key: string): Promise<ArtifactWithBody | undefined> {
    const data = await this.files.read(key);
    if (!data) return undefined;
    const end = data.indexOf(NEWLINE);
    const artifact: Artifact = JSON.parse(Buffer.from(data.subarray(0, end)).toString());
    const body = data.subarray(end + 1);
    if (sha256Hex(body) !== artifact.sha256) throw new Error(`artifact ${key} is damaged`);
    return { ...artifact, body };
  }

  /** Undefined when `isNew` and the key was already there; that artifact stays as it was. */
  async put(
    key: string,
    body: Uint8Array,
    { isNew = false, ...more }: Pick<Artifact, "contentType" | "about"> & { isNew?: boolean } = {},
  ): Promise<Artifact | undefined> {
    const artifact = {
      key,
      bytes: body.byteLength,
      sha256: sha256Hex(body),
      updatedAtMs: Date.now(),
      ...more,
    };
    const isWritten = await this.files.write(
      key,
      [Buffer.from(`${JSON.stringify(artifact)}\n`), body],
      isNew,
    );
    return isWritten ? artifact : undefined;
  }

  async delete(key: string): Promise<boolean> {
    if (!(await this.files.read(key, 1))) return false;
    await this.files.remove(key);
    return true;
  }

  /** Everything under a prefix ending in `/`, by key. */
  async list(prefix: string): Promise<Artifact[]> {
    const keys = (await this.files.keys(prefix)).sort();
    const found: Artifact[] = [];
    while (keys.length) {
      const heads = await Promise.all(keys.splice(0, 8).map((key) => this.files.read(key, HEAD_BYTES)));
      for (const head of heads)
        if (head) found.push(JSON.parse(Buffer.from(head.subarray(0, head.indexOf(NEWLINE))).toString()));
    }
    return found;
  }
}

const hasCode = (error: unknown, ...codes: string[]) =>
  codes.includes((error as { code?: string }).code ?? "");

/** Artifacts in a folder only its owner can read. */
export function localArtifacts(root: string): ArtifactStore {
  const pathOf = (key: string) => join(root, ...key.split("/"));
  return new ArtifactStore("local", {
    async read(key, maxBytes) {
      try {
        await using file = await open(pathOf(key));
        const { size } = await file.stat();
        const { buffer } = await file.read(new Uint8Array(Math.min(size, maxBytes ?? size)));
        return buffer;
      } catch (error) {
        if (hasCode(error, "ENOENT", "ENOTDIR")) return undefined;
        throw error;
      }
    },
    async write(key, parts, isNew) {
      const path = pathOf(key);
      const draft = join(dirname(path), `.${randomUUID()}`);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      try {
        await writeFile(draft, parts[0], { mode: 0o600, flag: "wx" });
        await appendFile(draft, parts[1]);
        await (isNew ? link(draft, path) : rename(draft, path));
        return true;
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        throw error;
      } finally {
        await rm(draft, { force: true });
      }
    },
    remove: (key) => rm(pathOf(key), { force: true }),
    async keys(prefix) {
      try {
        const entries = await readdir(pathOf(prefix), { recursive: true, withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
          .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
      } catch (error) {
        if (hasCode(error, "ENOENT", "ENOTDIR")) return [];
        throw error;
      }
    },
  });
}

export interface S3ArtifactOptions {
  readonly bucket: string;
  readonly region?: string;
  /** R2, MinIO or another S3-compatible origin. */
  readonly endpoint?: string;
  readonly prefix?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/** Artifacts in S3, R2 or MinIO, through Bun's own client. */
export function s3Artifacts({ prefix = "", ...options }: S3ArtifactOptions): ArtifactStore {
  const endpoint = options.endpoint && new URL(options.endpoint);
  if (endpoint && endpoint.protocol !== "https:" && !isLoopbackHost(endpoint.hostname))
    throw new Error("the S3 endpoint must use https");
  const s3 = new Bun.S3Client(options);
  const at = (key: string) => `${prefix}${key}`;
  return new ArtifactStore("s3", {
    async read(key, maxBytes) {
      const file = s3.file(at(key));
      try {
        return await (maxBytes ? file.slice(0, maxBytes) : file).bytes();
      } catch (error) {
        if (hasCode(error, "NoSuchKey")) return undefined;
        throw error;
      }
    },
    async write(key, parts, isNew) {
      const body = new Blob(parts as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>]);
      if (!isNew) {
        await s3.write(at(key), body);
        return true;
      }
      // Bun's client cannot send a condition, but a signed URL takes one.
      const url = s3.presign(at(key), { method: "PUT", expiresIn: 300 });
      const { ok, status } = await fetch(url, { method: "PUT", headers: { "if-none-match": "*" }, body });
      if (!ok && status !== 409 && status !== 412) throw new Error(`S3 refused a write (HTTP ${status})`);
      return ok;
    },
    remove: (key) => s3.delete(at(key)),
    async keys(under) {
      const keys: string[] = [];
      let continuationToken: string | undefined;
      do {
        const page = await s3.list({ prefix: at(under), continuationToken });
        keys.push(...(page.contents ?? []).map((object) => object.key.slice(prefix.length)));
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (continuationToken);
      return keys;
    },
  });
}

/** One path segment, never `.` or `..`. */
const part = (name: string) =>
  encodeURIComponent(name).replace(/^\.+$/, (dots) => dots.replaceAll(".", "%2E"));
/** Tenants are hashed, so bucket paths do not name them. */
const tenant = (principalId: string) => sha256Hex(principalId).slice(0, 32);

/** What a closed lease leaves behind. */
export type LeaseArchive = "downloads" | "traces";
export const artifactKeys = {
  workspace: (principalId: string, workspaceId: string) =>
    `workspaces/${tenant(principalId)}/${part(workspaceId)}/`,
  extensions: (principalId: string) => `extensions/${tenant(principalId)}/`,
  archive: (principalId: string, leaseId: string, kind: LeaseArchive) =>
    `leases/${tenant(principalId)}/${part(leaseId)}/${kind}/`,
  /** Versions of a profile, by the store's key for it: tenant, colon, name. */
  profile: (key: string) => `profiles/${key.slice(0, 32)}/${part(key.slice(33))}/`,
  in: (prefix: string, name: string) => `${prefix}${part(name)}`,
};
