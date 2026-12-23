// SPDX-License-Identifier: Apache-2.0
// Saved cookies and storage, sealed for one principal and one list of origins.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EncryptedProfileMetadata, EncryptedProfileRecord, ProfileBundleData } from "@belljar/contracts";
import { BelljarError, defined } from "@belljar/contracts";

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
  constructor(
    readonly reason: ProfileAuthErrorReason,
    readonly profileId: string,
    detail = "",
  ) {
    super(`Encrypted profile auth failed (${reason}) for profile ${profileId}${detail && `: ${detail}`}`);
    this.name = "ProfileAuthError";
  }
}

/** Why a login was not saved or opened, in words for whoever asked. */
export class ProfileError extends BelljarError {
  readonly code = "PROFILE_REFUSED";
  constructor(
    readonly reason: "no_page" | "empty" | "key_missing" | "key_invalid" | "version_conflict",
    message: string,
  ) {
    super(message);
    this.name = "ProfileError";
  }
}

export class ProfileVersionConflictError extends ProfileError {
  constructor(
    readonly principalId: string,
    readonly profileId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      "version_conflict",
      `Profile version conflict: ${profileId} is at version ${actualVersion}, not ${expectedVersion}. Somebody saved it meanwhile`,
    );
    this.name = "ProfileVersionConflictError";
  }
}

export interface SaveProfileParams {
  principalId: string;
  profileId: string;
  data: ProfileBundleData;
  allowedOrigins: readonly string[];
  /** 0 for a profile that must not exist yet. */
  expectedVersion?: number;
  ttlMs?: number;
  expiresAtMs?: number;
  nowMs?: number;
}
export interface LoadProfileParams {
  principalId: string;
  profileId: string;
  /** Must be the origins it was saved for. */
  allowedOrigins?: readonly string[];
  nowMs?: number;
}
export interface LoadedProfile {
  metadata: EncryptedProfileMetadata;
  data: ProfileBundleData;
}

export interface ProfileStorage {
  get(key: string): EncryptedProfileRecord | null;
  /** Replaces version `expectedVersion`, or throws `ProfileVersionConflictError` when that is not the latest. */
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void;
  delete(key: string): boolean;
}
export type AsyncProfileStorage = {
  [K in keyof ProfileStorage]: (
    ...args: Parameters<ProfileStorage[K]>
  ) => Promise<ReturnType<ProfileStorage[K]>>;
};

export function assertLatest(
  record: EncryptedProfileRecord,
  expected: number | undefined,
  actual: number,
): void {
  if (expected !== undefined && expected !== actual)
    throw new ProfileVersionConflictError(record.principalId, record.profileId, expected, actual);
}

export class MemoryProfileStorage implements ProfileStorage {
  readonly #records = new Map<string, EncryptedProfileRecord>();

  get = (key: string): EncryptedProfileRecord | null => structuredClone(this.#records.get(key)) ?? null;
  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    assertLatest(record, expectedVersion, this.#records.get(key)?.version ?? 0);
    this.#records.set(key, structuredClone(record));
  }
  delete = (key: string): boolean => this.#records.delete(key);
}

/** One folder per profile, one file per version. A version is written once, so of two writers one loses. */
export class FileProfileStorage implements ProfileStorage {
  constructor(readonly directory: string) {}

  #folder = (key: string) => join(this.directory, encodeURIComponent(key));
  #versions(key: string): number[] {
    try {
      const names = readdirSync(this.#folder(key));
      return names
        .map((name) => Number.parseInt(name, 10))
        .filter((version) => version > 0)
        .sort((a, b) => b - a);
    } catch {
      return [];
    }
  }

