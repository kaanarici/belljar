// SPDX-License-Identifier: Apache-2.0
// Blind injection: places a secret on matching outbound requests outside page renderer JS.
import type http from "node:http";
import type { SecretInjectionRule } from "@belljar/contracts/secrets";

/** One secret to place on a matching request. Never logged, receipted, or handed to page script. */
export interface BlindInjectionEntry {
  readonly secretName: string;
  readonly value: string;
  readonly rule: SecretInjectionRule;
  readonly allowedOrigins: readonly string[];
  readonly principalId?: string;
}

export interface FetchHeader {
  name: string;
  value: string;
}

/** Exact origin, then path prefix on a segment boundary (`/api` never matches `/api-evil`), then method. */
export function matchesBlindRule(url: URL, method: string, entry: BlindInjectionEntry): boolean {
  if (!entry.allowedOrigins.includes(url.origin)) return false;
  const { pathPrefixes, methods } = entry.rule;
  if (pathPrefixes?.length) {
    const path = url.pathname;
    const hit = pathPrefixes.some(
      (prefix) => prefix === "/" || path === prefix || path.startsWith(`${prefix}/`),
    );
    if (!hit) return false;
  }
  if (methods?.length && !methods.includes(method.toUpperCase())) return false;
  return true;
}

function matching(url: URL, method: string, entries: readonly BlindInjectionEntry[]): BlindInjectionEntry[] {
  return entries.filter((entry) => matchesBlindRule(url, method, entry));
}

/** `name=value` pairs of one or more `Cookie` header values, in order. */
function parseCookiePairs(values: readonly string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const value of values) {
    for (const part of value.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      pairs.push(eq === -1 ? ["", trimmed] : [trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1)]);
    }
  }
  return pairs;
}

function formatCookiePairs(pairs: ReadonlyArray<[string, string]>): string {
  return pairs.map(([name, value]) => (name ? `${name}=${value}` : value)).join("; ");
}

/**
 * Header writes and cookie replacements for the matching entries, in entry order. Pure: the caller decides
 * how to place them, so the plaintext only ever lands on the outbound header set.
 */
function plan(matches: readonly BlindInjectionEntry[]): {
  headers: Map<string, { name: string; value: string }>;
  cookies: Map<string, string>;
} {
  const headers = new Map<string, { name: string; value: string }>();
  const cookies = new Map<string, string>();
  for (const entry of matches) {
    const target = entry.rule.target;
    if (target.kind === "header") {
      headers.set(target.name.toLowerCase(), {
        name: target.name,
        value: `${target.prefix ?? ""}${entry.value}`,
      });
    } else {
      cookies.set(target.name, entry.value);
    }
  }
  return { headers, cookies };
}

function mergeCookies(existing: readonly string[], cookies: ReadonlyMap<string, string>): string {
  const kept = parseCookiePairs(existing).filter(([name]) => !cookies.has(name));
  return formatCookiePairs([...kept, ...cookies.entries()]);
}

/**
 * Applies matching entries onto a Node outgoing header set in place (plain `http://` in the broker).
 * Returns true when at least one entry was injected.
 */
export function applyBlindInjectionsToHttpHeaders(
  headers: http.OutgoingHttpHeaders,
  url: URL,
  method: string,
  entries: readonly BlindInjectionEntry[],
): boolean {
  const matches = matching(url, method, entries);
  if (matches.length === 0) return false;
  const { headers: writes, cookies } = plan(matches);
  for (const [lower, write] of writes) {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) delete headers[key];
    headers[lower] = write.value;
  }
  if (cookies.size > 0) {
    const existing: string[] = [];
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== "cookie") continue;
      const value = headers[key];
      if (Array.isArray(value)) existing.push(...value.map(String));
      else if (value !== undefined) existing.push(String(value));
      delete headers[key];
    }
    headers.cookie = mergeCookies(existing, cookies);
  }
  return true;
}

/**
 * Merges matching entries onto a paused CDP request's headers (`https://` via `Fetch.continueRequest`).
 * Returns the full header list to continue with, or `null` when nothing matches.
 */
export function applyBlindInjectionsToFetchHeaders(
  base: Record<string, string>,
  url: URL,
  method: string,
  entries: readonly BlindInjectionEntry[],
): FetchHeader[] | null {
  const matches = matching(url, method, entries);
  if (matches.length === 0) return null;
  const { headers: writes, cookies } = plan(matches);
  const out: FetchHeader[] = [];
  const existingCookies: string[] = [];
  for (const [name, value] of Object.entries(base)) {
    const lower = name.toLowerCase();
    if (writes.has(lower)) continue;
    if (cookies.size > 0 && lower === "cookie") {
      existingCookies.push(value);
      continue;
    }
    out.push({ name, value });
  }
  for (const write of writes.values()) out.push({ name: write.name, value: write.value });
  if (cookies.size > 0) out.push({ name: "Cookie", value: mergeCookies(existingCookies, cookies) });
  return out;
}

/** `FetchHeader[]` back to a record (last write wins, original casing kept). */
export function fetchHeadersToRecord(headers: readonly FetchHeader[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, value } of headers) out[name] = value;
  return out;
}
