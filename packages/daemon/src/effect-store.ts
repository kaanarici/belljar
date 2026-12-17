// SPDX-License-Identifier: Apache-2.0
// ADR 03 record streams on local disk: one immutable file per revision at deployment/project/stream/{seq:012},
// published without replacement under a per-stream flock, with F_FULLFSYNC on Darwin before success.
import { dlopen, FFIType } from "bun:ffi";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const RECORD_SCHEMA = "belljar.record/1";
const INLINE_LIMIT = 4096;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const F_FULLFSYNC = 51;

export type EffectStoreErrorCode =
  | "storage_unavailable"
  | "barrier_failed"
  | "backend_unqualified"
  | "lock_timeout"
  | "stream_corrupt"
  | "invalid_transition";

export class EffectStoreError extends Error {
  constructor(
    readonly code: EffectStoreErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "EffectStoreError";
  }
}

export type RecordKind = "prepare" | "confirm" | "aborted_before_dispatch" | "settle";
export interface StreamRecord {
  schema: string;
  seq: number;
  pred: string;
  epoch: number;
  inc: number;
  writer: string;
  kind: RecordKind;
  prepare?: { key: string; arg: string; delegation: { owner: string; inc: number } };
  confirm?: { key: string; outcome: string };
  ref?: { key: string };
  settle?: { key: string; applied: boolean };
  blob?: { digest: string; size: number };
  payload: string;
}

export type StepState = "pending" | "confirmed" | "aborted" | "settled";
export interface StepView {
  key: string;
  arg: string;
  state: StepState;
  preparedSeq: number;
  owner: string;
  inc: number;
  closedSeq?: number;
  receipt?: unknown;
  deliveries?: number;
  applied?: boolean;
  proof?: string;
  reason?: string;
}

/** One storage barrier per file or directory; any failure blocks durable mode. */
export interface Barrier {
  readonly name: string;
  sync(fd: number, path: string): void;
}

export type SyncTrace = (event: { op: string; path: string; ok: boolean; atMs: number }) => void;

let fcntlFn: ((fd: number, cmd: number) => number) | undefined;
let flockFn: ((fd: number, op: number) => number) | undefined;
function libc() {
  if (fcntlFn && flockFn) return { fcntl: fcntlFn, flock: flockFn };
  const lib = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
  // F_FULLFSYNC takes no third argument, so the non-variadic binding is safe.
  const h = dlopen(lib, {
    fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  fcntlFn = (fd, cmd) => h.symbols.fcntl(fd, cmd);
  flockFn = (fd, op) => h.symbols.flock(fd, op);
  return { fcntl: fcntlFn, flock: flockFn };
}

const nowMs = () => performance.timeOrigin + performance.now();

/** Darwin: fsync plus F_FULLFSYNC; Linux: fsync. Every other platform is unqualified. */
export function systemBarrier(trace?: SyncTrace, failInjected = false): Barrier {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    throw new EffectStoreError("backend_unqualified", `no qualified storage barrier on ${platform}`);
  }
  return {
    name: platform === "darwin" ? "darwin-f_fullfsync" : "linux-fsync",
    sync(fd, path) {
      let ok = false;
      try {
        if (failInjected) throw new Error("injected barrier failure");
        fsyncSync(fd);
        if (platform === "darwin" && libc().fcntl(fd, F_FULLFSYNC) !== 0)
          throw new Error("F_FULLFSYNC failed");
        ok = true;
      } catch (error) {
        throw new EffectStoreError("barrier_failed", `${path}: ${(error as Error).message}`);
      } finally {
        trace?.({ op: platform === "darwin" ? "f_fullfsync" : "fsync", path, ok, atMs: nowMs() });
      }
    },
  };
}

export const digestOf = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const slotName = (seq: number) => String(seq).padStart(12, "0");
const SLOT_RE = /^\d{12}$/;
const safeSegment = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96) || "_";

function storageError(error: unknown, what: string): EffectStoreError {
  if (error instanceof EffectStoreError) return error;
  const code = (error as NodeJS.ErrnoException).code ?? "EIO";
  return new EffectStoreError("storage_unavailable", `${what}: ${code}`);
}

export interface EffectStoreOptions {
  root: string;
  deployment?: string;
  barrier?: Barrier;
  trace?: SyncTrace;
  lockTimeoutMs?: number;
}

/** Opens the deployment key and every stream under one root; streams share nothing else. */
export class EffectStore {
  readonly root: string;
  readonly deployment: string;
  readonly barrier: Barrier;
  readonly lockTimeoutMs: number;
  #key: Buffer | undefined;
  readonly #streams = new Map<string, EffectStream>();

  constructor(options: EffectStoreOptions) {
    this.root = options.root;
    this.deployment = safeSegment(options.deployment ?? "local");
    const failInjected = (process.env.BELLJAR_TEST_FAILPOINTS ?? "").split(",").includes("barrier_error");
    this.barrier = options.barrier ?? systemBarrier(options.trace, failInjected);
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  }