  get(key: string): EncryptedProfileRecord | null {
    const [latest] = this.#versions(key);
    return latest === undefined
      ? null
      : JSON.parse(readFileSync(join(this.#folder(key), `${latest}.json`), "utf8"));
  }

  put(key: string, record: EncryptedProfileRecord, expectedVersion?: number): void {
    const folder = this.#folder(key);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    assertLatest(record, expectedVersion, this.#versions(key)[0] ?? 0);
    const [draft, path] = [join(folder, `.${randomUUID()}`), join(folder, `${record.version}.json`)];
    try {
      writeFileSync(draft, JSON.stringify(record), { mode: 0o600 });
      linkSync(draft, path);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      assertLatest(record, record.version - 1, this.#versions(key)[0] ?? 0);
    } finally {
      rmSync(draft, { force: true });
    }
    const [latest = 0, ...older] = this.#versions(key);
    if (latest > record.version) {
      rmSync(path, { force: true });
      assertLatest(record, record.version - 1, latest);
    }
    for (const version of older) rmSync(join(folder, `${version}.json`), { force: true });
  }

  delete(key: string): boolean {
    const isThere = this.#versions(key).length > 0;
    rmSync(this.#folder(key), { recursive: true, force: true });
    return isThere;
  }
}

/** Whose saved logins these are when nobody says: the user of this machine. A daemon's API key has the same name. */
export const LOCAL_PRINCIPAL = "local-user";

export const generateProfileMasterKey = (): Uint8Array => new Uint8Array(randomBytes(32));

/** Each principal has its own names, so nobody can see or guess at another's profiles. */
export const profileStorageKey = (principalId: string, profileId: string): string =>
  `${createHash("sha256").update(principalId).digest("hex").slice(0, 32)}:${profileId}`;

export function normalizeAllowedOrigins(origins: readonly string[]): string[] {
  const named = origins.map((origin) => origin.trim()).filter(Boolean);
  return [...new Set(named.map((origin) => URL.parse(origin)?.origin ?? origin))].sort();
}

const toMetadata = ({ iv: _iv, authTag: _tag, ciphertext: _data, ...metadata }: EncryptedProfileRecord) =>
  metadata satisfies EncryptedProfileMetadata;

const aadOf = ({
  principalId,
  profileId,
  version,
  allowedOrigins,
}: Pick<EncryptedProfileRecord, "principalId" | "profileId" | "version"> & {
  allowedOrigins: readonly string[];
}) =>
  Buffer.from([principalId, profileId, version, normalizeAllowedOrigins(allowedOrigins).join(",")].join("|"));

export interface EncryptedProfileStoreOptions {
  /** 32 bytes, or where to get them when they are needed. */
  masterKey?: Uint8Array | (() => Uint8Array);
  keyId?: string;
  /** Keys that older profiles may still be sealed with. */
  keys?: Record<string, Uint8Array>;
  activeKeyId?: string;
  /** Default: in memory. */
  storage?: ProfileStorage | AsyncProfileStorage;
}

export class EncryptedProfileStore {
  readonly #keys = new Map<string, () => Uint8Array>();
  readonly #storage: ProfileStorage | AsyncProfileStorage;
  #activeKeyId = "";

  constructor({
    masterKey,
    keyId = "default",
    keys = {},
    activeKeyId,
    storage,
  }: EncryptedProfileStoreOptions) {
    this.#storage = storage ?? new MemoryProfileStorage();
    for (const [id, key] of Object.entries(keys)) this.rotateKey(id, key);
    if (masterKey) this.rotateKey(keyId, masterKey);
    this.#activeKeyId = activeKeyId ?? this.#activeKeyId;
    if (!this.#keys.has(this.#activeKeyId))
      throw new ProfileAuthError("invalid_key", "store", "at least one 32-byte master key is required");
  }

  rotateKey(keyId: string, masterKey: Uint8Array | (() => Uint8Array)): void {
    if (typeof masterKey !== "function" && masterKey.byteLength !== 32)
      throw new ProfileAuthError("invalid_key", keyId, `AES-256-GCM key "${keyId}" must be exactly 32 bytes`);
    const key = typeof masterKey === "function" ? undefined : Uint8Array.from(masterKey);
    this.#keys.set(keyId, key ? () => key : (masterKey as () => Uint8Array));
    this.#activeKeyId = keyId;
  }

  #seal(params: SaveProfileParams, existing: EncryptedProfileRecord | null): EncryptedProfileRecord {
    const { principalId, profileId, nowMs = Date.now(), ttlMs, expectedVersion } = params;
    if (existing?.revokedAtMs !== undefined)
      throw new ProfileAuthError("profile_revoked", profileId, "cannot overwrite a revoked profile");
    const version = (existing?.version ?? 0) + 1;
    const keyId = this.#activeKeyId;
    const metadata = defined({
      principalId,
      profileId,
      version,
      keyId,
      algorithm: "aes-256-gcm",
      allowedOrigins: normalizeAllowedOrigins(params.allowedOrigins),
      createdAtMs: existing?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: params.expiresAtMs ?? (ttlMs === undefined ? undefined : nowMs + ttlMs),
    } as const);
    const iv = randomBytes(12);
    const key = this.#keys.get(keyId) as () => Uint8Array;
    const cipher = createCipheriv("aes-256-gcm", key(), iv).setAAD(aadOf(metadata));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(params.data)), cipher.final()]);
    const record = {
      ...metadata,
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    assertLatest(record, expectedVersion, version - 1);
    return record;
  }

  #open(record: EncryptedProfileRecord | null, params: LoadProfileParams): LoadedProfile | null {
    if (!record) return null;
    const { principalId, profileId, allowedOrigins = record.allowedOrigins, nowMs = Date.now() } = params;
    const refuse = (reason: ProfileAuthErrorReason) => new ProfileAuthError(reason, profileId);
    if (record.revokedAtMs !== undefined) throw refuse("profile_revoked");
    if (record.expiresAtMs !== undefined && nowMs > record.expiresAtMs) throw refuse("profile_expired");
    const key = this.#keys.get(record.keyId);
    if (!key) throw refuse("unknown_key_id");
    const bytes = key();
    try {
      // Sealed to the principal, id, version and origins: a record moved or edited does not open.
      const aad = aadOf({ principalId, profileId, version: record.version, allowedOrigins });
      const cipher = createDecipheriv("aes-256-gcm", bytes, Buffer.from(record.iv, "base64"));
      cipher.setAAD(aad).setAuthTag(Buffer.from(record.authTag, "base64"));
      const plain = Buffer.concat([cipher.update(Buffer.from(record.ciphertext, "base64")), cipher.final()]);
      return { metadata: toMetadata(record), data: JSON.parse(plain.toString()) };
    } catch {
      throw refuse("aad_or_tag_mismatch");
    }
  }

  get #local(): ProfileStorage {
    return this.#storage as ProfileStorage;
  }

  save(params: SaveProfileParams): EncryptedProfileMetadata {
    const key = profileStorageKey(params.principalId, params.profileId);
    const record = this.#seal(params, this.#local.get(key));
    this.#local.put(key, record, record.version - 1);
    return toMetadata(record);
  }
  async saveAsync(params: SaveProfileParams): Promise<EncryptedProfileMetadata> {
    const key = profileStorageKey(params.principalId, params.profileId);
    const record = this.#seal(params, await this.#storage.get(key));
    await this.#storage.put(key, record, record.version - 1);
    return toMetadata(record);
  }

  /** Null for no such profile, and for another principal's. */
  load = (params: LoadProfileParams): LoadedProfile | null =>
    this.#open(this.getEncryptedRecord(params.principalId, params.profileId), params);
  loadAsync = async (params: LoadProfileParams): Promise<LoadedProfile | null> =>
    this.#open(await this.#storage.get(profileStorageKey(params.principalId, params.profileId)), params);

  getEncryptedRecord = (principalId: string, profileId: string): EncryptedProfileRecord | null =>
    this.#local.get(profileStorageKey(principalId, profileId));
  getMetadata(principalId: string, profileId: string): EncryptedProfileMetadata | null {
    const record = this.getEncryptedRecord(principalId, profileId);
    return record && toMetadata(record);
  }

  /** Wipes the contents and keeps the name taken. */
  revoke(principalId: string, profileId: string, nowMs = Date.now()): boolean {
    const record = this.getEncryptedRecord(principalId, profileId);
    if (!record) return false;
    const { version, revokedAtMs = nowMs } = record;
    const wiped = {
      ...record,
      version: version + 1,
      iv: "",
      authTag: "",
      ciphertext: "",
      revokedAtMs,
      updatedAtMs: nowMs,
    };
    this.#local.put(profileStorageKey(principalId, profileId), wiped, version);
    return true;
  }

  delete = (principalId: string, profileId: string): boolean =>
    this.#local.delete(profileStorageKey(principalId, profileId));
}
