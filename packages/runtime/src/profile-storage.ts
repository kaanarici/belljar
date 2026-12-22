// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { debuglog } from "node:util";
import type { EncryptedProfileRecord } from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { HOST_ID, isProcessAlive, wasRunningAt } from "@belljar/engine";

export type ProfileAuthErrorReason =
  | "invalid_key"
  | "unknown_key_id"
  | "aad_or_tag_mismatch"
  | "tenant_mismatch"
  | "profile_expired"
  | "profile_revoked"
  | "invalid_ciphertext";

export class ProfileAuthError extends BelljarError {
  readonly code = "PROFILE_AUTH_FAILED";
  readonly reason: ProfileAuthErrorReason;
  readonly profileId: string;

  constructor(reason: ProfileAuthErrorReason, profileId: string, detail?: string) {
    super(
      detail
        ? `Encrypted profile auth failed (${reason}) for profile ${profileId}: ${detail}`
        : `Encrypted profile auth failed (${reason}) for profile ${profileId}`,
    );
    this.name = "ProfileAuthError";
    this.reason = reason;
    this.profileId = profileId;
  }
}

export class ProfileVersionConflictError extends BelljarError {
  readonly code = "PROFILE_VERSION_CONFLICT";
  readonly principalId: string;
  readonly profileId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(principalId: string, profileId: string, expectedVersion: number, actualVersion: number) {
    super(
      `Profile version conflict for ${principalId}/${profileId}: expected version ${expectedVersion}, actual version ${actualVersion}`,
    );
    this.name = "ProfileVersionConflictError";
    this.principalId = principalId;
    this.profileId = profileId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export type ProfileStoreErrorReason =
  | "other_server"
  | "folder_missing"
  | "key_missing"
  | "key_damaged"
  | "key_wrong"
  | "login_damaged"
  | "storage_failed"
  | "busy";

/** What was asked would not sign anyone in. The message is for whoever asked. */
export class ProfileRefusedError extends BelljarError {
  readonly code = "PROFILE_REFUSED";
  readonly reason: "invalid_origin" | "no_page" | "empty";

  constructor(reason: ProfileRefusedError["reason"], detail: string) {
    super(detail);
    this.name = "ProfileRefusedError";
    this.reason = reason;
  }
}

/** The host's folder of saved logins, or its key, cannot be used. The message is for whoever runs the host. */
export class ProfileStoreError extends BelljarError {
  readonly code = "PROFILE_STORE_FAILED";
  readonly reason: ProfileStoreErrorReason;

  constructor(reason: ProfileStoreErrorReason, detail: string, options?: ErrorOptions) {
    super(`Saved logins (${reason}): ${detail}`, options);
    this.name = "ProfileStoreError";
    this.reason = reason;
  }
}

/** Runs `fn`, naming `path` when the filesystem refuses. */
export function onDisk<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof BelljarError || typeof (error as NodeJS.ErrnoException)?.code !== "string")
      throw error;
    throw new ProfileStoreError("storage_failed", `${path}: ${(error as Error).message}`, { cause: error });
  }
}

export interface ProfileStorage {
  get(key: string): EncryptedProfileRecord | null;
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void;
  delete(key: string): boolean;
}

function cloneRecord(record: EncryptedProfileRecord): EncryptedProfileRecord {
  return { ...record, allowedOrigins: [...record.allowedOrigins] };
}

function assertPutPreconditions(
  existing: EncryptedProfileRecord | null,
  record: EncryptedProfileRecord,
  expectedVersion: number | undefined,
): void {
  if (existing && existing.principalId !== record.principalId) {
    throw new ProfileAuthError(
      "tenant_mismatch",
      record.profileId,
      "profile is owned by a different principal",
    );
  }
  const currentVersion = existing ? existing.version : 0;
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new ProfileVersionConflictError(
      record.principalId,
      record.profileId,
      expectedVersion,
      currentVersion,
    );
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // ignore missing or already-removed file

    debuglog("belljar")("profile-storage: Could not remove temporary file");
  }
}

