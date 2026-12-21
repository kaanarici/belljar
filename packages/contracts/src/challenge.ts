// SPDX-License-Identifier: Apache-2.0
// Opt-in pluggable ChallengeSolver adapter contract, typed lifecycle events, and human-handoff fallback types.
import type { PageSnapshot } from "./runtime.ts";
import type { HandoffDetection, HandoffKind, HandoffReason } from "./session-state.ts";

export const DEFAULT_CHALLENGE_TIMEOUT_MS = 30_000;
export const MIN_CHALLENGE_TIMEOUT_MS = 1_000;
export const MAX_CHALLENGE_TIMEOUT_MS = 120_000;

export type ChallengeLifecycleStage =
  | "challenge.detected"
  | "challenge.solving_started"
  | "challenge.solved"
  | "challenge.failed"
  | "challenge.handoff_required";

export interface ChallengeEvent {
  readonly eventId: string;
  readonly stage: ChallengeLifecycleStage;
  readonly leaseId?: string;
  readonly kind: HandoffKind;
  readonly reason: HandoffReason;
  readonly signal?: string;
  /** Redacted URL (scheme + host + path; query, fragment, and credentials stripped). */
  readonly url: string;
  readonly solverName?: string;
  readonly durationMs?: number;
  readonly detail?: string;
  readonly atMs: number;
}

export interface ChallengeSolveContext {
  readonly detection: HandoffDetection;
  readonly url: string;
  readonly kind: HandoffKind;
  readonly reason: HandoffReason;
  readonly signal?: string;
  readonly timeoutMs: number;
  readonly abortSignal: AbortSignal;
  /** Re-runs Belljar's challenge detector against the live page. */
  readonly inspect: () => Promise<HandoffDetection>;
  /** Takes an interactive snapshot of the live page. */
  readonly snapshot: () => Promise<PageSnapshot>;
  /** Captures a screenshot of the current viewport. */
  readonly screenshot: () => Promise<{ readonly data: Uint8Array; readonly mimeType: string }>;
  /** Evaluates an isolated-world expression on the active frame. */
  readonly evalIsolated: <T = unknown>(expression: string) => Promise<T>;
}

export type ChallengeSolveResult =
  | { readonly status: "solved"; readonly detail?: string }
  | { readonly status: "unsolved"; readonly detail?: string }
  | { readonly status: "fallback_to_human"; readonly detail?: string };

/** User-supplied adapter hook for handling detected challenges; Belljar ships zero built-in solvers. */
export interface ChallengeSolver {
  readonly name: string;
  /** Optional filter: return false to skip this adapter and proceed straight to human handoff. */
  canHandle?: (detection: HandoffDetection) => boolean;
  solve(context: ChallengeSolveContext): Promise<ChallengeSolveResult>;
}

export interface ChallengeLiveViewOptions {
  readonly ttlMs?: number;
  readonly quality?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
}

export interface HandleChallengeOptions {
  readonly solver?: ChallengeSolver;
  /** Bounded solver timeout in ms (default 30_000, clamped to 1_000..120_000). */
  readonly timeoutMs?: number;
  /** Invoked synchronously for each typed lifecycle event in emission order. */
  readonly onEvent?: (event: ChallengeEvent) => void;
  /**
   * Optional human-handoff fallback invoked after `challenge.handoff_required` whenever no solver
   * handles or resolves the challenge. Reuses Belljar's fenced interactive live-view handoff.
   */
  readonly onHumanHandoff?: (
    detection: HandoffDetection,
    view: { readonly url: string; readonly expiresAtMs: number },
  ) => Promise<"resume" | "cancel">;
  readonly liveView?: ChallengeLiveViewOptions;
}

export type HandleChallengeOutcome =
  | "none"
  | "solved_by_adapter"
  | "resolved_by_human"
  | "unsolved"
  | "cancelled";

export interface HandleChallengeResult {
  readonly detected: boolean;
  readonly resolved: boolean;
  readonly outcome: HandleChallengeOutcome;
  readonly detection: HandoffDetection;
  readonly events: readonly ChallengeEvent[];
  readonly solverName?: string;
  readonly detail?: string;
}

const HIGH_ENTROPY_SEGMENT_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}|[0-9a-fA-F]{24,}|(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{24,})$/;
const EMBEDDED_URL_RE = /https?:\/\/[^\s"'<>]+/gi;

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i];
  }
  return out;
}

/** Strips userinfo, query params, fragments, and opaque token path segments before recording challenge events. */
export function redactChallengeUrl(raw: string): string {
  if (!raw) return "";
  const parsed = URL.parse(raw);
  if (!parsed) return "";
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const safePath = parsed.pathname
      .split("/")
      .map((seg) => (HIGH_ENTROPY_SEGMENT_RE.test(seg) ? "[redacted]" : seg))
      .join("/");
    return `${parsed.protocol}//${parsed.host}${safePath}`;
  }
  if (parsed.protocol === "about:") return `${parsed.protocol}${parsed.pathname}`;
  return parsed.protocol;
}

/** Redacts embedded URLs, strips control characters, and bounds free-text challenge details. */
export function redactChallengeText(text: string, maxLen = 256): string {
  const scrubbed = stripControlChars(text).replace(EMBEDDED_URL_RE, (match) => {
    const redacted = redactChallengeUrl(match);
    return redacted || "[redacted-url]";
  });
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen - 3)}...` : scrubbed;
}

/** Bounds and sanitizes a ChallengeSolver adapter name before attaching it to lifecycle events. */
export function sanitizeChallengeSolverName(name: string): string {
  const clean = stripControlChars(name).trim();
  return clean.length > 128 ? clean.slice(0, 128) : clean;
}
