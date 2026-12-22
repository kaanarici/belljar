// SPDX-License-Identifier: Apache-2.0

import type { JavaScriptDialogEvent } from "./dialogs.ts";
import type { EgressPolicy } from "./egress-policy.ts";
import type { HookAuditEntry } from "./hook-audit.ts";
import type { HumanizeOptions } from "./render-profile.ts";
import type { CapturedApiExchange, HandoffDetection, WebMcpToolDescriptor } from "./session-state.ts";
import type { ActionReceipt, NetworkReceipt, TerminalOutcome } from "./types.ts";

export type { HumanizeOptions };

export interface SnapshotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotNode {
  ref: string;
  role: string;
  tag: string;
  name?: string;
  signature?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  shadowDepth?: number;
  framePath?: string[];
  rect?: SnapshotRect;
}

export interface SnapshotNodeQuery {
  role?: string;
  name?: string | RegExp;
  tag?: string;
  exact?: boolean;
  caseSensitive?: boolean;
}

/** What a snapshot says on every surface; the SDK adds `find` and `findAll`. */
export interface SnapshotCatalogResult {
  snapshotId: number;
  url: string;
  title: string;
  tree: string;
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  interactiveCount: number;
  diffMode: "full" | "diff";
  estimatedTokens: number;
  savedTokens: number;
  webMcpTools: WebMcpToolDescriptor[];
  snapshotMs: number;
  capturedAtMs: number;
  cursor?: number;
  /** Something of the page is left out, because of `maxNodes` or `budgetTokens`. */
  truncated?: boolean;
  searchMatch?: SnapshotSearchMatchWire;
  provenance?: SnapshotProvenanceSummary;
}

export interface SnapshotSearchMatchWire {
  readonly matchText: string;
  readonly totalLines: number;
  readonly matchedLines: number;
  /** The page goes on after what was read, or not every match fits. The last line says which. */
  readonly truncated: boolean;
}

export interface SnapshotProvenanceSummary {
  readonly origin: string;
  readonly frameCount: number;
  readonly linkCount: number;
  readonly refCount: number;
}

export interface PageSnapshot extends SnapshotCatalogResult {
  find(query: SnapshotNodeQuery): SnapshotNode | undefined;
  findAll(query: SnapshotNodeQuery): SnapshotNode[];
}

export interface SnapshotOptions {
  /** 500 unless there is a `query`, which reads up to 10,000. */
  maxNodes?: number;
  maxTextLength?: number;
  includeText?: boolean;
  /** Show controls with their ancestors and the page header. Full and interactive diffs are independent. */
  interactive?: boolean;
  diff?: boolean;
  query?: string;
  resetDiff?: boolean;
  budgetTokens?: number;
  readOnly?: boolean;
  signal?: AbortSignal;
}

export interface ExtractFieldSpec {
  selector: string;
  attr?: string;
  all?: boolean;
}

export type ActionEffect = "confirmed" | "partial" | "unverifiable" | "suspected_noop" | "refused";

export type ActionRefusalReason =
  | "stale_snapshot"
  | "ambiguous_ref"
  | "node_detached"
  | "target_not_found"
  | "target_disabled"
  | "target_invisible"
  | "target_unstable"
  | "target_occluded"
  | "human_activity_yield"
  | "idempotency_conflict"
  | "idempotency_ledger_full"
  | "unsupported_op"
  /** A `press` of a key that no keyboard has. */
  | "unknown_key"
  | "expect_unmet"
  | "server_rejected"
  | "hook_denied"
  | "controller_busy"
  /** The caller's expected writer turn is no longer current: another writer acted or a handoff began. */
  | "stale_turn"
  | "secret_origin_refused"
  /** An `upload` file is outside every allowed upload root, traverses with `..`, or is not a regular file. */
  | "upload_path_refused";

/** Viewport CSS pixel coordinates of the top-level page; dispatched as-is, with no element resolution. */
export interface ActionPointTarget {
  x: number;
  y: number;
  ref?: never;
}

/**
 * A semantic target resolved against the session's latest snapshot: exactly one interactive node must
 * match (`target_not_found` when none, `ambiguous_ref` when several). `name` matches case-insensitively,
 * as a substring unless `exact` is set.
 */
export interface ActionQueryTarget {
  role?: string;
  name?: string;
  exact?: boolean;
  ref?: never;
}

export type ActionTarget = string | SnapshotNode | ActionPointTarget | ActionQueryTarget;

export interface ActionRequestExpectation {
  method?: string;
  /** Substring of, or pattern tested against, the request path plus query. */
  path?: string | RegExp;
  /** Wire form of a `RegExp` path (remote sessions send this; max 500 chars). */
  pathPattern?: string;
  pathFlags?: string;
  origin?: string;
  /** Status class or exact code. Defaults to any status below 400. */
  status?: "2xx" | "3xx" | "4xx" | "5xx" | number;
}

