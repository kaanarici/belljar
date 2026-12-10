import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
import type { EncryptedProfileMetadata, EncryptedProfileRecord, ProfileBundleData } from "@belljar/contracts";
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

export function generateProfileMasterKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

export function normalizeAllowedOrigins(allowedOrigins: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of allowedOrigins) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      unique.add(new URL(trimmed).origin);
    } catch {
      unique.add(trimmed);
    }
  }
  return [...unique].sort();
}

export function buildProfileAad(
  principalId: string,
  profileId: string,
  version: number,
  allowedOrigins: readonly string[],
): Buffer {
  const sorted = normalizeAllowedOrigins(allowedOrigins).join(",");
  return Buffer.from(`${principalId}|${profileId}|${version}|${sorted}`, "utf8");
}

/**
 * Storage key for one principal's profile. Principals get disjoint namespaces, so two tenants can
 * both own `"default"` and nothing about one tenant's ids is observable to another. The AAD still
 * binds `principalId`, so a record copied across namespaces fails authentication.
 */
export function profileStorageKey(principalId: string, profileId: string): string {
  const ns = createHash("sha256").update(principalId, "utf8").digest("hex").slice(0, 32);
  return `${ns}:${profileId}`;
}

export interface ProfileStorage {
  get(key: string): EncryptedProfileRecord | null;
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void;
  delete(key: string): boolean;
}

function cloneRecord(record: EncryptedProfileRecord): EncryptedProfileRecord {
  return { ...record, allowedOrigins: [...record.allowedOrigins] };
}

export class MemoryProfileStorage implements ProfileStorage {
  private readonly records = new Map<string, EncryptedProfileRecord>();

  get(key: string): EncryptedProfileRecord | null {
    const existing = this.records.get(key);
    return existing ? cloneRecord(existing) : null;
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    const existing = this.records.get(key);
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
    if (!current) return;
    if (current.token !== token || current.dev !== dev || current.ino !== ino) {
      return;
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore if already unlinked
    }
  }

