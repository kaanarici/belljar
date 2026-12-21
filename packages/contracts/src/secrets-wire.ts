// SPDX-License-Identifier: Apache-2.0
// Lease-scoped secret wire types and strict fail-closed decoders (`@belljar/contracts/secrets`).

import { isLoopbackHost } from "./http-security.ts";
import { checkAllowedKeys, type DecodeResult, fail, isIntIn, isPlainObject } from "./http-types.ts";
import {
  type BlindInjectionTarget,
  type ExfilAttemptEvent,
  type ExfilEncoding,
  type RegisterSecretOptions,
  type SecretHandle,
  type SecretInjectionRule,
  type SecretResolver,
  type SecretScopeOptions,
  type SecretType,
  SecretVaultError,
  type SecretVaultErrorCode,
} from "./secrets.ts";

export {
  type BlindInjectionTarget,
  type ExfilAttemptEvent,
  type ExfilEncoding,
  type RegisterSecretOptions,
  type SecretHandle,
  type SecretInjectionRule,
  type SecretResolver,
  type SecretScopeOptions,
  type SecretType,
  SecretVaultError,
  type SecretVaultErrorCode,
};

export const MAX_SECRETS_PER_LEASE = 64;
export const MAX_SECRET_VALUE_BYTES = 16 * 1024;
export const MAX_SECRET_ORIGINS = 32;
export const MAX_INJECT_PATH_PREFIXES = 32;
export const MAX_INJECT_METHODS = 12;
export const MAX_INJECT_PREFIX_CHARS = 64;
export const MAX_INJECT_PATH_CHARS = 512;

export const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
export const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
export const HTTP_METHOD_RE = /^[A-Z]{2,16}$/;
/**
 * Headers forbidden for blind header injection: hop-by-hop/framing/routing/proxy headers,
 * security fetch metadata, and `Cookie`/`Set-Cookie` (cookies must use `{ kind: "cookie" }`).
 */
export const FORBIDDEN_INJECT_HEADER_RE =
  /^(?::.*|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*|cookie|set-cookie|origin|referer|sec-.*)$/i;

const ENCODED_PATH_TRICK_RE = /%(?:2e|2f|5c)/i;

function hasForbiddenHeaderChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code !== 0x09 && (code < 0x20 || code > 0x7e)) return true;
  }
  return false;
}

function hasForbiddenCookieValueChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e || code === 0x3b || code === 0x2c || code === 0x5c || code === 0x22) {
      return true;
    }
  }
  return false;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface RegisterLeaseSecretRequest {
  readonly name: string;
  readonly value: string;
  readonly allowedOrigins: readonly string[];
  readonly minLength?: number;
  readonly type?: SecretType;
  readonly inject?: SecretInjectionRule;
  readonly allowDomFill?: boolean;
}

export interface ListLeaseSecretsReply {
  readonly secrets: readonly SecretHandle[];
}

export interface DeleteLeaseSecretReply {
  readonly deleted: boolean;
  readonly name: string;
}

export function isValidSecretName(raw: unknown): raw is string {
  return typeof raw === "string" && SECRET_NAME_RE.test(raw);
}

const INJECT_RULE_KEYS = new Set(["target", "pathPrefixes", "methods"]);
const HEADER_TARGET_KEYS = new Set(["kind", "name", "prefix"]);
const COOKIE_TARGET_KEYS = new Set(["kind", "name"]);
const REGISTER_KEYS = new Set([
  "name",
  "value",
  "allowedOrigins",
  "minLength",
  "type",
  "inject",
  "allowDomFill",
]);

function decodeInjectionTarget(raw: unknown): DecodeResult<BlindInjectionTarget> {
  if (!isPlainObject(raw)) return fail("invalid_inject_target");
  if (raw.kind === "header") {
    const unknown = checkAllowedKeys(raw, HEADER_TARGET_KEYS);
    if (unknown) return fail(unknown);
    if (typeof raw.name !== "string" || !HEADER_NAME_RE.test(raw.name)) return fail("invalid_inject_header");
    if (FORBIDDEN_INJECT_HEADER_RE.test(raw.name)) return fail("forbidden_inject_header");
    if (raw.prefix !== undefined) {
      if (
        typeof raw.prefix !== "string" ||
        raw.prefix.length > MAX_INJECT_PREFIX_CHARS ||
        hasForbiddenHeaderChars(raw.prefix)
      ) {
        return fail("invalid_inject_prefix");
      }
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: "header",
        name: raw.name,
        ...(raw.prefix !== undefined ? { prefix: raw.prefix } : {}),
      }),
    };
  }
  if (raw.kind === "cookie") {
    const unknown = checkAllowedKeys(raw, COOKIE_TARGET_KEYS);
    if (unknown) return fail(unknown);
    if (typeof raw.name !== "string" || !COOKIE_NAME_RE.test(raw.name)) return fail("invalid_inject_cookie");
    return { ok: true, value: Object.freeze({ kind: "cookie", name: raw.name }) };
  }
  return fail("invalid_inject_kind");
}

