// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  type EgressPolicy,
  HIBERNATION_DEFAULT_TTL_MS,
  HIBERNATION_MAX_TTL_MS,
  type HibernatedSessionHandle,
  type PortableSessionState,
} from "@belljar/contracts";

export type HibernationHandleErrorCode =
  | "invalid_handle"
  | "wrong_principal"
  | "handle_expired"
  | "auth_failed";

export class HibernationHandleError extends Error {
  readonly code: HibernationHandleErrorCode;

  constructor(code: HibernationHandleErrorCode, message: string) {
    super(message);
    this.name = "HibernationHandleError";
    this.code = code;
  }
}

/** Everything a resume needs; only ever stored encrypted inside `HibernatedSessionHandle.token`. */
export interface HibernationPayload {
  state: PortableSessionState;
  /** Non-active tab URLs, in tab order. */
  tabUrls: string[];
  egressPolicy: EgressPolicy;
  memorySnapshotRef?: string;
}

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_INFO = "belljar/hibernate/v1";

export function assertHibernationKey(key: Uint8Array): Uint8Array {
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES) {
    throw new RangeError(`hibernation key must be exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

export function resolveHibernationTtl(ttlMs: number = HIBERNATION_DEFAULT_TTL_MS): number {
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > HIBERNATION_MAX_TTL_MS) {
    throw new RangeError(`hibernation ttlMs must be an integer in 1..${HIBERNATION_MAX_TTL_MS}`);
  }
  return ttlMs;
}

function aad(h: Omit<HibernatedSessionHandle, "token">): Buffer {
  return Buffer.from(
    JSON.stringify([HKDF_INFO, h.version, h.kind, h.principalId, h.url, h.createdAtMs, h.expiresAtMs]),
  );
}

function deriveKey(secretKey: Uint8Array, salt: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", assertHibernationKey(secretKey), salt, HKDF_INFO, KEY_BYTES));
}

function publicUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === "null" ? parsed.protocol : `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

export function sealHibernationHandle(params: {
  kind: HibernatedSessionHandle["kind"];
  principalId: string;
  payload: HibernationPayload;
  secretKey: Uint8Array;
  ttlMs: number;
  nowMs?: number;
}): HibernatedSessionHandle {
  const createdAtMs = params.nowMs ?? Date.now();
  const header = {
    version: 1,
    kind: params.kind,
    principalId: params.principalId,
    url: publicUrl(params.payload.state.url),
    createdAtMs,
    expiresAtMs: createdAtMs + resolveHibernationTtl(params.ttlMs),
  } as const;
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(params.secretKey, salt), iv);
  cipher.setAAD(aad(header));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(params.payload), "utf8"), cipher.final()]);
  const token = Buffer.concat([salt, iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  return { ...header, token };
}

function isHandle(value: unknown): value is HibernatedSessionHandle {
  if (typeof value !== "object" || value === null) return false;
  const h: Partial<Record<keyof HibernatedSessionHandle, unknown>> = value;
  return (
    h.version === 1 &&
    (h.kind === "state" || h.kind === "memory") &&
    typeof h.principalId === "string" &&
    h.principalId.length > 0 &&
    typeof h.url === "string" &&
    Number.isSafeInteger(h.createdAtMs) &&
    Number.isSafeInteger(h.expiresAtMs) &&
    typeof h.token === "string"
  );
}

/** Verifies and decrypts a handle; fails closed with `HibernationHandleError` before any browser work. */
export function openHibernationHandle(
  handle: unknown,
  params: { secretKey: Uint8Array; principalId?: string; nowMs?: number },
): HibernationPayload {
  if (!isHandle(handle)) throw new HibernationHandleError("invalid_handle", "malformed hibernation handle");
  const lifetime = handle.expiresAtMs - handle.createdAtMs;
  if (lifetime < 1 || lifetime > HIBERNATION_MAX_TTL_MS) {
    throw new HibernationHandleError("invalid_handle", "hibernation handle lifetime out of range");
  }
  if (params.principalId !== undefined && params.principalId !== handle.principalId) {
    throw new HibernationHandleError("wrong_principal", "hibernation handle belongs to another principal");
  }
  const raw = Buffer.from(handle.token, "base64url");
  if (raw.byteLength <= SALT_BYTES + IV_BYTES + TAG_BYTES || raw.toString("base64url") !== handle.token) {
    throw new HibernationHandleError("invalid_handle", "malformed hibernation token");
  }
  const salt = raw.subarray(0, SALT_BYTES);
  const iv = raw.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const tag = raw.subarray(SALT_BYTES + IV_BYTES, SALT_BYTES + IV_BYTES + TAG_BYTES);
  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(params.secretKey, salt), iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad(handle));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([
      decipher.update(raw.subarray(SALT_BYTES + IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new HibernationHandleError("auth_failed", "hibernation handle failed authentication");
  }
  if ((params.nowMs ?? Date.now()) > handle.expiresAtMs) {
    throw new HibernationHandleError("handle_expired", "hibernation handle has expired");
  }
  const payload: HibernationPayload = JSON.parse(plaintext);
  return payload;
}
