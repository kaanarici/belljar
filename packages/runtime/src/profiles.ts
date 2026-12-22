// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { debuglog } from "node:util";
import type {
  ArtifactStore,
  EncryptedProfileMetadata,
  EncryptedProfileRecord,
  ProfileBundleData,
  ProfileOriginStorage,
  SessionCookieState,
} from "@belljar/contracts";
import { validateStickyProfileFingerprint } from "@belljar/contracts/stealth";
import {
  type CookieImportConflict,
  deriveOriginsForImportedCookies,
  mergeImportedCookies,
  type ReadChromeCookiesOptions,
  readChromeCookies,
} from "./cookie-import.ts";
import {
  ArtifactProfileStorage,
  type AsyncProfileStorage,
  buildProfileAad,
  buildRevokedProfileRecord,
  deleteProfileAsync,
  extractProfileMetadata,
  getProfileMetadataAsync,
  type LoadedProfile,
  type LoadProfileParams,
  loadProfileAsync,
  normalizeAllowedOrigins,
  type ProfileRecordCodec,
  revokeProfileAsync,
  type SaveProfileParams,
  saveProfileAsync,
} from "./profile-artifact-storage.ts";
import {
  type FileProfileStorage,
  MemoryProfileStorage,
  ProfileAuthError,
  ProfileRefusedError,
  type ProfileStorage,
  ProfileStoreError,
  ProfileVersionConflictError,
} from "./profile-storage.ts";

export {
  type CookieConflictKind,
  type CookieConflictReason,
  type CookieImportConflict,
  CookieImportError,
  type CookieImportErrorReason,
  cookieMatchesDomains,
  deriveOriginsForImportedCookies,
  type MergeCookiesParams,
  type MergeCookiesResult,
  mergeImportedCookies,
  normalizeDomainFilters,
  type ReadChromeCookiesOptions,
  type ReadChromeCookiesResult,
  readChromeCookies,
} from "./cookie-import.ts";
export {
  ArtifactProfileStorage,
  type AsyncProfileStorage,
  buildProfileAad,
  type LoadedProfile,
  type LoadProfileParams,
  normalizeAllowedOrigins,
  type SaveProfileParams,
  type StoredProfileEnvelope,
} from "./profile-artifact-storage.ts";

export {
  FileProfileStorage,
  type FileProfileStorageOptions,
  MemoryProfileStorage,
  ProfileAuthError,
  type ProfileAuthErrorReason,
  type ProfileStorage,
  ProfileStoreError,
  ProfileVersionConflictError,
} from "./profile-storage.ts";

export function generateProfileMasterKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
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

export interface EncryptedProfileStoreOptions {
  keyId?: string;
  /** A function is asked each time the key is needed. */
  masterKey?: Uint8Array | Buffer | (() => Uint8Array);
  keys?: Record<string, Uint8Array | Buffer>;
  activeKeyId?: string;
  storage?: ProfileStorage;
  artifactStore?: ArtifactStore;
  asyncStorage?: AsyncProfileStorage;
}

export interface ImportCookiesParams {
  principalId: string;
  profileId: string;
  cookies: readonly SessionCookieState[];
  domains: readonly string[];
  allowedOrigins?: readonly string[];
  ttlMs?: number;
  expiresAtMs?: number;
  nowMs?: number;
}

export interface ImportFromChromeParams extends ReadChromeCookiesOptions {
  principalId: string;
  profileId: string;
  allowedOrigins?: readonly string[];
  ttlMs?: number;
  expiresAtMs?: number;
}

export interface CookieImportResult {
  readonly metadata: EncryptedProfileMetadata;
  readonly importedCount: number;
  readonly unchangedCount: number;
  readonly filteredOutCount: number;
  readonly expiredCount: number;
  readonly totalCookies: number;
  readonly conflicts: readonly CookieImportConflict[];
  readonly normalizedDomains: readonly string[];
  readonly updated: boolean;
}

function toKeyBuffer(raw: Uint8Array | Buffer, keyId: string): Buffer {
  const buf = Buffer.from(raw);
  if (buf.byteLength !== 32) {
    throw new ProfileAuthError("invalid_key", keyId, `AES-256-GCM key "${keyId}" must be exactly 32 bytes`);
  }
  return buf;
}

const holdsAnything = (origin: ProfileOriginStorage): boolean =>
  [origin.localStorage, origin.sessionStorage, origin.indexedDb].some(
    (kept) => kept && Object.keys(kept).length > 0,
  );

export class EncryptedProfileStore {
  private readonly keys = new Map<string, Buffer | (() => Uint8Array)>();
  private activeKeyId: string;
  private readonly storage: ProfileStorage | undefined;
  private readonly asyncStorage: AsyncProfileStorage | undefined;