/** Postcondition that must be observed within `settleMaxMs` before an action counts as confirmed. */
export interface ActionExpectation {
  request?: ActionRequestExpectation;
  urlContains?: string;
  textContains?: string;
}

export interface ObservedActionRequest {
  method: string;
  url: string;
  status: number;
}

export interface ActionEvidence {
  valueReadback?: string;
  checkedFlipped?: boolean;
  urlChanged?: boolean;
  domMutated?: boolean;
  focusChanged?: boolean;
  requestMatched?: ObservedActionRequest;
  /** The page answered the input with an `alert`. Its text is among the receipt's `dialogs`. */
  alertRaised?: boolean;
  serverRejected?: ObservedActionRequest;
  expectMiss?: {
    expected: string;
    closestRequest?: { method: string; url: string; status?: number };
  };
  reason?: string;
}

/**
 * Literal text, or `secret`: the name of a vault secret resolved to plaintext only for the page's
 * current origin at dispatch time. Receipts never carry the plaintext.
 */
export type SecretOrLiteral<K extends "value" | "text"> =
  | ({ [P in K]: string } & { secret?: undefined })
  | ({ [P in K]?: undefined } & { secret: string });

export type ActionStep =
  | { op: "goto"; url: string; waitUntil?: "commit" | "domcontentloaded" | "load"; timeoutMs?: number }
  | {
      op: "click";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "hover";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
    }
  | { op: "back" | "forward"; timeoutMs?: number }
  | {
      op: "upload";
      target: ActionTarget;
      /** Absolute paths inside an allowed upload root; `..` segments are refused. */
      files: string[];
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | ({
      op: "fill";
      target: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    } & SecretOrLiteral<"value">)
  | ({
      op: "type";
      target: ActionTarget;
      delayMs?: number;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    } & SecretOrLiteral<"text">)
  | {
      op: "press";
      key: string;
      target?: ActionTarget;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "select";
      target: ActionTarget;
      value: string;
      snapshotId?: number;
      timeoutMs?: number;
      expect?: ActionExpectation;
    }
  | {
      op: "scroll";
      target?: ActionTarget;
      y?: number;
      deltaY?: number;
      snapshotId?: number;
      timeoutMs?: number;
    }
  | {
      op: "waitFor";
      selector?: string;
      text?: string;
      networkIdle?: boolean;
      idleMs?: number;
      timeoutMs?: number;
    }
  | { op: "extract"; selector?: string; schema?: Record<string, ExtractFieldSpec>; all?: boolean }
  | { op: "eval"; fn: string };

export interface StepReceipt {
  index: number;
  op: ActionStep["op"];
  target?: string;
  durationMs: number;
  settledMs?: number;
  ok: boolean;
  outcome?: TerminalOutcome;
  effect?: ActionEffect;
  evidence?: ActionEvidence;
  /** Observed main-frame URL after this step completed, when captured. */
  url?: string;
  rerenderSurvived?: boolean;
  value?: unknown;
  error?: string;
}

export type ReturnSnapshotMode = "none" | "diff" | "full";

export interface ScriptOptions {
  /** Execution timeout in milliseconds (default: 15_000, max: 30_000). */
  timeoutMs?: number;
  /** Maximum number of page operations allowed in one script (default: 50, max: 100). */
  maxOps?: number;
  /** Maximum log entries captured (default: 100, max: 100). */
  maxLogs?: number;
  /** Maximum serialized result size in bytes (default: 262_144 = 256 KiB). */
  maxResultBytes?: number;
}

export type ScriptErrorCode =
  | "sandbox_violation"
  | "max_ops_exceeded"
  | "timeout"
  | "result_too_large"
  | "capability_denied"
  | "lease_closed"
  | "runtime_error";

export interface ScriptResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: string;
  errorCode?: ScriptErrorCode;
  logs: string[];
  opsExecuted: number;
  durationMs: number;
}

interface ActionRunOptions {
  snapshotId?: number;
  settle?: boolean;
  settleQuietMs?: number;
  settleMaxMs?: number;
  checkHandoff?: boolean;
  expectedHumanInteractionSeq?: number;
  /** Writer turn the caller observed; a newer turn (anyone else wrote, paused or took back) refuses before input. */
  expectedTurn?: number;
  idempotencyKey?: string;
  throwOnRefusal?: boolean;
  /**
   * Speculatively push a post-settle snapshot (`"diff"` Myers diff or `"full"`) inline
   * inside the receipt, eliminating a separate `snapshot()` round trip.
   */
  returnSnapshot?: ReturnSnapshotMode;
  returnSnapshotOptions?: Omit<SnapshotOptions, "diff">;
  /** Overrides session-level humanized input physics for the action or every step in the batch. */
  humanize?: boolean | HumanizeOptions;
  signal?: AbortSignal;
}

