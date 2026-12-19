// SPDX-License-Identifier: Apache-2.0
// ADR 03 record streams on local disk: one immutable file per revision at streams/<sha256(tuple)>/{seq:012},
// published without replacement under a per-stream flock, with F_FULLFSYNC on Darwin before success.
// The directory name is a digest of the full (deployment, project, stream) tuple and `stream.json` stores
// the tuple itself, so distinct principals or runs never share a stream and every directory maps back.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync,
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
import {
  type Barrier,
  EffectStoreError,
  LOCK_EX,
  LOCK_NB,
  LOCK_UN,
  libc,
  type SyncTrace,
  systemBarrier,
} from "./effect-disk.ts";

export { type Barrier, EffectStoreError, type EffectStoreErrorCode, envSyncTrace } from "./effect-disk.ts";

export const RECORD_SCHEMA = "belljar.record/1";
const INLINE_LIMIT = 4096;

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

export const digestOf = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const slotName = (seq: number) => String(seq).padStart(12, "0");
const SLOT_RE = /^\d{12}$/;
const TUPLE_FILE = "stream.json";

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
    this.deployment = options.deployment ?? "local";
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
    const tuple = JSON.stringify({ deployment: this.deployment, project, stream });
    const id = digestOf(tuple);
    let s = this.#streams.get(id);
    if (!s) {
      s = new EffectStream(this, join(this.root, "streams", id), tuple);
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
  #tupleChecked = false;
  readonly #steps = new Map<string, StepView>();
  readonly blobDir: string;

  constructor(
    readonly store: EffectStore,
    readonly dir: string,
    /** Canonical `{deployment, project, stream}` JSON this directory belongs to. */
    readonly tuple: string,
  ) {
    this.blobDir = join(dir, "blobs");
  }

  /** Fails closed when the tuple file is missing or names another tuple; `create` publishes it on first write. */
  #checkTuple(create: boolean): void {
    if (this.#tupleChecked) return;
    const path = join(this.dir, TUPLE_FILE);
    let stored: string;
    try {
      stored = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw storageError(error, "read stream tuple");
      if (!create) throw new EffectStoreError("stream_corrupt", `${this.dir} has no ${TUPLE_FILE}`);
      this.store.publishFile(this.dir, TUPLE_FILE, Buffer.from(this.tuple));
      stored = readFileSync(path, "utf8");
    }
    if (stored !== this.tuple)
      throw new EffectStoreError("stream_corrupt", `${this.dir} belongs to ${stored}`);
    this.#tupleChecked = true;
  }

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
      if (names.length > 0) this.#checkTuple(false);
      this.#readFrom();
      if (names.length > this.#seq) {
        throw new EffectStoreError(
          "stream_corrupt",
          `${this.dir}: ${names.length} records but contiguous tip ${this.#seq}`,
        );
      }
      this.#opened = true;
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
    if (rec.schema !== RECORD_SCHEMA || rec.seq !== this.#seq + 1 || rec.pred !== this.#digest) {
      throw new EffectStoreError("stream_corrupt", `${this.dir}/${slotName(this.#seq + 1)} breaks the chain`);
    }
    const payload = this.#payload(rec);
    const nextDigest = digestOf(bytes);
    if (rec.kind === "prepare") {
      if (
        !rec.prepare ||
        typeof rec.prepare.key !== "string" ||
        typeof rec.prepare.arg !== "string" ||
        !rec.prepare.delegation ||
        typeof rec.prepare.delegation.owner !== "string" ||
        typeof rec.prepare.delegation.inc !== "number"
      ) {
        throw new EffectStoreError("stream_corrupt", `prepare at ${rec.seq} has invalid prepare body`);
      }
      const { key, arg, delegation } = rec.prepare;
      this.#steps.set(key, {
        key,
        arg,
        state: "pending",
        preparedSeq: rec.seq,
        owner: delegation.owner,
        inc: delegation.inc,
      });
      this.#seq = rec.seq;
      this.#digest = nextDigest;
      return;
    }
    let key: string | undefined;
    if (rec.kind === "confirm") key = rec.confirm?.key;
    else if (rec.kind === "aborted_before_dispatch") key = rec.ref?.key;
    else if (rec.kind === "settle") key = rec.settle?.key;
    else {
      throw new EffectStoreError("stream_corrupt", `unknown record kind "${String(rec.kind)}" at ${rec.seq}`);
    }
    const step = typeof key === "string" ? this.#steps.get(key) : undefined;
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
    this.#seq = rec.seq;
    this.#digest = nextDigest;
  }

  pending(): StepView | undefined {
    for (const s of this.#steps.values()) if (s.state === "pending") return s;
    return undefined;
  }

  /**
   * Marks this stream's act as executing until the returned release runs or the process dies.
   * Returns undefined when another act, in this or another process, holds it.
   */
  tryClaimInFlight(): (() => void) | undefined {
    this.store.ensureDir(this.dir);
    let fd: number;
    try {
      fd = openSync(join(this.dir, ".inflight"), "a", 0o600);
    } catch (error) {
      throw storageError(error, "open in-flight lock");
    }
    const { flock } = libc();
    if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      closeSync(fd);
      return undefined;
    }
    return () => {
      flock(fd, LOCK_UN);
      closeSync(fd);
    };
  }

  /** True while some act (in this or another process) holds the stream's in-flight claim. */
  isInFlight(): boolean {
    const release = this.tryClaimInFlight();
    release?.();
    return release === undefined;
  }

  /** Holds the per-stream flock across refresh, validation, publication and sync. */
  async withLock<T>(fn: () => T): Promise<T> {
    this.store.ensureDir(this.dir);
    this.#checkTuple(true);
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

/** `BELLJAR_EFFECTS_DIR`, else `$BELLJAR_HOME/effects`, else `~/.belljar/effects`. */
export function resolveEffectsDir(): string {
  const explicit = process.env.BELLJAR_EFFECTS_DIR?.trim();
  if (explicit) return explicit;
  return join(process.env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar"), "effects");
}
