// SPDX-License-Identifier: Apache-2.0
import { BelljarError } from "./errors.ts";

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

/**
 * Where a proxy-side blind-injected secret is placed on matching outbound requests.
 * `cookie` merges cleanly into the `Cookie` header (never exposed to `document.cookie`);
 * `header` sets a request header with an optional prefix such as `"Bearer "`.
 */
export type BlindInjectionTarget =
  | { readonly kind: "header"; readonly name: string; readonly prefix?: string }
  | { readonly kind: "cookie"; readonly name: string };

/**
 * Scope rule for blind injection. Matching requests receive the secret outside page renderer JS:
 * plain `http://` at `HostEgressBroker`, and `https://` in the browser network process via CDP `Fetch`
 * (preserving stock Chrome TLS fingerprints) after egress/SSRF and initiator-origin checks pass.
 * Note: "blind-only" hides values from page script, snapshots, receipts, and MCP; clients granted
 * raw CDP or Playwright access (`rawCdp`/`playwrightMode`) can still observe browser-level Network events.
 */
export interface SecretInjectionRule {
  readonly target: BlindInjectionTarget;
  /** Optional pathname prefixes (each starting with `/`, matched on segment boundaries). */
  readonly pathPrefixes?: readonly string[];
  /** Optional uppercase HTTP methods (e.g. `["GET", "POST"]`); omitted matches all methods. */
  readonly methods?: readonly string[];
}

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
  /**
   * Optional proxy/network-layer blind injection rule. When set, matching outbound requests carry the secret
   * without exposing it to renderer JS, and DOM fill is refused unless `allowDomFill: true` is also set.
   */
  readonly inject?: SecretInjectionRule;
  /** Allows DOM `fill`/`type` on a secret that also has `inject`. Default false when `inject` is set. */
  readonly allowDomFill?: boolean;
}

export type SecretType = "literal" | "totp";

/** Options accepted when registering a secret. */
export type RegisterSecretOptions = SecretScopeOptions;

/** Public view of a registered secret. Never carries the plaintext value. */
export interface SecretHandle {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly principalId?: string;
  /** Present only for non-literal secrets. */
  readonly type?: "totp";
  /** Present only when proxy/network-layer blind injection is configured (metadata only, never value). */
  readonly inject?: SecretInjectionRule;
  /** True when the secret is blind-inject only and cannot be filled into page DOM. */
  readonly blindOnly?: boolean;
}

export type ExfilEncoding =
  | "raw"
  | "url_encoded"
  /** Percent-escaped more than once, or percent-escaped on top of a JSON escape. */
  | "double_url_encoded"
  | "json_escaped"
  | "base64"
  | "base64url"
  | "hex"
  /** Refused unscanned: the body or the exact headers could not be read, or the body is an escape that never ends. */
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
  | "blind_only_secret"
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
  /** Replaces every raw, encoded, and truncated (`…`) secret variant in `text` with `[REDACTED:<name>]`. */
  redact(text: string): string;
  /** Metadata view for `name` (respecting principal scope), or `undefined` when missing. */
  getHandle?(name: string, principalId?: string): SecretHandle | undefined;
}
