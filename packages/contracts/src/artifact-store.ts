// SPDX-License-Identifier: Apache-2.0
// One artifact store for profiles, post-close downloads and workspaces: memory, local disk or BYO S3.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { debuglog } from "node:util";
import {
  type ArtifactListOptions,
  type ArtifactListResult,
  type ArtifactMeta,
  type ArtifactObject,
  type ArtifactPutOptions,
  type ArtifactStore,
  ArtifactStoreError,
  checkPreconditions,
  contentMeta,
  normalizeArtifactKey,
  normalizeArtifactPrefix,
  pageKeys,
  RESERVED_SUFFIXES,
  validatePutOptions,
} from "./artifact-types.ts";
import { S3ArtifactStore, type S3ArtifactStoreOptions } from "./s3-artifact-store.ts";
import { sha256Hex } from "./s3-sigv4.ts";

const log = debuglog("belljar");

/** Process-local store for tests and single-process embedding; copies bodies in and out. */
export class MemoryArtifactStore implements ArtifactStore {
  readonly kind = "memory" as const;
  readonly #objects = new Map<string, ArtifactObject>();

  async get(key: string): Promise<ArtifactObject | null> {
    const found = this.#objects.get(normalizeArtifactKey(key));
    return found ? { ...found, body: found.body.slice() } : null;
  }
  async head(key: string): Promise<ArtifactMeta | null> {
    const found = this.#objects.get(normalizeArtifactKey(key));
    if (!found) return null;
    const { body: _body, ...meta } = found;
    return meta;
  }
  async put(key: string, body: Uint8Array, options: ArtifactPutOptions = {}): Promise<ArtifactMeta> {
    const k = normalizeArtifactKey(key);
    validatePutOptions(options);
    checkPreconditions(k, this.#objects.get(k)?.etag, options);
    const meta = contentMeta(k, body, options);
    this.#objects.set(k, { ...meta, body: body.slice() });
    return meta;
  }
  async delete(key: string): Promise<boolean> {
    return this.#objects.delete(normalizeArtifactKey(key));
  }
  async list(prefix: string, options: ArtifactListOptions = {}): Promise<ArtifactListResult> {
    const p = normalizeArtifactPrefix(prefix);
    const { page, nextCursor } = pageKeys(
      [...this.#objects.keys()].filter((k) => k.startsWith(p)),
      options,
    );
    const items = (await Promise.all(page.map((k) => this.head(k)))).filter((m) => m !== null);
    return nextCursor === undefined ? { items } : { items, nextCursor };
  }
}

const META_SUFFIX = ".belljar-meta.json";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

const isErrno = (error: unknown, code: string) =>
  error instanceof Error && (error as NodeJS.ErrnoException).code === code;

/** Files under `rootDir` (0700) with a JSON sidecar per object, atomic writes and a per-key lockfile for CAS. */
export class LocalArtifactStore implements ArtifactStore {
  readonly kind = "local" as const;
  readonly #root: string;

  constructor(rootDir: string) {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    chmodSync(rootDir, 0o700);
    this.#root = realpathSync(rootDir);
  }

  /** Real path for `key`, refusing anything (symlinks included) that resolves outside the root. */
  #path(key: string, create: boolean): string | null {
    const target = join(this.#root, ...normalizeArtifactKey(key).split("/"));
    const parent = dirname(target);
    if (create) mkdirSync(parent, { recursive: true, mode: 0o700 });
    let realParent: string;
    try {
      realParent = realpathSync(parent);
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
      throw error;
    }
    const rel = relative(this.#root, realParent);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new ArtifactStoreError("key_escapes_root");
    return join(realParent, basename(target));
  }

  async #readMeta(file: string): Promise<ArtifactMeta | null> {
    let text: string;
    try {
      if (!lstatSync(file).isFile()) return null;
      const handle = await open(`${file}${META_SUFFIX}`, constants.O_RDONLY | constants.O_NOFOLLOW);
      text = await handle.readFile("utf8").finally(() => handle.close());
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
      throw error;
    }
    try {
      return JSON.parse(text) as ArtifactMeta;
    } catch (error) {
      throw new ArtifactStoreError("corrupt_metadata", undefined, { cause: error });
    }
  }

  async #lock(file: string): Promise<() => void> {
    const lock = `${file}.belljar-lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        let ownerStat: { dev: number; ino: number };
        try {
          await handle.writeFile(String(process.pid), "utf8");
          const st = await handle.stat();
          ownerStat = { dev: st.dev, ino: st.ino };
        } finally {
          await handle.close();
        }
        return () => {
          const cur = lstatSync(lock, { throwIfNoEntry: false });
          if (cur && cur.dev === ownerStat.dev && cur.ino === ownerStat.ino) {
            rmSync(lock, { force: true });
          }
        };
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
      const st = lstatSync(lock, { throwIfNoEntry: false });
      const heldMs = st ? Date.now() - st.mtimeMs : 0;
      if (st && heldMs > LOCK_STALE_MS) {
        // Rename stale lock aside atomically so two waiters can never unlink a newly acquired live lock.
        const stale = `${lock}.${randomUUID()}.belljar-tmp`;
        try {
          const recheck = lstatSync(lock, { throwIfNoEntry: false });
          if (recheck && recheck.dev === st.dev && recheck.ino === st.ino && recheck.mtimeMs === st.mtimeMs) {
            renameSync(lock, stale);
            rmSync(stale, { force: true });
            log(`artifact-store: removed stale lock ${lock}`);
          }
        } catch (error) {
          if (!isErrno(error, "ENOENT")) log(`artifact-store: stale lock cleanup raced: ${String(error)}`);
          rmSync(stale, { force: true });
        }
      } else if (Date.now() > deadline) {
        throw new ArtifactStoreError("lock_timeout", undefined, { retryable: true });
      }
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 10));
    }
  }

  async #writeAtomic(file: string, data: Uint8Array | string): Promise<void> {
    const temp = `${file}.${randomUUID()}.belljar-tmp`;
    try {
      await writeFile(temp, data, { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async get(key: string): Promise<ArtifactObject | null> {
    const file = this.#path(key, false);
    if (file === null) return null;
    const release = await this.#lock(file);
    try {
      const meta = await this.#readMeta(file);
      if (meta === null) return null;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const body = new Uint8Array(await handle.readFile().finally(() => handle.close()));
      if (sha256Hex(body) !== meta.sha256) throw new ArtifactStoreError("integrity_mismatch");
      return { ...meta, body };
    } finally {
      release();
    }
  }
  async head(key: string): Promise<ArtifactMeta | null> {
    const file = this.#path(key, false);
    if (file === null) return null;
    const release = await this.#lock(file);
    try {
      return await this.#readMeta(file);
    } finally {
      release();
    }
  }
  async put(key: string, body: Uint8Array, options: ArtifactPutOptions = {}): Promise<ArtifactMeta> {
    const k = normalizeArtifactKey(key);
    validatePutOptions(options);
    const file = this.#path(k, true);
    if (file === null) throw new ArtifactStoreError("key_parent_missing");
    const release = await this.#lock(file);
    try {
      checkPreconditions(k, (await this.#readMeta(file))?.etag, options);
      const meta = contentMeta(k, body, options);
      await this.#writeAtomic(file, body);
      await this.#writeAtomic(`${file}${META_SUFFIX}`, JSON.stringify(meta));
      return meta;
    } finally {
      release();
    }
  }
  async delete(key: string): Promise<boolean> {
    const file = this.#path(key, false);
    if (file === null) return false;
    const release = await this.#lock(file);
    try {
      const existed = (await this.#readMeta(file)) !== null;
      await rm(file, { force: true });
      await rm(`${file}${META_SUFFIX}`, { force: true });
      return existed;
    } finally {
      release();
    }
  }
  async list(prefix: string, options: ArtifactListOptions = {}): Promise<ArtifactListResult> {
    const p = normalizeArtifactPrefix(prefix);
    const dirKey = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const probe = dirKey === "" ? join(this.#root, "x") : this.#path(`${dirKey}/x`, false);
    const keys: string[] = [];
    if (probe !== null) this.#walk(dirname(probe), keys);
    const { page, nextCursor } = pageKeys(
      keys.filter((k) => k.startsWith(p)),
      options,
    );
    const items = (await Promise.all(page.map((k) => this.head(k)))).filter((m) => m !== null);
    return nextCursor === undefined ? { items } : { items, nextCursor };
  }

  #walk(dir: string, out: string[]): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return;
      throw error;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) this.#walk(full, out);
      else if (entry.isFile() && !RESERVED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        out.push(relative(this.#root, full).split(sep).join("/"));
      }
    }
  }
}

export type ArtifactStoreConfig =
  | { readonly kind: "memory" }
  | { readonly kind: "local"; readonly rootDir: string }
  | ({ readonly kind: "s3" } & S3ArtifactStoreOptions);

export function createArtifactStore(config: ArtifactStoreConfig): ArtifactStore {
  switch (config.kind) {
    case "memory":
      return new MemoryArtifactStore();
    case "local":
      return new LocalArtifactStore(config.rootDir);
    case "s3":
      return new S3ArtifactStore(config);
  }
}