  private tryRecoverStaleLock(lockPath: string, expected: LockSnapshot): boolean {
    const recoverPath = `${lockPath}.recover`;
    const recoverToken = randomBytes(16).toString("hex");
    let recoverDev = 0;
    let recoverIno = 0;

    try {
      const fd = openSync(recoverPath, "wx", 0o600);
      let acquired = false;
      try {
        writeFileSync(
          fd,
          JSON.stringify({ token: recoverToken, pid: process.pid, createdAtMs: Date.now() }),
          "utf8",
        );
        const st = fstatSync(fd);
        recoverDev = st.dev;
        recoverIno = st.ino;
        acquired = true;
      } finally {
        closeSync(fd);
        if (!acquired) {
          try {
            unlinkSync(recoverPath);
          } catch {
            // best-effort cleanup
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        const recoverSnap = this.inspectLock(recoverPath);
        if (recoverSnap && this.isLockStale(recoverSnap)) {
          const recheck = this.inspectLock(recoverPath);
          if (
            recheck &&
            recheck.dev === recoverSnap.dev &&
            recheck.ino === recoverSnap.ino &&
            recheck.token === recoverSnap.token &&
            this.isLockStale(recheck)
          ) {
            try {
              unlinkSync(recoverPath);
            } catch {
              // another contender already cleaned it up
            }
          }
        }
      }
      return false;
    }

    try {
      const current = this.inspectLock(lockPath);
      if (!current) return true;
      if (
        current.dev !== expected.dev ||
        current.ino !== expected.ino ||
        current.token !== expected.token ||
        !this.isLockStale(current)
      ) {
        return false;
      }
      const staleTrashPath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(lockPath, staleTrashPath);
        try {
          unlinkSync(staleTrashPath);
        } catch {
          // best-effort trash cleanup
        }
        return true;
      } catch {
        return false;
      }
    } finally {
      this.releaseOwnedLock(recoverPath, recoverToken, recoverDev, recoverIno);
    }
  }

  private withKeyLock<T>(key: string, fn: () => T): T {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePathForKey(key)}.lock`;
    const lockToken = randomBytes(16).toString("hex");
    const deadline = Date.now() + this.lockTimeoutMs;
    let backoffMs = 4;
    let lockDev = 0;
    let lockIno = 0;

    while (true) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        let acquired = false;
        try {
          writeFileSync(
            fd,
            JSON.stringify({ token: lockToken, pid: process.pid, createdAtMs: Date.now() }),
            "utf8",
          );
          const st = fstatSync(fd);
          lockDev = st.dev;
          lockIno = st.ino;
          acquired = true;
        } finally {
          closeSync(fd);
          if (!acquired) {
            try {
              unlinkSync(lockPath);
            } catch {
              // best-effort cleanup of half-written lock
            }
          }
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        const snap = this.inspectLock(lockPath);
        if (snap && this.isLockStale(snap) && this.tryRecoverStaleLock(lockPath, snap)) {
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out acquiring FileProfileStorage lock for key "${key}"`);
        }
        sleepSyncMs(Math.min(backoffMs, remaining));
        backoffMs = Math.min(40, backoffMs * 2);
      }
    }

    try {
      return fn();
    } finally {
      this.releaseOwnedLock(lockPath, lockToken, lockDev, lockIno);
    }
  }

  get(key: string): EncryptedProfileRecord | null {
    const filePath = this.filePathForKey(key);
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as EncryptedProfileRecord;
      if (!parsed || typeof parsed !== "object" || typeof parsed.profileId !== "string") {
        return null;
      }
      return cloneRecord(parsed);
    } catch {
      return null;
    }
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    this.withKeyLock(key, () => {
      const existing = this.get(key);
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
      const targetPath = this.filePathForKey(key);
      const tempPath = join(this.directory, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}.json`);
      const payload = `${JSON.stringify(record, null, 2)}\n`;
      let renamed = false;
      try {
        writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
        try {
          chmodSync(tempPath, 0o600);
        } catch {
          // best-effort on filesystems without POSIX chmod
        }
        renameSync(tempPath, targetPath);
        renamed = true;
      } finally {
        if (!renamed) {
          try {
            unlinkSync(tempPath);
          } catch {
            // temp file may not have been created
          }
        }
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

export interface EncryptedProfileStoreOptions {
  keyId?: string;
  masterKey?: Uint8Array | Buffer;
  keys?: Record<string, Uint8Array | Buffer>;
  activeKeyId?: string;
  storage?: ProfileStorage;
}

export interface SaveProfileParams {
  principalId: string;
  profileId: string;
  data: ProfileBundleData;
  allowedOrigins: readonly string[];
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
  nowMs?: number;
}

export interface LoadProfileParams {
  principalId: string;
  profileId: string;
  allowedOrigins?: readonly string[];
  nowMs?: number;
}

export interface LoadedProfile {
  metadata: EncryptedProfileMetadata;
  data: ProfileBundleData;
}

function toKeyBuffer(raw: Uint8Array | Buffer, keyId: string): Buffer {
  const buf = Buffer.from(raw);
  if (buf.byteLength !== 32) {
    throw new ProfileAuthError("invalid_key", keyId, `AES-256-GCM key "${keyId}" must be exactly 32 bytes`);
  }
  return buf;
}

function extractMetadata(record: EncryptedProfileRecord): EncryptedProfileMetadata {
  return {
    principalId: record.principalId,
    profileId: record.profileId,
    version: record.version,
    keyId: record.keyId,
    algorithm: record.algorithm,
    allowedOrigins: [...record.allowedOrigins],
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
    ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {}),
  };
}

export class EncryptedProfileStore {
  private readonly keys = new Map<string, Buffer>();
  private activeKeyId: string;
  private readonly storage: ProfileStorage;

  constructor(options: EncryptedProfileStoreOptions) {
    this.storage = options.storage ?? new MemoryProfileStorage();
    if (options.keys) {
      for (const [id, key] of Object.entries(options.keys)) {
        this.keys.set(id, toKeyBuffer(key, id));
      }
    }
    if (options.masterKey) {
      const id = options.keyId ?? options.activeKeyId ?? "default";
      this.keys.set(id, toKeyBuffer(options.masterKey, id));
      this.activeKeyId = options.activeKeyId ?? id;
    } else if (options.activeKeyId && this.keys.has(options.activeKeyId)) {
      this.activeKeyId = options.activeKeyId;
    } else {
      const firstKeyId = this.keys.keys().next().value;
      if (!firstKeyId) {
        throw new ProfileAuthError("invalid_key", "store", "at least one 32-byte master key is required");
      }
      this.activeKeyId = firstKeyId;
    }
  }

  rotateKey(keyId: string, masterKey: Uint8Array | Buffer): void {
    this.keys.set(keyId, toKeyBuffer(masterKey, keyId));
    this.activeKeyId = keyId;
  }

  save(params: SaveProfileParams): EncryptedProfileMetadata {
    const now = params.nowMs ?? Date.now();
    const storageKey = profileStorageKey(params.principalId, params.profileId);
    const existing = this.storage.get(storageKey);

    if (existing) {
      if (existing.principalId !== params.principalId) {
        throw new ProfileAuthError(
          "tenant_mismatch",
          params.profileId,
          "profile is owned by a different principal",
        );
      }
      if (existing.revokedAtMs !== undefined) {
        throw new ProfileAuthError("profile_revoked", params.profileId, "cannot overwrite a revoked profile");
      }
    }

    const currentVersion = existing ? existing.version : 0;
    if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
      throw new ProfileVersionConflictError(
        params.principalId,
        params.profileId,
        params.expectedVersion,
        currentVersion,
      );
    }

    const nextVersion = currentVersion + 1;
    const allowedOrigins = normalizeAllowedOrigins(params.allowedOrigins);
    const key = this.keys.get(this.activeKeyId);
    if (!key) {
      throw new ProfileAuthError("unknown_key_id", params.profileId, `unknown keyId "${this.activeKeyId}"`);
    }

    const iv = randomBytes(12);
    const aad = buildProfileAad(params.principalId, params.profileId, nextVersion, allowedOrigins);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(JSON.stringify(params.data), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const expiresAtMs =
      params.expiresAtMs !== undefined
        ? params.expiresAtMs
        : params.ttlMs !== undefined
          ? now + params.ttlMs
          : undefined;

    const record: EncryptedProfileRecord = {
      principalId: params.principalId,
      profileId: params.profileId,
      version: nextVersion,
      keyId: this.activeKeyId,
      algorithm: "aes-256-gcm",
      allowedOrigins,
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      createdAtMs: existing?.createdAtMs ?? now,
      updatedAtMs: now,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    };

    this.storage.put(storageKey, record, params.expectedVersion ?? currentVersion);
    return extractMetadata(record);
  }

  decryptRecord(
    record: EncryptedProfileRecord,
    context: {
      principalId: string;
      profileId: string;
      allowedOrigins?: readonly string[];
      nowMs?: number;
    },
  ): ProfileBundleData {
    const now = context.nowMs ?? Date.now();
    if (record.revokedAtMs !== undefined) {
      throw new ProfileAuthError("profile_revoked", context.profileId, "profile was revoked");
    }
    if (record.expiresAtMs !== undefined && now > record.expiresAtMs) {
      throw new ProfileAuthError("profile_expired", context.profileId, "profile TTL expired");
    }

    const key = this.keys.get(record.keyId);
    if (!key) {
      throw new ProfileAuthError("unknown_key_id", context.profileId, `unknown keyId "${record.keyId}"`);
    }

    const iv = Buffer.from(record.iv, "base64");
    const authTag = Buffer.from(record.authTag, "base64");
    const ciphertext = Buffer.from(record.ciphertext, "base64");
    if (iv.byteLength !== 12 || authTag.byteLength !== 16 || ciphertext.byteLength === 0) {
      throw new ProfileAuthError("invalid_ciphertext", context.profileId, "malformed AES-256-GCM envelope");
    }

    const originsForAad = context.allowedOrigins ?? record.allowedOrigins;
    const aad = buildProfileAad(context.principalId, context.profileId, record.version, originsForAad);

    let plaintext: string;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      plaintext = decrypted.toString("utf8");
    } catch {
      throw new ProfileAuthError(
        "aad_or_tag_mismatch",
        context.profileId,
        "AES-256-GCM authentication failed (wrong principal, origin, version, key, or tampered ciphertext)",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new ProfileAuthError(
        "invalid_ciphertext",
        context.profileId,
        "decrypted payload is not valid JSON",
      );
    }

    const bundle = parsed as Partial<ProfileBundleData>;
    if (!Array.isArray(bundle.cookies) || !Array.isArray(bundle.origins)) {
      throw new ProfileAuthError("invalid_ciphertext", context.profileId, "decrypted payload missing fields");
    }

    return {
      cookies: bundle.cookies,
      origins: bundle.origins,
      savedAtMs: typeof bundle.savedAtMs === "number" ? bundle.savedAtMs : record.updatedAtMs,
    };
  }

  load(params: LoadProfileParams): LoadedProfile | null {
    const record = this.storage.get(profileStorageKey(params.principalId, params.profileId));
    if (!record) return null;
    const data = this.decryptRecord(record, {
      principalId: params.principalId,
      profileId: params.profileId,
      ...(params.allowedOrigins ? { allowedOrigins: params.allowedOrigins } : {}),
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    });
    return {
      metadata: extractMetadata(record),
      data,
    };
  }

  getEncryptedRecord(principalId: string, profileId: string): EncryptedProfileRecord | null {
    const record = this.storage.get(profileStorageKey(principalId, profileId));
    if (!record) return null;
    return { ...record, allowedOrigins: [...record.allowedOrigins] };
  }

  getMetadata(principalId: string, profileId: string): EncryptedProfileMetadata | null {
    const record = this.storage.get(profileStorageKey(principalId, profileId));
    if (!record || record.principalId !== principalId) return null;
    return extractMetadata(record);
  }

  revoke(principalId: string, profileId: string, nowMs = Date.now()): boolean {
    const key = profileStorageKey(principalId, profileId);
    const record = this.storage.get(key);
    if (!record) return false;
    if (record.principalId !== principalId) {
      throw new ProfileAuthError("tenant_mismatch", profileId, "cannot revoke another principal's profile");
    }
    this.storage.put(
      key,
      {
        ...record,
        iv: "",
        authTag: "",
        ciphertext: "",
        revokedAtMs: record.revokedAtMs ?? nowMs,
        updatedAtMs: nowMs,
      },
      record.version,
    );
    return true;
  }

  delete(principalId: string, profileId: string): boolean {
    const key = profileStorageKey(principalId, profileId);
    const record = this.storage.get(key);
    if (!record) return false;
    if (record.principalId !== principalId) {
      throw new ProfileAuthError("tenant_mismatch", profileId, "cannot delete another principal's profile");
    }
    return this.storage.delete(key);
  }
}