function normalizePathPrefix(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_INJECT_PATH_CHARS) return null;
  if (!raw.startsWith("/") || hasControlChars(raw) || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  if (raw.includes("\\") || raw.includes("//") || ENCODED_PATH_TRICK_RE.test(raw)) return null;
  const segments = raw.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  return raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

/** Validates and freezes a `SecretInjectionRule`, refusing forbidden headers, traversal, or control chars. */
export function validateSecretInjectionRule(raw: unknown): DecodeResult<SecretInjectionRule> {
  if (!isPlainObject(raw)) return fail("invalid_inject_rule");
  const unknown = checkAllowedKeys(raw, INJECT_RULE_KEYS);
  if (unknown) return fail(unknown);
  const target = decodeInjectionTarget(raw.target);
  if (!target.ok) return target;

  let pathPrefixes: readonly string[] | undefined;
  if (raw.pathPrefixes !== undefined) {
    if (
      !Array.isArray(raw.pathPrefixes) ||
      raw.pathPrefixes.length === 0 ||
      raw.pathPrefixes.length > MAX_INJECT_PATH_PREFIXES
    ) {
      return fail("invalid_inject_pathPrefixes");
    }
    const normalized: string[] = [];
    for (const item of raw.pathPrefixes) {
      const prefix = normalizePathPrefix(item);
      if (prefix === null) return fail("invalid_inject_pathPrefixes");
      if (!normalized.includes(prefix)) normalized.push(prefix);
    }
    pathPrefixes = Object.freeze(normalized);
  }

  let methods: readonly string[] | undefined;
  if (raw.methods !== undefined) {
    if (!Array.isArray(raw.methods) || raw.methods.length === 0 || raw.methods.length > MAX_INJECT_METHODS) {
      return fail("invalid_inject_methods");
    }
    const normalized: string[] = [];
    for (const item of raw.methods) {
      if (typeof item !== "string") return fail("invalid_inject_methods");
      const upper = item.trim().toUpperCase();
      if (!HTTP_METHOD_RE.test(upper)) return fail("invalid_inject_methods");
      if (!normalized.includes(upper)) normalized.push(upper);
    }
    methods = Object.freeze(normalized);
  }

  return {
    ok: true,
    value: Object.freeze({
      target: target.value,
      ...(pathPrefixes ? { pathPrefixes } : {}),
      ...(methods ? { methods } : {}),
    }),
  };
}

/** Validates a plaintext value against a blind injection target (no CRLF/NUL; cookies stay RFC 6265 safe). */
export function validateBlindInjectValue(value: string, target: BlindInjectionTarget): string | null {
  if (hasForbiddenHeaderChars(value)) return "invalid_inject_value_chars";
  if (target.kind === "cookie" && hasForbiddenCookieValueChars(value)) return "invalid_inject_cookie_value";
  return null;
}

function canonicalOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("*")) return null;
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const parsed = URL.parse(trimmed);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  if (
    parsed.origin !==
    trimmed
      .toLowerCase()
      .replace(/:(80|443)$/, (m, port) =>
        (parsed.protocol === "http:" && port === "80") || (parsed.protocol === "https:" && port === "443")
          ? ""
          : m,
      )
  ) {
    return null;
  }
  return parsed.origin;
}

function isInsecureBlindOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (!parsed || parsed.protocol === "https:") return false;
  return !isLoopbackHost(parsed.hostname);
}

/** Strict wire decoder for `POST /v1/leases/:id/secrets` and manifest validation. */
export function decodeRegisterLeaseSecretRequest(raw: unknown): DecodeResult<RegisterLeaseSecretRequest> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  const unknown = checkAllowedKeys(raw, REGISTER_KEYS);
  if (unknown) return fail(unknown);
  if (!isValidSecretName(raw.name)) return fail("invalid_secret_name");
  if (typeof raw.value !== "string" || raw.value.length === 0) return fail("invalid_secret_value");
  if (Buffer.byteLength(raw.value, "utf8") > MAX_SECRET_VALUE_BYTES) return fail("secret_value_too_large");

  if (
    !Array.isArray(raw.allowedOrigins) ||
    raw.allowedOrigins.length === 0 ||
    raw.allowedOrigins.length > MAX_SECRET_ORIGINS
  ) {
    return fail("invalid_allowedOrigins");
  }
  const allowedOrigins: string[] = [];
  for (const item of raw.allowedOrigins) {
    const origin = canonicalOrigin(item);
    if (origin === null) return fail("invalid_allowedOrigins");
    if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
  }

  if (raw.minLength !== undefined && !isIntIn(raw.minLength, 1, 1024)) {
    return fail("invalid_minLength");
  }
  if (raw.type !== undefined && raw.type !== "literal" && raw.type !== "totp") {
    return fail("invalid_secret_type");
  }
  if (raw.allowDomFill !== undefined && typeof raw.allowDomFill !== "boolean") {
    return fail("invalid_allowDomFill");
  }

  let inject: SecretInjectionRule | undefined;
  if (raw.inject !== undefined) {
    if (raw.type === "totp") return fail("totp_cannot_blind_inject");
    if (allowedOrigins.some(isInsecureBlindOrigin)) return fail("invalid_inject_insecure_origin");
    const rule = validateSecretInjectionRule(raw.inject);
    if (!rule.ok) return rule;
    const badVal = validateBlindInjectValue(raw.value, rule.value.target);
    if (badVal) return fail(badVal);
    inject = rule.value;
  }

  return {
    ok: true,
    value: {
      name: raw.name,
      value: raw.value,
      allowedOrigins,
      ...(raw.minLength !== undefined ? { minLength: raw.minLength } : {}),
      ...(raw.type !== undefined ? { type: raw.type } : {}),
      ...(inject ? { inject } : {}),
      ...(raw.allowDomFill !== undefined ? { allowDomFill: raw.allowDomFill } : {}),
    },
  };
}
