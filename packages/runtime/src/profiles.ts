// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { EncryptedProfileMetadata, EncryptedProfileRecord, ProfileBundleData } from "@belljar/contracts";
import {
  MemoryProfileStorage,
  ProfileAuthError,
  type ProfileStorage,
  ProfileVersionConflictError,
} from "./profile-storage.ts";

export {
  FileProfileStorage,
  type FileProfileStorageOptions,
  MemoryProfileStorage,
  ProfileAuthError,
  type ProfileAuthErrorReason,
  type ProfileStorage,
  ProfileVersionConflictError,
} from "./profile-storage.ts";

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
