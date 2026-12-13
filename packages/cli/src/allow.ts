// SPDX-License-Identifier: Apache-2.0
import { type EgressPolicy, isLoopbackHost } from "@belljar/contracts";

export type AllowParseErrorCode =
  | "allow_required"
  | "invalid_allow"
  | "loopback_refused"
  | "allow_outside_ceiling";

export interface ParseAllowListOptions {
  /** Allow loopback origins (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`). Defaults to false. */
  allowLoopback?: boolean;
  /** Require at least one origin (after applying `ceiling` fallback, if provided). Defaults to false. */
  requireNonEmpty?: boolean;
  /** Operator egress ceiling (`"*"` or `http(s)` origins); requested entries must stay within it. */
  ceiling?: readonly string[];
  /** Label used in error messages (default: `"--allow"`). */
  flagName?: string;
  /** Hint appended when a loopback origin is refused. */
  loopbackHint?: string;
}

export interface ParsedAllowList {
  /** Deduplicated normalized entries (`"*"` and/or `http(s)` origins) in input order. */
  readonly entries: readonly string[];
  readonly allowPublicInternet: boolean;
  readonly allowedOrigins: readonly string[];
  readonly allowLoopbackOrigins: readonly string[];
}

export type ParseAllowListResult =
  | { readonly ok: true; readonly value: ParsedAllowList }
  | {
      readonly ok: false;
      readonly code: AllowParseErrorCode;
      readonly message: string;
      readonly invalidEntries?: readonly string[];
    };

/** Returns true for loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped loopback). */
export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return bare.endsWith(".localhost") || isLoopbackHost(hostname);
}

interface ClassifiedAllowEntry {
  readonly normalized: string;
  readonly isWildcard: boolean;
  readonly isLoopback: boolean;
}

function classifyAllowEntry(raw: string): ClassifiedAllowEntry | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed === "*") return { normalized: "*", isWildcard: true, isLoopback: false };
  const url = URL.parse(trimmed);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
  return {
    normalized: url.origin.toLowerCase(),
    isWildcard: false,
    isLoopback: isLoopbackHostname(url.hostname),
  };
}

/** Normalizes a single `--allow` entry to `"*"` or a lowercased `http(s)` origin, or `null` if invalid. */
export function normalizeAllowOrigin(raw: string): string | null {
  return classifyAllowEntry(raw)?.normalized ?? null;
}

const allowFail = (
  code: AllowParseErrorCode,
  message: string,
  invalidEntries?: readonly string[],
): ParseAllowListResult => ({ ok: false, code, message, ...(invalidEntries ? { invalidEntries } : {}) });

/**
 * Single-owner CLI/MCP `--allow` parser: validates syntax, normalizes `http(s)` origins, enforces an optional
 * operator ceiling, separates loopback from remote origins, and refuses loopback unless `allowLoopback: true`.
 */
export function parseAllowList(
  rawEntries: readonly string[],
  options: ParseAllowListOptions = {},
): ParseAllowListResult {
  const flagName = options.flagName ?? "--allow";
  const allowLoopback = options.allowLoopback === true;
  const loopbackHint = options.loopbackHint ?? "add --allow-loopback-egress";

  const ceiling: string[] = [];
  for (const raw of options.ceiling ?? []) {
    const normalized = normalizeAllowOrigin(raw);
    if (!normalized) {
      return allowFail(
        "invalid_allow",
        `Invalid ${flagName} ceiling: ${JSON.stringify(raw)} (expected an http(s) origin or "*")`,
        [raw],
      );
    }
    if (!ceiling.includes(normalized)) ceiling.push(normalized);
  }

  const inheritedCeiling = rawEntries.length === 0 && ceiling.length > 0;
  const source = inheritedCeiling ? ceiling : rawEntries;
  if (source.length === 0) {
    return options.requireNonEmpty
      ? allowFail(
          "allow_required",
          `${flagName} must list at least one origin (or "*" for the public internet); egress is deny-by-default`,
        )
      : {
          ok: true,
          value: { entries: [], allowPublicInternet: false, allowedOrigins: [], allowLoopbackOrigins: [] },
        };
  }

  const classified: ClassifiedAllowEntry[] = [];
  for (const raw of source) {
    const parsed = classifyAllowEntry(raw);
    if (!parsed) {
      return allowFail(
        "invalid_allow",
        `Invalid ${flagName}: ${JSON.stringify(raw.trim())} (expected an http(s) origin or "*")`,
        [raw],
      );
    }
    classified.push(parsed);
  }

  if (!inheritedCeiling && ceiling.length > 0) {
    const outside = classified
      .filter(
        (e) => !ceiling.includes(e.normalized) && !(!e.isWildcard && !e.isLoopback && ceiling.includes("*")),
      )
      .map((e) => e.normalized);
    if (outside.length > 0) {
      return allowFail(
        "allow_outside_ceiling",
        `${flagName} entries ${outside.join(", ")} exceed the operator --allow ceiling (${ceiling.join(", ")})`,
        outside,
      );
    }
  }

  const entries: string[] = [];
  const allowedOrigins = new Set<string>();
  const allowLoopbackOrigins = new Set<string>();
  let allowPublicInternet = false;
  for (const entry of classified) {
    if (entry.isLoopback && !allowLoopback) {
      return allowFail("loopback_refused", `Loopback origin ${entry.normalized} refused; ${loopbackHint}`, [
        entry.normalized,
      ]);
    }
    if (!entries.includes(entry.normalized)) entries.push(entry.normalized);
    if (entry.isWildcard) allowPublicInternet = true;
    else if (entry.isLoopback) allowLoopbackOrigins.add(entry.normalized);
    else allowedOrigins.add(entry.normalized);
  }

  return {
    ok: true,
    value: {
      entries,
      allowPublicInternet,
      allowedOrigins: [...allowedOrigins],
      allowLoopbackOrigins: [...allowLoopbackOrigins],
    },
  };
}

/** Merges a validated `ParsedAllowList` into an `EgressPolicy` without dropping base policy limits. */
export function buildCliEgressPolicy(parsed: ParsedAllowList, base?: EgressPolicy): EgressPolicy {
  const allowedOrigins = [...new Set([...(base?.allowedOrigins ?? []), ...parsed.allowedOrigins])];
  const allowLoopbackOrigins = [
    ...new Set([...(base?.allowLoopbackOrigins ?? []), ...parsed.allowLoopbackOrigins]),
  ];
  const allowPublicInternet = Boolean(base?.allowPublicInternet) || parsed.allowPublicInternet;
  return {
    ...base,
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(allowLoopbackOrigins.length > 0 ? { allowLoopbackOrigins } : {}),
    ...(allowPublicInternet ? { allowPublicInternet: true } : {}),
  };
}
