// SPDX-License-Identifier: Apache-2.0
import { BelljarError } from "./errors.ts";
import {
  type Check,
  type DecodeResult,
  decode,
  int,
  list,
  map,
  object,
  oneOf,
  refuse,
  text,
} from "./shape.ts";

/**
 * Secret handles and the egress exfiltration tripwire.
 *
 * A registered secret is only ever resolved to plaintext for a page on one of its allowed origins (and,
 * when scoped, for its principal), and every outbound HTTP request to any other origin is scanned in full
 * for the secret in raw, URL-encoded, double-URL-encoded, base64, and base64url form. While any secret is
 * registered, WebSockets are refused to every origin that is not allowed for every registered secret,
 * because their frames cannot be scanned. This is a defense-in-depth tripwire for plaintext and
 * common-encoding leakage; it is not full JavaScript taint tracking and cannot see a secret that page
 * script has hashed, encrypted, split, or otherwise transformed.
 */

export interface SecretScopeOptions {
  /** Origins (`https://example.com`) the secret may be filled on and sent to. Wildcards are refused. */
  readonly allowedOrigins: readonly string[];
  /** Minimum plaintext length; shorter secrets are refused to keep the tripwire free of false positives. Default 6. */
  readonly minLength?: number;
  /** When set, only sessions opened for this principal can fill the secret; others see `unknown_secret`. */
  readonly principalId?: string;
  /**
   * `literal` (default) stores the value as-is. `totp` stores an RFC 6238 base32 seed (SHA-1, 30s, 6 digits):
   * resolving it yields the current code, which joins the tripwire and redaction set; the seed never leaves.
   */
  readonly type?: SecretType;
}

export type SecretType = "literal" | "totp";

/** Options accepted when registering a secret. */
export type RegisterSecretOptions = Omit<SecretScopeOptions, "principalId">;

/** Public view of a registered secret. Never carries the plaintext value. */
export interface SecretHandle {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly principalId?: string;
  /** Present only for non-literal secrets. */
  readonly type?: "totp";
}

export type ExfilEncoding =
  | "raw"
  | "url_encoded"
  /** Percent-escaped more than once, or on top of a JSON escape. */
  | "double_url_encoded"
  | "json_escaped"
  | "base64"
  | "base64url"
  | "hex"
  /** Refused unscanned: the body, or a header that may hold a copy, could not be read. */
  | "unscannable";

export interface ExfilAttemptEvent {
  readonly secretName: string;
  readonly targetOrigin: string;
  /** Request URL with every registered secret variant replaced by `[REDACTED:<name>]`. */
  readonly url: string;
  readonly location: "url" | "header" | "body";
  readonly encoding: ExfilEncoding;
  readonly timestampMs: number;
}

export type SecretVaultErrorCode =
  | "unknown_secret"
  | "origin_not_allowed"
  | "invalid_secret"
  | "secret_limit_exceeded"
  /** The session's egress path has no tripwire wired to this vault, so a secret would leak unscanned. */
  | "tripwire_unavailable";

export class SecretVaultError extends BelljarError {
  readonly code: SecretVaultErrorCode;

  constructor(code: SecretVaultErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "SecretVaultError";
    this.code = code;
  }
}

/** What the action executor needs from a vault; keeps `runtime` independent of `engine`. */
export interface SecretResolver {
  /** Number of registered secrets; `0` lets callers skip redaction entirely. */
  readonly size: number;
  /**
   * Returns the plaintext for a page on `currentOrigin` in a session owned by `principalId`, or throws
   * `SecretVaultError` (fail closed). A principal-scoped secret looks unknown to every other principal.
   */
  resolveForOrigin(name: string, currentOrigin: string, principalId?: string): string;
  /**
   * Replaces every copy of a secret in `text` with `[REDACTED:<name>]`: raw, encoded, cut off (`…`), or as somebody
   * still reads it, in capitals or in groups.
   */
  redact(text: string): string;
  /** `redact` for texts that stand beside each other, where a secret may take up several: a field for each digit. */
  redactRow(texts: readonly string[]): string[];
  /** Metadata view for `name` (respecting principal scope), or `undefined` when missing. */
  getHandle?(name: string, principalId?: string): SecretHandle | undefined;
}

export const MAX_SECRETS_PER_LEASE = 64;
export const MAX_SECRET_VALUE_BYTES = 16 * 1024;

export type RegisterLeaseSecretRequest = RegisterSecretOptions & {
  readonly name: string;
  readonly value: string;
};

export interface ListLeaseSecretsReply {
  readonly secrets: readonly SecretHandle[];
}

export interface DeleteLeaseSecretReply {
  readonly deleted: boolean;
  readonly name: string;
}

export const secretName = text(64, /^[A-Za-z0-9_.-]+$/);
export const isValidSecretName = (raw: unknown): raw is string => secretName(raw) !== undefined;

/** An exact `http(s)://host[:port]`: no wildcard, credentials, path, query or fragment. */
export function exactHttpOrigin(raw: string): string | undefined {
  const url = raw.includes("*") ? null : URL.parse(raw);
  const isOrigin = url && /^https?:$/.test(url.protocol) && url.href === `${url.origin}/`;
  return isOrigin && !/[?#@\\]/.test(raw) ? url.origin : undefined;
}

export const secretScope = {
  allowedOrigins: map(list(map(text(2048), exactHttpOrigin), 32, 1), (origins) => [...new Set(origins)]),
  minLength: int(1, 1024),
  type: oneOf("literal", "totp"),
};
const registerSecret: Check<RegisterLeaseSecretRequest> = object<RegisterLeaseSecretRequest>(
  {
    ...secretScope,
    name: (raw) => secretName(raw) ?? refuse("invalid_secret_name"),
    value: (raw) => {
      if (typeof raw !== "string" || raw === "") return refuse("invalid_secret_value");
      return Buffer.byteLength(raw) > MAX_SECRET_VALUE_BYTES ? refuse("secret_value_too_large") : raw;
    },
  },
  { required: ["name", "value", "allowedOrigins"] },
);

/** `POST /v1/leases/:id/secrets`. */
export const decodeRegisterLeaseSecretRequest = (raw: unknown): DecodeResult<RegisterLeaseSecretRequest> =>
  decode(registerSecret, raw);