  constructor(options: EncryptedProfileStoreOptions) {
    if (options.artifactStore && options.asyncStorage) {
      throw new Error("EncryptedProfileStore cannot combine both artifactStore and asyncStorage");
    }
    if ((options.artifactStore || options.asyncStorage) && options.storage) {
      throw new Error("EncryptedProfileStore cannot combine sync storage with artifactStore/asyncStorage");
    }
    this.asyncStorage =
      options.asyncStorage ??
      (options.artifactStore ? new ArtifactProfileStorage(options.artifactStore) : undefined);
    this.storage = this.asyncStorage ? undefined : (options.storage ?? new MemoryProfileStorage());
    if (options.keys) {
      for (const [id, key] of Object.entries(options.keys)) {
        this.keys.set(id, toKeyBuffer(key, id));
      }
    }
    if (options.masterKey) {
      const id = options.keyId ?? options.activeKeyId ?? "default";
      const { masterKey } = options;
      this.keys.set(id, typeof masterKey === "function" ? masterKey : toKeyBuffer(masterKey, id));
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

  private keyFor(keyId: string): Buffer | undefined {
    const key = this.keys.get(keyId);
    return typeof key === "function" ? toKeyBuffer(key(), keyId) : key;
  }

  private requireSyncStorage(): ProfileStorage {
    if (!this.storage) {
      throw new Error(
        "EncryptedProfileStore backed by an async ArtifactStore requires async methods (saveAsync/loadAsync/revokeAsync/deleteAsync)",
      );
    }
    return this.storage;
  }

  private asyncCodec(): ProfileRecordCodec {
    return {
      encryptRecord: (params, existing) => this.encryptRecord(params, existing),
      decryptRecord: (record, context) => this.decryptRecord(record, context),
    };
  }

  private encryptRecord(
    params: SaveProfileParams,
    existing: EncryptedProfileRecord | null,
  ): { readonly record: EncryptedProfileRecord; readonly currentVersion: number } {
    const now = params.nowMs ?? Date.now();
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
    const replaced = existing && this.openExisting(existing);
    const currentVersion = existing ? existing.version : 0;
    if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
      throw new ProfileVersionConflictError(
        params.principalId,
        params.profileId,
        params.expectedVersion,
        currentVersion,
      );
    }
    const { cookies, origins } = params.data;
    // There is no way to ask for either: nobody needs a login that signs nobody in, and an option for it would
    // have to be explained in every client. To give one up, remove it or use another name.
    if (cookies.length === 0 && replaced && replaced.cookies.length > 0)
      throw new ProfileRefusedError(
        "empty",
        `Nothing was saved: the session has no cookies for these origins. The login saved as "${params.profileId}" has some and was kept.`,
      );
    if (cookies.length === 0 && !origins.some(holdsAnything))
      throw new ProfileRefusedError(
        "empty",
        "Nothing was saved: there are no cookies and no storage for these origins. Sign in first, and check the origins.",
      );
    const nextVersion = currentVersion + 1;
    const allowedOrigins = normalizeAllowedOrigins(params.allowedOrigins);
    const key = this.keyFor(this.activeKeyId);
    if (!key) {
      throw new ProfileAuthError("unknown_key_id", params.profileId, `unknown keyId "${this.activeKeyId}"`);
    }
    const iv = randomBytes(12);
    const aad = buildProfileAad(params.principalId, params.profileId, nextVersion, allowedOrigins);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(params.data), "utf8")),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const expiresAtMs = params.expiresAtMs ?? (params.ttlMs !== undefined ? now + params.ttlMs : undefined);
    return {
      currentVersion,
      record: {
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
      },
    };
  }

  /** Refuses to go on when `record` does not open with this store's keys: replacing it would lose it for good. */
  private openExisting(record: EncryptedProfileRecord): ProfileBundleData {
    try {
      return this.decryptRecord(record, {
        principalId: record.principalId,
        profileId: record.profileId,
        nowMs: 0,
      });
    } catch (error) {
      if (!(error instanceof ProfileAuthError)) throw error;
      throw new ProfileStoreError(
        "login_damaged",
        `the login saved as "${record.profileId}" does not open with this key, so it was not replaced`,
        { cause: error },
      );
    }
  }

  rotateKey(keyId: string, masterKey: Uint8Array | Buffer): void {
    this.keys.set(keyId, toKeyBuffer(masterKey, keyId));
    this.activeKeyId = keyId;
  }

  save(params: SaveProfileParams): EncryptedProfileMetadata {
    const storage = this.requireSyncStorage();
    const storageKey = profileStorageKey(params.principalId, params.profileId);
    const { record, currentVersion } = this.encryptRecord(params, storage.get(storageKey));
    storage.put(storageKey, record, params.expectedVersion ?? currentVersion);
    return extractProfileMetadata(record);
  }

  decryptRecord(record: EncryptedProfileRecord, context: LoadProfileParams): ProfileBundleData {
    const now = context.nowMs ?? Date.now();
    if (record.revokedAtMs !== undefined) {
      throw new ProfileAuthError("profile_revoked", context.profileId, "profile was revoked");
    }
    if (record.expiresAtMs !== undefined && now > record.expiresAtMs) {
      throw new ProfileAuthError("profile_expired", context.profileId, "profile TTL expired");
    }
    const key = this.keyFor(record.keyId);
    if (!key) {
      throw new ProfileAuthError("unknown_key_id", context.profileId, `unknown keyId "${record.keyId}"`);
    }
    const iv = Buffer.from(record.iv, "base64");
    const authTag = Buffer.from(record.authTag, "base64");
    const ciphertext = Buffer.from(record.ciphertext, "base64");
    if (iv.byteLength !== 12 || authTag.byteLength !== 16 || ciphertext.byteLength === 0) {
      throw new ProfileAuthError("invalid_ciphertext", context.profileId, "malformed AES-256-GCM envelope");
    }
    const aad = buildProfileAad(
      context.principalId,
      context.profileId,
      record.version,
      context.allowedOrigins ? normalizeAllowedOrigins(context.allowedOrigins) : record.allowedOrigins,
    );
    let plaintext: string;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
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
    const fingerprint =
      bundle.fingerprint !== undefined ? validateStickyProfileFingerprint(bundle.fingerprint) : null;
    if (bundle.fingerprint !== undefined && !fingerprint)
      debuglog("belljar")(`profiles: dropped invalid sticky fingerprint on load (${context.profileId})`);
    return {
      cookies: bundle.cookies,
      origins: bundle.origins,
      ...(fingerprint ? { fingerprint } : {}),
      savedAtMs: typeof bundle.savedAtMs === "number" ? bundle.savedAtMs : record.updatedAtMs,
    };
  }

  load(params: LoadProfileParams): LoadedProfile | null {
    const storage = this.requireSyncStorage();
    const record = storage.get(profileStorageKey(params.principalId, params.profileId));
    if (!record) return null;
    return { metadata: extractProfileMetadata(record), data: this.decryptRecord(record, params) };
  }

  getEncryptedRecord(principalId: string, profileId: string): EncryptedProfileRecord | null {
    const storage = this.requireSyncStorage();
    const record = storage.get(profileStorageKey(principalId, profileId));
    if (!record) return null;
    return { ...record, allowedOrigins: [...record.allowedOrigins] };
  }

  getMetadata(principalId: string, profileId: string): EncryptedProfileMetadata | null {
    const storage = this.requireSyncStorage();
    const record = storage.get(profileStorageKey(principalId, profileId));
    if (!record || record.principalId !== principalId) return null;
    return extractProfileMetadata(record);
  }

  revoke(principalId: string, profileId: string, nowMs = Date.now()): boolean {
    const storage = this.requireSyncStorage();
    const key = profileStorageKey(principalId, profileId);
    const record = storage.get(key);
    if (!record) return false;
    if (record.principalId !== principalId) {
      throw new ProfileAuthError("tenant_mismatch", profileId, "cannot revoke another principal's profile");
    }
    storage.put(key, buildRevokedProfileRecord(record, nowMs), record.version);
    return true;
  }

  delete(principalId: string, profileId: string): boolean {
    const storage = this.requireSyncStorage();
    const key = profileStorageKey(principalId, profileId);
    const record = storage.get(key);
    if (!record) return false;
    if (record.principalId !== principalId) {
      throw new ProfileAuthError("tenant_mismatch", profileId, "cannot delete another principal's profile");
    }
    return storage.delete(key);
  }

  async saveAsync(params: SaveProfileParams): Promise<EncryptedProfileMetadata> {
    if (!this.asyncStorage) return this.save(params);
    return saveProfileAsync(this.asyncStorage, this.asyncCodec(), params);
  }

  async loadAsync(params: LoadProfileParams): Promise<LoadedProfile | null> {
    if (!this.asyncStorage) return this.load(params);
    return loadProfileAsync(this.asyncStorage, this.asyncCodec(), params);
  }

  async getMetadataAsync(principalId: string, profileId: string): Promise<EncryptedProfileMetadata | null> {
    if (!this.asyncStorage) return this.getMetadata(principalId, profileId);
    return getProfileMetadataAsync(this.asyncStorage, principalId, profileId);
  }

  async revokeAsync(
    principalId: string,
    profileId: string,
    nowMs = Date.now(),
  ): Promise<EncryptedProfileMetadata | null> {
    if (!this.asyncStorage) {
      const revoked = this.revoke(principalId, profileId, nowMs);
      return revoked ? this.getMetadata(principalId, profileId) : null;
    }
    return revokeProfileAsync(this.asyncStorage, principalId, profileId, nowMs);
  }

  async deleteAsync(principalId: string, profileId: string): Promise<boolean> {
    if (!this.asyncStorage) return this.delete(principalId, profileId);
    return deleteProfileAsync(this.asyncStorage, principalId, profileId);
  }

  /**
   * Filters `params.cookies` by `params.domains` and merges them into the encrypted profile
   * without overwriting conflicting duplicates.
   */
  importCookies(params: ImportCookiesParams): CookieImportResult {
    const nowMs = params.nowMs ?? Date.now();
    const existing = this.load({ principalId: params.principalId, profileId: params.profileId, nowMs });
    const merged = mergeImportedCookies({
      existing: existing?.data.cookies ?? [],
      incoming: params.cookies,
      domains: params.domains,
    });

    const baseOrigins = existing?.metadata.allowedOrigins ?? [];
    const addedOrigins =
      params.allowedOrigins && params.allowedOrigins.length > 0
        ? params.allowedOrigins
        : deriveOriginsForImportedCookies(merged.normalizedDomains, merged.mergedCookies);
    const nextOrigins = normalizeAllowedOrigins([...baseOrigins, ...addedOrigins]);

    const originsChanged =
      !existing ||
      nextOrigins.length !== existing.metadata.allowedOrigins.length ||
      nextOrigins.some((origin, idx) => origin !== existing.metadata.allowedOrigins[idx]);
    const needsSave =
      !existing ||
      merged.importedCount > 0 ||
      originsChanged ||
      params.ttlMs !== undefined ||
      params.expiresAtMs !== undefined;

    const shared = {
      unchangedCount: merged.unchangedCount,
      filteredOutCount: merged.filteredOutCount,
      expiredCount: 0,
      conflicts: merged.conflicts,
      normalizedDomains: merged.normalizedDomains,
    };
    if (!needsSave && existing) {
      return {
        ...shared,
        metadata: existing.metadata,
        importedCount: 0,
        totalCookies: existing.data.cookies.length,
        updated: false,
      };
    }
    const metadata = this.save({
      principalId: params.principalId,
      profileId: params.profileId,
      data: {
        cookies: merged.mergedCookies,
        origins: existing?.data.origins ?? [],
        ...(existing?.data.fingerprint ? { fingerprint: existing.data.fingerprint } : {}),
        savedAtMs: nowMs,
      },
      allowedOrigins: nextOrigins,
      expectedVersion: existing?.metadata.version ?? 0,
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(params.expiresAtMs !== undefined ? { expiresAtMs: params.expiresAtMs } : {}),
      nowMs,
    });
    return {
      ...shared,
      metadata,
      importedCount: merged.importedCount,
      totalCookies: merged.mergedCookies.length,
      updated: true,
    };
  }

  /** Reads domain-filtered cookies from a local Chrome profile (read-only) into this encrypted store. */
  async importFromChrome(params: ImportFromChromeParams): Promise<CookieImportResult> {
    this.requireSyncStorage();
    const read = await readChromeCookies(params);
    const result = this.importCookies({
      principalId: params.principalId,
      profileId: params.profileId,
      cookies: read.cookies,
      domains: read.normalizedDomains,
      ...(params.allowedOrigins ? { allowedOrigins: params.allowedOrigins } : {}),
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(params.expiresAtMs !== undefined ? { expiresAtMs: params.expiresAtMs } : {}),
      ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    });
    return {
      ...result,
      filteredOutCount: read.filteredOutCount + result.filteredOutCount,
      expiredCount: read.expiredCount,
    };
  }
}

/** `files` for a server: while another process holds a lock, this one goes on answering. */
export function asyncFileStorage(files: FileProfileStorage): AsyncProfileStorage {
  return {
    async get(principalId, profileId) {
      const record = files.get(profileStorageKey(principalId, profileId));
      return record && { record };
    },
    async put(principalId, profileId, record, options) {
      await files.putAsync(profileStorageKey(principalId, profileId), record, options?.expectedVersion);
      return undefined;
    },
    delete: (principalId, profileId) => files.deleteAsync(profileStorageKey(principalId, profileId)),
  };
}