function createExclusiveLockFile(lockPath: string, token: string): { dev: number; ino: number } {
  const fd = openSync(lockPath, "wx", 0o600);
  let acquired = false;
  try {
    writeFileSync(
      fd,
      JSON.stringify({ token, host: HOST_ID, pid: process.pid, createdAtMs: Date.now() }),
      "utf8",
    );
    const st = fstatSync(fd);
    acquired = true;
    return { dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
    if (!acquired) unlinkQuiet(lockPath);
  }
}

function sameLockIdentity(a: LockSnapshot, b: LockSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.token === b.token;
}

export class MemoryProfileStorage implements ProfileStorage {
  private readonly records = new Map<string, EncryptedProfileRecord>();

  get(key: string): EncryptedProfileRecord | null {
    const existing = this.records.get(key);
    return existing ? cloneRecord(existing) : null;
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    assertPutPreconditions(this.records.get(key) ?? null, record, expectedVersion);
    this.records.set(key, cloneRecord(record));
  }

  delete(key: string): boolean {
    return this.records.delete(key);
  }
}

const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

export interface FileProfileStorageOptions {
  lockTimeoutMs?: number;
  /** When a lock is taken over whose holder cannot be checked: it is unreadable, or from another host. */
  staleLockMs?: number;
  /** Refuse instead of creating the directory: someone chose it, so if it is not there, something is wrong. */
  mustExist?: boolean;
  /** Throws when the directory is not to be used at all now. Asked before each read and each write. */
  ready?: () => void;
  /**
   * Throws unless `login`, which is or will be in `path`, can be opened. Asked about every login read, and about
   * every one written once it is on disk but before it takes the place of an earlier one.
   */
  confirm?: (login: EncryptedProfileRecord, path: string) => void;
}

interface LockSnapshot {
  dev: number;
  ino: number;
  mtimeMs: number;
  token?: string;
  pid?: number;
  host?: string;
  createdAtMs?: number;
  corrupt: boolean;
}

/** The fields a saved login needs before anything can be said about it. */
function isRecord(value: unknown): value is EncryptedProfileRecord {
  const r = value as Record<string, unknown> | null;
  return (
    typeof r === "object" &&
    r !== null &&
    ["principalId", "profileId", "keyId", "iv", "authTag", "ciphertext"].every(
      (f) => typeof r[f] === "string",
    ) &&
    Number.isInteger(r.version) &&
    Array.isArray(r.allowedOrigins)
  );
}

export class FileProfileStorage implements ProfileStorage {
  readonly directory: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly mustExist: boolean;
  private readonly ready: FileProfileStorageOptions["ready"];
  private readonly confirm: FileProfileStorageOptions["confirm"];

  constructor(directory: string, options: FileProfileStorageOptions = {}) {
    this.directory = directory;
    this.lockTimeoutMs = Math.max(20, options.lockTimeoutMs ?? 5_000);
    this.staleLockMs = Math.max(50, options.staleLockMs ?? 15_000);
    this.mustExist = options.mustExist === true;
    this.ready = options.ready;
    this.confirm = options.confirm;
  }

  private filePathForKey(key: string): string {
    const safePrefix = key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
    const digest = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
    return join(this.directory, `${safePrefix || "profile"}-${digest}.json`);
  }

  private inspectLock(lockPath: string): LockSnapshot | null {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "r");
      const stat = fstatSync(fd);
      const raw = readFileSync(fd, "utf8").trim();
      if (!raw) {
        return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, corrupt: true };
      }
      try {
        const parsed = JSON.parse(raw) as Record<"token" | "pid" | "host" | "createdAtMs", unknown>;
        const pid =
          typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
            ? parsed.pid
            : undefined;
        const token = typeof parsed?.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
        if (pid === undefined) {
          return {
            dev: stat.dev,
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
            ...(token ? { token } : {}),
            corrupt: true,
          };
        }
        return {
          dev: stat.dev,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          pid,
          ...(token ? { token } : {}),
          ...(typeof parsed.host === "string" ? { host: parsed.host } : {}),
          ...(typeof parsed.createdAtMs === "number" ? { createdAtMs: parsed.createdAtMs } : {}),
          corrupt: false,
        };
      } catch {
        return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, corrupt: true };
      }
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error

          debuglog("belljar")("profile-storage: Could not close lock file");
        }
      }
    }
  }

  /** `checked` is the token of a lock whose holder is already known to be the process it names. */
  private isLockStale(snap: LockSnapshot, checked?: string): boolean {
    const { pid, host = HOST_ID, createdAtMs } = snap;
    if (snap.corrupt || pid === undefined || host !== HOST_ID)
      return Date.now() - snap.mtimeMs > this.staleLockMs;
    if (!isProcessAlive(pid)) return true;
    if (createdAtMs === undefined || (checked !== undefined && checked === snap.token)) return false;
    return !wasRunningAt(pid, createdAtMs);
  }

  private releaseOwnedLock(lockPath: string, token: string, dev: number, ino: number): void {
    const current = this.inspectLock(lockPath);
    if (!current || current.token !== token || current.dev !== dev || current.ino !== ino) return;
    unlinkQuiet(lockPath);
  }

  private tryRecoverStaleLock(lockPath: string, expected: LockSnapshot): boolean {
    const recoverPath = `${lockPath}.recover`;
    const recoverToken = randomBytes(16).toString("hex");
    let recoverIdentity: { dev: number; ino: number };
    try {
      recoverIdentity = createExclusiveLockFile(recoverPath, recoverToken);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        const recoverSnap = this.inspectLock(recoverPath);
        if (recoverSnap && this.isLockStale(recoverSnap)) {
          const recheck = this.inspectLock(recoverPath);
          if (recheck && sameLockIdentity(recheck, recoverSnap) && this.isLockStale(recheck)) {
            unlinkQuiet(recoverPath);
          }
        }
      }
      return false;
    }

    try {
      const current = this.inspectLock(lockPath);
      if (!current) return true;
      if (!sameLockIdentity(current, expected) || !this.isLockStale(current)) return false;
      const staleTrashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(lockPath, staleTrashPath);
        unlinkQuiet(staleTrashPath);
        return true;
      } catch {
        return false;
      }
    } finally {
      this.releaseOwnedLock(recoverPath, recoverToken, recoverIdentity.dev, recoverIdentity.ino);
    }
  }

  /** Waits for `key`'s lock, yielding the pause before each new try. */
  private *acquire(key: string): Generator<number, () => void> {
    this.assertUsable();
    if (!this.mustExist) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePathForKey(key)}.lock`;
    const lockToken = randomBytes(16).toString("hex");
    const deadline = Date.now() + this.lockTimeoutMs;
    let backoffMs = 4;
    let checked: string | undefined;
    while (true) {
      try {
        const { dev, ino } = createExclusiveLockFile(lockPath, lockToken);
        return () => this.releaseOwnedLock(lockPath, lockToken, dev, ino);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      }
      const snap = this.inspectLock(lockPath);
      if (snap && this.isLockStale(snap, checked) && this.tryRecoverStaleLock(lockPath, snap)) continue;
      checked = snap?.token;
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new ProfileStoreError(
          "busy",
          `Timed out acquiring FileProfileStorage lock for key "${key}", held by process ${snap?.pid} in ${lockPath}`,
        );
      yield Math.min(backoffMs, remaining);
      backoffMs = Math.min(40, backoffMs * 2);
    }
  }

  private locked<T>(key: string, fn: () => T): T {
    return onDisk(this.directory, () => {
      const waiting = this.acquire(key);
      let step = waiting.next();
      for (; !step.done; step = waiting.next()) sleepSyncMs(step.value);
      try {
        return fn();
      } finally {
        step.value();
      }
    });
  }

  /** The same, without blocking this process while another one holds the lock. */
  private async lockedAsync<T>(key: string, fn: () => T): Promise<T> {
    const waiting = this.acquire(key);
    let step = onDisk(this.directory, () => waiting.next());
    for (; !step.done; step = onDisk(this.directory, () => waiting.next())) await sleep(step.value);
    const release = step.value;
    try {
      return onDisk(this.directory, fn);
    } finally {
      release();
    }
  }

  private assertUsable(): void {
    this.ready?.();
    if (this.mustExist && !existsSync(this.directory))
      throw new ProfileStoreError(
        "folder_missing",
        `${this.directory} is not there. If it holds logins, its disk is not mounted. If it is new, create it first.`,
      );
  }

  /** Null only when nothing is saved under `key`. One that cannot be read or opened must not pass for missing. */
  get(key: string): EncryptedProfileRecord | null {
    this.assertUsable();
    const path = this.filePathForKey(key);
    const record = readRecord(path);
    if (record === "damaged")
      throw new ProfileStoreError(
        "login_damaged",
        `${path} is damaged; restore it, or remove it to start over`,
      );
    if (record && record.revokedAtMs === undefined) this.confirm?.(record, path);
    return record;
  }

  /** Every saved login, null for a damaged one. */
  *all(): Generator<EncryptedProfileRecord | null, void> {
    this.assertUsable();
    if (!existsSync(this.directory)) return;
    for (const name of onDisk(this.directory, () => readdirSync(this.directory))) {
      if (name.startsWith(".") || !name.endsWith(".json")) continue;
      const record = readRecord(join(this.directory, name));
      if (record) yield record === "damaged" ? null : record;
    }
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    this.locked(key, () => this.write(key, record, expectedVersion));
  }

  putAsync(key: string, record: EncryptedProfileRecord, expectedVersion?: number): Promise<void> {
    return this.lockedAsync(key, () => this.write(key, record, expectedVersion));
  }

  private write(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    assertPutPreconditions(this.get(key), record, expectedVersion);
    const targetPath = this.filePathForKey(key);
    const tempPath = join(this.directory, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}.json`);
    let renamed = false;
    try {
      writeThrough(tempPath, `${JSON.stringify(record, null, 2)}\n`);
      const kept = readRecord(tempPath);
      if (!kept || kept === "damaged")
        throw new ProfileStoreError("storage_failed", `${tempPath} does not read back as it was written`);
      if (kept.revokedAtMs === undefined) this.confirm?.(kept, targetPath);
      renameSync(tempPath, targetPath);
      renamed = true;
      settleRename(this.directory);
    } finally {
      if (!renamed) unlinkQuiet(tempPath);
    }
  }

  delete(key: string): boolean {
    return this.locked(key, () => this.remove(key));
  }

  deleteAsync(key: string): Promise<boolean> {
    return this.lockedAsync(key, () => this.remove(key));
  }

  private remove(key: string): boolean {
    try {
      unlinkSync(this.filePathForKey(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}

/** Writes a new file (`0600`) and waits until the disk has it. */
export function writeThrough(path: string, text: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Waits until the disk has a rename in `directory` too, so that not even a power cut undoes it. */
function settleRename(directory: string): void {
  try {
    const fd = openSync(directory, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    debuglog("belljar")(`profile-storage: ${directory} cannot be synced: ${String(error)}`);
  }
}

/** Null when there is no such file. */
function readRecord(path: string): EncryptedProfileRecord | "damaged" | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ProfileStoreError("storage_failed", `${path}: ${(error as Error).message}`, { cause: error });
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? cloneRecord(parsed) : "damaged";
  } catch {
    return "damaged";
  }
}
