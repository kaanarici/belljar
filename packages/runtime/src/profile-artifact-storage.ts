// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import {
  ArtifactConflictError,
  type ArtifactPutOptions,
  type ArtifactStore,
  type EncryptedProfileMetadata,
  type EncryptedProfileRecord,
  type ProfileBundleData,
  profileArtifactKey,
} from "@belljar/contracts";
import { ProfileAuthError, ProfileRefusedError, ProfileVersionConflictError } from "./profile-storage.ts";

const log = debuglog("belljar");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

export interface StoredProfileEnvelope {
  readonly record: EncryptedProfileRecord;
  readonly etag?: string;
}

export interface AsyncProfileStorage {
  get(principalId: string, profileId: string): Promise<StoredProfileEnvelope | null>;
  put(
    principalId: string,
    profileId: string,
    record: EncryptedProfileRecord,
    options?: { readonly expectedVersion?: number; readonly ifMatchEtag?: string },
  ): Promise<string | undefined>;
  delete(principalId: string, profileId: string): Promise<boolean>;
}

export interface ProfileRecordCodec {
  encryptRecord(
    params: SaveProfileParams,
    existing: EncryptedProfileRecord | null,
  ): { readonly record: EncryptedProfileRecord; readonly currentVersion: number };
  decryptRecord(record: EncryptedProfileRecord, context: LoadProfileParams): ProfileBundleData;
}

/** The origins of full http(s) addresses. Cookies are looked up by these, so anything else would find none. */
export function normalizeAllowedOrigins(allowedOrigins: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of allowedOrigins) {
    const url = URL.parse(raw.trim());
    if (!url || !/^https?:$/.test(url.protocol) || url.hostname.includes("*"))
      throw new ProfileRefusedError(
        "invalid_origin",
        `The allowed origin ${JSON.stringify(raw)} is not a full address such as https://example.com or http://127.0.0.1:8080.`,
      );
    unique.add(url.origin);
  }
  return [...unique].sort();
}

export function buildProfileAad(
  principalId: string,
  profileId: string,
  version: number,
  allowedOrigins: readonly string[],
): Buffer {
  return Buffer.from(
    `${principalId}|${profileId}|${version}|${[...allowedOrigins].sort().join(",")}`,
    "utf8",
  );
}

export const extractProfileMetadata = (r: EncryptedProfileRecord): EncryptedProfileMetadata => ({
  principalId: r.principalId,
  profileId: r.profileId,
  version: r.version,
  keyId: r.keyId,
  algorithm: r.algorithm,
  allowedOrigins: [...r.allowedOrigins],
  createdAtMs: r.createdAtMs,
  updatedAtMs: r.updatedAtMs,
  ...(r.expiresAtMs !== undefined ? { expiresAtMs: r.expiresAtMs } : {}),
  ...(r.revokedAtMs !== undefined ? { revokedAtMs: r.revokedAtMs } : {}),
});

export const buildRevokedProfileRecord = (
  record: EncryptedProfileRecord,
  nowMs: number,
): EncryptedProfileRecord => ({
  ...record,
  allowedOrigins: [...record.allowedOrigins],
  iv: "",
  authTag: "",
  ciphertext: "",
  revokedAtMs: record.revokedAtMs ?? nowMs,
  updatedAtMs: nowMs,
});

const JSON_CONTENT_TYPE = "application/json";
const STRING_FIELDS = ["principalId", "profileId", "keyId", "iv", "authTag", "ciphertext"] as const;
const isNum = (value: unknown): value is number => typeof value === "number";

function parseEncryptedProfileRecord(raw: Uint8Array, profileId: string): EncryptedProfileRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(raw));
  } catch {
    throw new ProfileAuthError("invalid_ciphertext", profileId, "stored profile is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProfileAuthError("invalid_ciphertext", profileId, "stored profile payload must be an object");
  }
  const r = parsed as Record<string, unknown>;
  const valid =
    STRING_FIELDS.every((f) => typeof r[f] === "string") &&
    isNum(r.version) &&
    Number.isInteger(r.version) &&
    r.version >= 1 &&
    r.algorithm === "aes-256-gcm" &&
    Array.isArray(r.allowedOrigins) &&
    r.allowedOrigins.every((o) => typeof o === "string") &&
    isNum(r.createdAtMs) &&
    isNum(r.updatedAtMs) &&
    (r.expiresAtMs === undefined || isNum(r.expiresAtMs)) &&
    (r.revokedAtMs === undefined || isNum(r.revokedAtMs));
  if (!valid) {
    throw new ProfileAuthError("invalid_ciphertext", profileId, "stored profile record has invalid fields");
  }
  const record = parsed as EncryptedProfileRecord;
  return { ...record, allowedOrigins: [...record.allowedOrigins] };
}

function assertTenant(
  record: EncryptedProfileRecord,
  principalId: string,
  profileId: string,
  detail = "profile is owned by a different principal",
): void {
  if (record.principalId !== principalId) throw new ProfileAuthError("tenant_mismatch", profileId, detail);
}

export class ArtifactProfileStorage implements AsyncProfileStorage {
  constructor(private readonly store: ArtifactStore) {}

  async get(principalId: string, profileId: string): Promise<StoredProfileEnvelope | null> {
    const obj = await this.store.get(profileArtifactKey(principalId, profileId));
    if (!obj) return null;
    const record = parseEncryptedProfileRecord(obj.body, profileId);
    assertTenant(record, principalId, profileId);
    return { record, etag: obj.etag };
  }

