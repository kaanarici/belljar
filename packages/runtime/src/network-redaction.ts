// SPDX-License-Identifier: Apache-2.0
import type { SecretResolver } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";

const SECRET_HEADER_PATTERN =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:token|secret|api[-_]?key|key|session|password|passwd|credential)/i;
const URL_BEARING_HEADER_NAMES = new Set(["location", "referer", "referrer"]);
const SECRET_FIELD_PATTERN =
  /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|credential|session|ssn|credit[-_]?card)|^(?:key|auth|sig|signature|code|state)$/i;
const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
]);

export function redactRecordHeaders(headers: Record<string, string | undefined>): {
  headers: Record<string, string>;
  redacted: string[];
  hasAuthHeader: boolean;
} {
  const out: Record<string, string> = {};
  const redacted: string[] = [];
  let hasAuthHeader = false;
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (AUTH_HEADER_NAMES.has(key)) {
      hasAuthHeader = true;
    }
    if (SECRET_HEADER_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
      redacted.push(`header:${key}`);
      continue;
    }
    if (URL_BEARING_HEADER_NAMES.has(key)) {
      const safe = redactUrl(value);
      out[key] = safe;
      if (safe !== value) {
        redacted.push(`header:${key}`);
      }
      continue;
    }
    out[key] = value;
  }
  return { headers: out, redacted, hasAuthHeader };
}

export function sanitizeJsonValue(value: unknown, redactedFields: Set<string>, depth = 0): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      out.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? null
          : sanitizeJsonValue(item, redactedFields, depth + 1),
      );
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_PATTERN.test(key)) {
        redactedFields.add(`body:${key}`);
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeJsonValue(val, redactedFields, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function sanitizeUrlAndQuery(
  rawUrl: string,
  redactedFields: Set<string>,
): { url: string; origin: string; pathname: string; queryParams: Record<string, string> } {
  try {
    const parsed = new URL(rawUrl);
    const queryParams: Record<string, string> = {};
    const sanitizedSearch = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SECRET_FIELD_PATTERN.test(k)) {
        redactedFields.add(`query:${k}`);
        queryParams[k] = "[REDACTED]";
        sanitizedSearch.set(k, "[REDACTED]");
      } else {
        queryParams[k] = v;
        sanitizedSearch.set(k, v);
      }
    }
    const qs = sanitizedSearch.toString();
    const cleanUrl = `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ""}`;
    return {
      url: cleanUrl,
      origin: parsed.origin,
      pathname: parsed.pathname,
      queryParams,
    };
  } catch {
    return { url: rawUrl, origin: "", pathname: "/", queryParams: {} };
  }
}

export function redactVaultText(text: string, vault: SecretResolver | undefined): string {
  return vault && vault.size > 0 ? vault.redact(text) : text;
}

/** Deep-redacts strings inside captured network data when the vault holds active secrets. */
export function redactVaultValue<T>(value: T, vault: SecretResolver | undefined): T {
  if (!vault || vault.size === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return vault.redact(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item)]));
    }
    return v;
  };
  return walk(value) as T;
}
