// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { type ActionStep, writeAtomicPrivateFile } from "@belljar/contracts";
import { SemanticError } from "../semantic/model.ts";

export type ActionCacheDriftPolicy = "fail" | "replan";

export interface ActionCacheKey {
  readonly origin: string;
  readonly pathname: string;
  readonly instruction: string;
}

export interface ActionCacheEntry {
  readonly key: string;
  readonly origin: string;
  readonly pathname: string;
  readonly instruction: string;
  readonly steps: readonly ActionStep[];
  readonly recordedAtMs: number;
}

export interface ActionCacheOptions {
  /** Optional JSON file path persisted via atomic temp+rename writes (0600). */
  readonly filePath?: string;
  /** Default behavior when a cached step fails on a changed page (default: "fail"). */
  readonly onDrift?: ActionCacheDriftPolicy;
  /** Maximum retained entries in FIFO order (default: 500). */
  readonly maxEntries?: number;
  /**
   * Persist literal `fill`/`type` text to `filePath` (default false). Off by default because goals carry
   * emails and passwords; in-memory caches keep literals since nothing reaches disk.
   */
  readonly allowLiteralValues?: boolean;
}

const CACHE_FORMAT_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 500;
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SECRET_MARKER_RE = /\{\{secret:|\[REDACTED:/;
const CACHEABLE_OPS = new Set<string>(["click", "hover", "fill", "type", "select", "press"]);
const SNAPSHOT_REF_RE = /^@e\d+$/;

interface PersistedActionCache {
  readonly version: number;
  readonly entries: readonly ActionCacheEntry[];
}

export function normalizeCacheInstruction(instruction: string): string {
  return instruction.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Builds a normalized cache key from an http(s) page URL and instruction; returns null otherwise. */
export function cacheKeyFromUrl(url: string, instruction: string): ActionCacheKey | null {
  const normalized = normalizeCacheInstruction(instruction);
  if (!normalized) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") return null;
  return { origin: parsed.origin, pathname: parsed.pathname || "/", instruction: normalized };
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new SemanticError("invalid_instruction", "action cache origin is empty");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SemanticError("invalid_instruction", `action cache origin must be http(s): ${raw}`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") {
    throw new SemanticError("invalid_instruction", `action cache origin must be http(s): ${raw}`);
  }
  return parsed.origin;
}

function normalizeKey(key: ActionCacheKey) {
  const origin = normalizeOrigin(key.origin);
  const rawPath = key.pathname.trim();
  const pathname = rawPath ? (rawPath.startsWith("/") ? rawPath : `/${rawPath}`) : "/";
  const instruction = normalizeCacheInstruction(key.instruction);
  if (!instruction) throw new SemanticError("invalid_instruction", "action cache instruction is empty");
  return { encoded: JSON.stringify([origin, pathname, instruction]), origin, pathname, instruction };
}

export function formatActionCacheKey(key: ActionCacheKey): string {
  return normalizeKey(key).encoded;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function validateTextOrSecret(
  op: "fill" | "type",
  literalKey: "value" | "text",
  raw: Record<string, unknown>,
): void {
  const hasLiteral = typeof raw[literalKey] === "string";
  const hasSecret = typeof raw.secret === "string";
  if (hasLiteral === hasSecret) {
    throw new SemanticError("invalid_instruction", `cached ${op} step must specify ${literalKey} or secret`);
  }
  if (hasLiteral && SECRET_MARKER_RE.test(raw[literalKey] as string)) {
    throw new SemanticError("secret_not_authorized", "action cache never stores raw or marked secrets");
  }
  if (hasSecret && !SECRET_NAME_RE.test(raw.secret as string)) {
    throw new SemanticError("secret_not_authorized", `cached ${op} secret handle name is invalid`);
  }
}

function validateCachedStep(raw: unknown): ActionStep {
  if (!isRecord(raw) || typeof raw.op !== "string" || !CACHEABLE_OPS.has(raw.op)) {
    throw new SemanticError("invalid_instruction", "action cache accepts only verified interactive steps");
  }
  if (raw.op === "fill") validateTextOrSecret("fill", "value", raw);
  if (raw.op === "type") validateTextOrSecret("type", "text", raw);
  return structuredClone(raw as unknown as ActionStep);
}

/** Why a verified sequence must not be cached, or undefined when it may be. */
function uncacheableReason(steps: readonly ActionStep[], refuseLiterals: boolean): string | undefined {
  for (const step of steps) {
    const target = "target" in step ? step.target : undefined;
    // Refs are renumbered on every snapshot, so a later replay could click a different element.
    if (typeof target === "string" && SNAPSHOT_REF_RE.test(target)) return "snapshot_ref_target";
    if (isRecord(target) && "ref" in target) return "snapshot_ref_target";
    if (refuseLiterals && ((step.op === "fill" && "value" in step) || (step.op === "type" && "text" in step)))
      return "literal_value";
  }
  return undefined;
}

/**
 * Instruction-keyed cache of verified `ActionStep[]` keyed by `(origin, pathname, normalizedInstruction)`.
 * Secret steps store only vault handle names (never raw secret values), and replay always re-enforces
 * `assertStepSecretAuthorized` against the live snapshot.
 */
export class ActionCache {
  readonly onDrift: ActionCacheDriftPolicy;
  private readonly filePath: string | undefined;
  private readonly maxEntries: number;
  private readonly refuseLiterals: boolean;
  private readonly map = new Map<string, ActionCacheEntry>();
  /** Sequences not cached because they hold snapshot refs or (when persisted) literal values. */
  skipped = 0;

  constructor(options: ActionCacheOptions = {}) {
    this.onDrift = options.onDrift ?? "fail";
    this.filePath = options.filePath?.trim() || undefined;
    const max = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new SemanticError("invalid_instruction", "ActionCache maxEntries must be a positive integer");
    }
    this.maxEntries = max;
    this.refuseLiterals = this.filePath !== undefined && options.allowLiteralValues !== true;
    if (this.filePath && existsSync(this.filePath)) this.loadFromDisk(this.filePath);
  }

  lookup(key: ActionCacheKey): ActionCacheEntry | undefined {
    const entry = this.map.get(normalizeKey(key).encoded);
    return entry ? structuredClone(entry) : undefined;
  }

  /** Stores a verified sequence; returns undefined (and counts `skipped`) when it is unsafe to replay or persist. */
  record(key: ActionCacheKey, steps: readonly ActionStep[]): ActionCacheEntry | undefined {
    if (steps.length === 0) {
      throw new SemanticError("invalid_instruction", "cannot cache an empty step sequence");
    }
    const norm = normalizeKey(key);
    const validated = steps.map((step) => validateCachedStep(step));
    if (uncacheableReason(validated, this.refuseLiterals)) {
      this.skipped++;
      return undefined;
    }
    const entry: ActionCacheEntry = {
      key: norm.encoded,
      origin: norm.origin,
      pathname: norm.pathname,
      instruction: norm.instruction,
      steps: validated,
      recordedAtMs: Date.now(),
    };
    this.map.delete(norm.encoded);
    this.map.set(norm.encoded, entry);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.persist();
    return structuredClone(entry);
  }

  invalidate(key: ActionCacheKey): boolean {
    const removed = this.map.delete(normalizeKey(key).encoded);
    if (removed) this.persist();
    return removed;
  }

  clear(): void {
    if (this.map.size === 0) return;
    this.map.clear();
    this.persist();
  }

  get size(): number {
    return this.map.size;
  }

  entries(): ActionCacheEntry[] {
    return [...this.map.values()].map((e) => structuredClone(e));
  }

  private loadFromDisk(filePath: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      throw new SemanticError(
        "invalid_schema",
        `corrupt action cache file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed) || parsed.version !== CACHE_FORMAT_VERSION || !Array.isArray(parsed.entries)) {
      throw new SemanticError("invalid_schema", `unsupported action cache format in ${filePath}`);
    }
    for (const item of parsed.entries) {
      if (!isRecord(item) || !Array.isArray(item.steps) || item.steps.length === 0) continue;
      if (
        typeof item.origin !== "string" ||
        typeof item.pathname !== "string" ||
        typeof item.instruction !== "string"
      ) {
        continue;
      }
      const norm = normalizeKey({
        origin: item.origin,
        pathname: item.pathname,
        instruction: item.instruction,
      });
      const recordedAtMs =
        typeof item.recordedAtMs === "number" && Number.isFinite(item.recordedAtMs) ? item.recordedAtMs : 0;
      const steps = item.steps.map((s) => validateCachedStep(s));
      if (uncacheableReason(steps, this.refuseLiterals)) continue;
      this.map.set(norm.encoded, {
        key: norm.encoded,
        origin: norm.origin,
        pathname: norm.pathname,
        instruction: norm.instruction,
        steps,
        recordedAtMs,
      });
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedActionCache = {
      version: CACHE_FORMAT_VERSION,
      entries: [...this.map.values()],
    };
    writeAtomicPrivateFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }
}