  async put(
    principalId: string,
    profileId: string,
    record: EncryptedProfileRecord,
    options?: { readonly expectedVersion?: number; readonly ifMatchEtag?: string },
  ): Promise<string | undefined> {
    assertTenant(record, principalId, profileId);
    const key = profileArtifactKey(principalId, profileId);
    const bytes = encoder.encode(JSON.stringify(record));
    const expectedVersion = options?.expectedVersion;
    if (expectedVersion !== undefined && expectedVersion < 0) {
      const actual = await this.readLatestVersion(principalId, profileId);
      throw new ProfileVersionConflictError(principalId, profileId, expectedVersion, actual);
    }
    let putOptions: ArtifactPutOptions = { contentType: JSON_CONTENT_TYPE };
    if (expectedVersion === 0) {
      putOptions = { contentType: JSON_CONTENT_TYPE, ifNoneMatch: "*" };
    } else if (expectedVersion !== undefined) {
      let etag = options?.ifMatchEtag;
      if (etag === undefined) {
        const existing = await this.get(principalId, profileId);
        const cur = existing ? existing.record.version : 0;
        if (!existing || cur !== expectedVersion) {
          throw new ProfileVersionConflictError(principalId, profileId, expectedVersion, cur);
        }
        if (!existing.etag) {
          throw new ProfileAuthError("invalid_ciphertext", profileId, "stored profile is missing an ETag");
        }
        etag = existing.etag;
      }
      putOptions = { contentType: JSON_CONTENT_TYPE, ifMatch: etag };
    } else if (options?.ifMatchEtag !== undefined) {
      putOptions = { contentType: JSON_CONTENT_TYPE, ifMatch: options.ifMatchEtag };
    }
    try {
      return (await this.store.put(key, bytes, putOptions)).etag;
    } catch (error) {
      if (error instanceof ArtifactConflictError) {
        const actualVersion = await this.readLatestVersion(principalId, profileId);
        const expected = expectedVersion ?? Math.max(0, record.version - 1);
        throw new ProfileVersionConflictError(principalId, profileId, expected, actualVersion);
      }
      throw error;
    }
  }

  async delete(principalId: string, profileId: string): Promise<boolean> {
    return this.store.delete(profileArtifactKey(principalId, profileId));
  }

  private async readLatestVersion(principalId: string, profileId: string): Promise<number> {
    try {
      const latest = await this.get(principalId, profileId);
      return latest ? latest.record.version : 0;
    } catch (error) {
      if (error instanceof ProfileAuthError && error.reason === "tenant_mismatch") throw error;
      log(`profile-artifact-storage: failed to read latest version after CAS conflict: ${String(error)}`);
      return -1;
    }
  }
}

export async function saveProfileAsync(
  storage: AsyncProfileStorage,
  codec: ProfileRecordCodec,
  params: SaveProfileParams,
): Promise<EncryptedProfileMetadata> {
  const existingEnv = await storage.get(params.principalId, params.profileId);
  const { record, currentVersion } = codec.encryptRecord(params, existingEnv?.record ?? null);
  await storage.put(params.principalId, params.profileId, record, {
    expectedVersion: params.expectedVersion ?? currentVersion,
    ...(existingEnv?.etag !== undefined ? { ifMatchEtag: existingEnv.etag } : {}),
  });
  return extractProfileMetadata(record);
}

export async function loadProfileAsync(
  storage: AsyncProfileStorage,
  codec: ProfileRecordCodec,
  params: LoadProfileParams,
): Promise<LoadedProfile | null> {
  const existing = await storage.get(params.principalId, params.profileId);
  if (!existing) return null;
  assertTenant(existing.record, params.principalId, params.profileId);
  return {
    metadata: extractProfileMetadata(existing.record),
    data: codec.decryptRecord(existing.record, params),
  };
}

export async function getProfileMetadataAsync(
  storage: AsyncProfileStorage,
  principalId: string,
  profileId: string,
): Promise<EncryptedProfileMetadata | null> {
  const existing = await storage.get(principalId, profileId);
  if (!existing || existing.record.principalId !== principalId) return null;
  return extractProfileMetadata(existing.record);
}

export async function revokeProfileAsync(
  storage: AsyncProfileStorage,
  principalId: string,
  profileId: string,
  nowMs = Date.now(),
): Promise<EncryptedProfileMetadata | null> {
  const existing = await storage.get(principalId, profileId);
  if (!existing) return null;
  assertTenant(existing.record, principalId, profileId, "cannot revoke another principal's profile");
  const revoked = buildRevokedProfileRecord(existing.record, nowMs);
  await storage.put(principalId, profileId, revoked, {
    expectedVersion: existing.record.version,
    ...(existing.etag !== undefined ? { ifMatchEtag: existing.etag } : {}),
  });
  return extractProfileMetadata(revoked);
}

export async function deleteProfileAsync(
  storage: AsyncProfileStorage,
  principalId: string,
  profileId: string,
): Promise<boolean> {
  const existing = await storage.get(principalId, profileId);
  if (!existing) return false;
  assertTenant(existing.record, principalId, profileId, "cannot delete another principal's profile");
  return storage.delete(principalId, profileId);
}
