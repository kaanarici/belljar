// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import type { EncryptedProfileRecord } from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";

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
    writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAtMs: Date.now() }), "utf8");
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

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

export interface FileProfileStorageOptions {
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

interface LockSnapshot {
  dev: number;
  ino: number;
  mtimeMs: number;
  token?: string;
  pid?: number;
  corrupt: boolean;
}

export class FileProfileStorage implements ProfileStorage {
  readonly directory: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(directory: string, options: FileProfileStorageOptions = {}) {
    this.directory = directory;
    this.lockTimeoutMs = Math.max(20, options.lockTimeoutMs ?? 5_000);
    this.staleLockMs = Math.max(50, options.staleLockMs ?? 15_000);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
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
        const parsed = JSON.parse(raw) as { token?: unknown; pid?: unknown };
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

  private isLockStale(snap: LockSnapshot): boolean {
    if (!snap.corrupt && snap.pid !== undefined) {
      return isPidDead(snap.pid);
    }
    return Date.now() - snap.mtimeMs > this.staleLockMs;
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

  private withKeyLock<T>(key: string, fn: () => T): T {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePathForKey(key)}.lock`;
    const lockToken = randomBytes(16).toString("hex");
    const deadline = Date.now() + this.lockTimeoutMs;
    let backoffMs = 4;
    let lockIdentity: { dev: number; ino: number };

    while (true) {
      try {
        lockIdentity = createExclusiveLockFile(lockPath, lockToken);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        const snap = this.inspectLock(lockPath);
        if (snap && this.isLockStale(snap) && this.tryRecoverStaleLock(lockPath, snap)) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out acquiring FileProfileStorage lock for key "${key}"`);
        sleepSyncMs(Math.min(backoffMs, remaining));
        backoffMs = Math.min(40, backoffMs * 2);
      }
    }

    try {
      return fn();
    } finally {
      this.releaseOwnedLock(lockPath, lockToken, lockIdentity.dev, lockIdentity.ino);
    }
  }

  get(key: string): EncryptedProfileRecord | null {
    const filePath = this.filePathForKey(key);
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as EncryptedProfileRecord;
      if (!parsed || typeof parsed !== "object" || typeof parsed.profileId !== "string") return null;
      return cloneRecord(parsed);
    } catch {
      return null;
    }
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    this.withKeyLock(key, () => {
      assertPutPreconditions(this.get(key), record, expectedVersion);
      const targetPath = this.filePathForKey(key);
      const tempPath = join(this.directory, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}.json`);
      let renamed = false;
      try {
        writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        try {
          chmodSync(tempPath, 0o600);
        } catch {
          // best-effort on filesystems without POSIX chmod

          debuglog("belljar")("profile-storage: Could not set temporary file permissions");
        }
        renameSync(tempPath, targetPath);
        renamed = true;
      } finally {
        if (!renamed) unlinkQuiet(tempPath);
      }
    });
  }

  delete(key: string): boolean {
    return this.withKeyLock(key, () => {
      const filePath = this.filePathForKey(key);
      if (!existsSync(filePath)) return false;
      try {
        unlinkSync(filePath);
        return true;
      } catch {
        return false;
      }
    });
  }
}