export interface ActOptions extends ActionRunOptions {
  /** Postcondition for mutating ops; a step-level `expect` takes precedence. */
  expect?: ActionExpectation;
}

export interface ActReceipt {
  actionId: string;
  leaseId: string;
  generation: number;
  op: ActionStep["op"];
  target?: string;
  snapshotId?: number;
  durationMs: number;
  settledMs?: number;
  ok: boolean;
  outcome: TerminalOutcome;
  effect: ActionEffect;
  evidence: ActionEvidence;
  rerenderSurvived?: boolean;
  idempotencyKey?: string;
  idempotentReplay?: boolean;
  url: string;
  title: string;
  value?: unknown;
  error?: string;
  handoff?: HandoffDetection;
  snapshot?: PageSnapshot;
  /** Session hook decisions that shaped this action (`session.use()`). */
  hooks?: HookAuditEntry[];
  /** Native JS dialogs answered while this action ran (omitted when none fired). */
  dialogs?: JavaScriptDialogEvent[];
}

export interface BatchRunOptions extends ActionRunOptions {
  stopOnError?: boolean;
}

export interface BatchActionReceipt extends ActionReceipt {
  verb: "batch";
  ok: boolean;
  url: string;
  totalMs: number;
  title: string;
  effect?: ActionEffect;
  evidence?: ActionEvidence;
  idempotencyKey?: string;
  idempotentReplay?: boolean;
  steps: StepReceipt[];
  networkReceipts: NetworkReceipt[];
  apiExchanges: CapturedApiExchange[];
  /** Present when an evidence ring evicted entries past the batch start cursor (receipt lists are incomplete). */
  evidenceGap?: {
    droppedNetworkReceipts: number;
    droppedApiExchanges: number;
  };
  extracted?: Record<string, unknown>;
  handoff?: HandoffDetection;
  snapshot?: PageSnapshot;
  hooks?: HookAuditEntry[];
  /** Native JS dialogs answered while the batch ran (omitted when none fired). */
  dialogs?: JavaScriptDialogEvent[];
}

export function attachSnapshotHelpers<T extends Pick<PageSnapshot, "nodes"> & Partial<PageSnapshot>>(
  base: T,
): T & Pick<PageSnapshot, "find" | "findAll"> {
  if (!base || typeof base !== "object" || !base.nodes || typeof base.nodes !== "object")
    return base as T & Pick<PageSnapshot, "find" | "findAll">;
  const norm = (v: unknown, ci = true): string => {
    const s = String(v ?? "")
      .trim()
      .replace(/\s+/g, " ");
    return ci ? s.toLowerCase() : s;
  };
  const findAll = (q: SnapshotNodeQuery): SnapshotNode[] => {
    const ci = !q?.caseSensitive;
    const role = q?.role !== undefined ? norm(q.role) : undefined;
    const tag = q?.tag !== undefined ? norm(q.tag) : undefined;
    const re =
      q?.name instanceof RegExp ? new RegExp(q.name.source, q.name.flags.replace(/[gy]/g, "")) : null;
    const needle = q?.name !== undefined && !re ? norm(q.name, ci) : undefined;
    return Object.values(base.nodes).filter((node) => {
      if (!node || typeof node !== "object") return false;
      if (role !== undefined && norm(node.role) !== role) return false;
      if (tag !== undefined && norm(node.tag) !== tag) return false;
      if (re) return re.test(norm(node.name, false));
      if (needle === undefined) return true;
      const label = norm(node.name, ci);
      return q.exact ? label === needle : label.includes(needle);
    });
  };
  const find = (q: SnapshotNodeQuery): SnapshotNode | undefined => {
    const matches = findAll(q);
    if (matches.length <= 1 || !q || typeof q.name !== "string" || q.exact) return matches[0];
    return findAll({ ...q, exact: true })[0] ?? matches[0];
  };
  Object.defineProperties(base, {
    find: { value: find, enumerable: false, configurable: true, writable: false },
    findAll: { value: findAll, enumerable: false, configurable: true, writable: false },
  });
  return base as T & Pick<PageSnapshot, "find" | "findAll">;
}

export interface ForkSessionOptions {
  /** Must be no wider than the parent's policy; defaults to the parent's policy. */
  egressPolicy?: EgressPolicy;
  ttlMs?: number;
  count?: number;
}

export interface ForkSessionMetadata {
  parentLeaseId: string;
  forkedAtMs: number;
}