  /** Writes a new file without replacing any existing one, then syncs it and its directory. */
  publishFile(dir: string, name: string, bytes: Uint8Array): "published" | "exists" {
    const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    let fd = -1;
    try {
      fd = openSync(tmp, "wx", 0o600);
      writeSync(fd, bytes);
      this.barrier.sync(fd, tmp);
    } catch (error) {
      throw storageError(error, `stage ${name}`);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    try {
      linkSync(tmp, join(dir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw storageError(error, `publish ${name}`);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.syncDir(dir);
    return "published";
  }

  syncDir(dir: string): void {
    let fd = -1;
    try {
      fd = openSync(dir, "r");
      this.barrier.sync(fd, dir);
    } catch (error) {
      throw storageError(error, `sync ${dir}`);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  /** Creates `dir` and syncs the parent of every directory it created, so new entries are durable. */
  ensureDir(dir: string): void {
    let first: string | undefined;
    try {
      first = mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw storageError(error, `mkdir ${dir}`);
    }
    if (first === undefined) return;
    for (let d = dir; ; d = dirname(d)) {
      this.syncDir(dirname(d));
      if (d === first || dirname(d) === d) return;
    }
  }

  key(): Buffer {
    if (this.#key) return this.#key;
    this.ensureDir(this.root);
    const path = join(this.root, "payload.key");
    try {
      this.#key = readFileSync(path);
    } catch {
      this.publishFile(this.root, "payload.key", randomBytes(32));
      this.#key = readFileSync(path);
    }
    if (this.#key.length !== 32) throw new EffectStoreError("stream_corrupt", "payload key has wrong length");
    return this.#key;
  }

  stream(project: string, stream: string): EffectStream {
    const id = `${safeSegment(project)}/${safeSegment(stream)}`;
    let s = this.#streams.get(id);
    if (!s) {
      s = new EffectStream(
        this,
        join(this.root, this.deployment, id),
        join(this.root, this.deployment, safeSegment(project), "blobs"),
      );
      this.#streams.set(id, s);
    }
    return s;
  }
}

export interface AppendContext {
  writer: string;
  inc: number;
  epoch?: number;
}

export class EffectStream {
  #seq = 0;
  #digest = "genesis";
  #opened = false;
  readonly #steps = new Map<string, StepView>();

  constructor(
    readonly store: EffectStore,
    readonly dir: string,
    readonly blobDir: string,
  ) {}

  get tip(): number {
    return this.#seq;
  }

  /** Reads every new contiguous verified record; a gap or a bad record stops the stream fail-closed. */
  refresh(): ReadonlyMap<string, StepView> {
    if (!this.#opened) {
      let names: string[] = [];
      try {
        names = readdirSync(this.dir).filter((n) => SLOT_RE.test(n));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw storageError(error, "list stream");
      }
      this.#opened = true;
      this.#readFrom();
      if (names.length > this.#seq) {
        throw new EffectStoreError(
          "stream_corrupt",
          `${this.dir}: ${names.length} records but contiguous tip ${this.#seq}`,
        );
      }
      return this.#steps;
    }
    this.#readFrom();
    return this.#steps;
  }

  #readFrom(): void {
    for (;;) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(join(this.dir, slotName(this.#seq + 1)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw storageError(error, "read record");
      }
      this.#apply(this.#verify(bytes), bytes);
    }
  }

  #verify(bytes: Buffer): StreamRecord {
    const seq = this.#seq + 1;
    let rec: StreamRecord;
    try {
      rec = JSON.parse(bytes.toString("utf8")) as StreamRecord;
    } catch {
      throw new EffectStoreError("stream_corrupt", `${this.dir}/${slotName(seq)} is not JSON`);
    }
    if (rec.schema !== RECORD_SCHEMA || rec.seq !== seq || rec.pred !== this.#digest) {
      throw new EffectStoreError("stream_corrupt", `${this.dir}/${slotName(seq)} breaks the chain`);
    }
    return rec;
  }

  #payload(rec: StreamRecord): Record<string, unknown> {
    let sealed = Buffer.from(rec.payload, "base64");
    if (rec.blob) {
      sealed = readFileSync(join(this.blobDir, rec.blob.digest));
      if (digestOf(sealed) !== rec.blob.digest)
        throw new EffectStoreError("stream_corrupt", "blob digest mismatch");
    }
    try {
      const iv = sealed.subarray(0, 12);
      const tag = sealed.subarray(sealed.length - 16);
      const d = createDecipheriv("aes-256-gcm", this.store.key(), iv);
      d.setAAD(Buffer.from(`${rec.seq}|${rec.pred}|${rec.epoch}`));
      d.setAuthTag(tag);
      const plain = Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
      return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new EffectStoreError(
        "stream_corrupt",
        `${this.dir}/${slotName(rec.seq)} payload fails authentication`,
      );
    }
  }

  #apply(rec: StreamRecord, bytes: Uint8Array): void {
    const payload = this.#payload(rec);
    this.#seq = rec.seq;
    this.#digest = digestOf(bytes);
    if (rec.kind === "prepare" && rec.prepare) {
      const { key, arg, delegation } = rec.prepare;
      this.#steps.set(key, {
        key,
        arg,
        state: "pending",
        preparedSeq: rec.seq,
        owner: delegation.owner,
        inc: delegation.inc,
      });
      return;
    }
    const key = rec.confirm?.key ?? rec.settle?.key ?? rec.ref?.key;
    const step = key === undefined ? undefined : this.#steps.get(key);
    if (step?.state !== "pending") {
      throw new EffectStoreError("stream_corrupt", `${rec.kind} at ${rec.seq} has no pending step`);
    }
    step.closedSeq = rec.seq;
    if (rec.kind === "confirm") {
      step.state = "confirmed";
      step.receipt = payload.receipt;
      if (typeof payload.deliveries === "number") step.deliveries = payload.deliveries;
    } else if (rec.kind === "aborted_before_dispatch") {
      step.state = "aborted";
      step.reason = String(payload.reason ?? "");
    } else {
      step.state = "settled";
      step.applied = rec.settle?.applied === true;
      step.proof = String(payload.proof ?? "");
    }
  }

  pending(): StepView | undefined {
    for (const s of this.#steps.values()) if (s.state === "pending") return s;
    return undefined;
  }

  /** Holds the per-stream flock across refresh, validation, publication and sync. */
  async withLock<T>(fn: () => T): Promise<T> {
    this.store.ensureDir(this.dir);
    let fd: number;
    try {
      fd = openSync(join(this.dir, ".lock"), "a", 0o600);
    } catch (error) {
      throw storageError(error, "open stream lock");
    }
    const { flock } = libc();
    const deadline = Date.now() + this.store.lockTimeoutMs;
    try {
      while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        if (Date.now() > deadline) throw new EffectStoreError("lock_timeout", this.dir);
        await Bun.sleep(2);
      }
      try {
        return fn();
      } finally {
        flock(fd, LOCK_UN);
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Validates under lock and publishes exactly one record; a lost race re-reads and re-validates. */
  append(
    ctx: AppendContext,
    validate: (
      steps: ReadonlyMap<string, StepView>,
    ) => Omit<StreamRecord, "schema" | "seq" | "pred" | "epoch" | "inc" | "writer" | "payload">,
    payload: Record<string, unknown>,
  ): Promise<StepView> {
    return this.withLock(() => {
      for (;;) {
        const body = validate(this.refresh());
        const seq = this.#seq + 1;
        const head = {
          seq,
          pred: this.#digest,
          epoch: ctx.epoch ?? 1,
          inc: ctx.inc,
          writer: ctx.writer,
          ...body,
        };
        const bytes = this.#encode(head, payload);
        if (this.store.publishFile(this.dir, slotName(seq), bytes) === "exists") continue;
        this.#apply(JSON.parse(Buffer.from(bytes).toString("utf8")) as StreamRecord, bytes);
        const key = body.prepare?.key ?? body.confirm?.key ?? body.settle?.key ?? body.ref?.key ?? "";
        const view = this.#steps.get(key);
        if (!view) throw new EffectStoreError("stream_corrupt", "published record lost its step");
        return { ...view };
      }
    });
  }

  #encode(head: Omit<StreamRecord, "schema" | "payload">, payload: Record<string, unknown>): Uint8Array {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.store.key(), iv);
    c.setAAD(Buffer.from(`${head.seq}|${head.pred}|${head.epoch}`));
    const sealed = Buffer.concat([iv, c.update(JSON.stringify(payload)), c.final(), c.getAuthTag()]);
    const inline = Buffer.from(
      JSON.stringify({ schema: RECORD_SCHEMA, ...head, payload: sealed.toString("base64") }),
    );
    if (inline.length <= INLINE_LIMIT) return inline;
    // Upload and verify the larger encrypted blob before referencing it.
    const digest = digestOf(sealed);
    this.store.ensureDir(this.blobDir);
    this.store.publishFile(this.blobDir, digest, sealed);
    if (digestOf(readFileSync(join(this.blobDir, digest))) !== digest) {
      throw new EffectStoreError("storage_unavailable", "blob verification failed");
    }
    return Buffer.from(
      JSON.stringify({ schema: RECORD_SCHEMA, ...head, blob: { digest, size: sealed.length }, payload: "" }),
    );
  }
}

/** Appends one JSON line per barrier to `BELLJAR_EFFECT_TRACE` so a harness can order syncs against effects. */
export function envSyncTrace(): SyncTrace | undefined {
  const path = process.env.BELLJAR_EFFECT_TRACE?.trim();
  if (!path) return undefined;
  return (event) => appendFileSync(path, `${JSON.stringify({ pid: process.pid, ...event })}\n`);
}

/** `BELLJAR_EFFECTS_DIR`, else `$BELLJAR_HOME/effects`, else `~/.belljar/effects`. */
export function resolveEffectsDir(): string {
  const explicit = process.env.BELLJAR_EFFECTS_DIR?.trim();
  if (explicit) return explicit;
  return join(process.env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar"), "effects");
}
