// SPDX-License-Identifier: Apache-2.0

import type { ResourceType } from "./egress-policy.ts";
import type { HookAuditEntry, HookDecisionKinds, HookFault, HookName } from "./hook-audit.ts";
import type { CdpCompatibilityMode, LiveViewMode } from "./http-types.ts";
import type { ActionRefusalReason, ActionStep, ActionTarget, ActReceipt, PageSnapshot } from "./runtime.ts";
import type { HandoffDetection } from "./session-state.ts";
import type { ControlRole } from "./types.ts";

export type BeforeActionHookDecision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "replace"; step: ActionStep };

export type AfterActionHookDecision = { kind: "ok" } | { kind: "retry"; step?: ActionStep };

export type RefusalHookDecision = { kind: "retryAt"; target: ActionTarget } | { kind: "giveUp" };

export type GateHookDecision = { kind: "continue" } | { kind: "end" };

export interface FulfillRequestInit {
  status: number;
  headers?: Record<string, string>;
  /** Omitted for empty responses such as 204. */
  body?: string | Uint8Array;
}

export type RequestHookDecision =
  | { kind: "continue" }
  | { kind: "block"; reason?: string }
  | { kind: "setHeaders"; headers: Record<string, string> }
  | ({ kind: "fulfill" } & FulfillRequestInit);

export type HookDecision =
  | BeforeActionHookDecision
  | AfterActionHookDecision
  | RefusalHookDecision
  | GateHookDecision
  | RequestHookDecision;

export type { HookAuditEntry, HookDecisionKinds, HookFault, HookName };

/** Returning nothing means the hook's neutral decision (allow / ok / giveUp / continue). */
export type HookResult<D> = D | undefined | Promise<D | undefined>;

interface HookContextBase {
  /** Aborted on hook timeout or `session.close()`. */
  signal: AbortSignal;
}

export interface BeforeActionHookContext extends HookContextBase {
  step: ActionStep;
  allow(): BeforeActionHookDecision;
  deny(reason: string): BeforeActionHookDecision;
  replace(step: ActionStep): BeforeActionHookDecision;
}

export interface AfterActionHookContext extends HookContextBase {
  step: ActionStep;
  receipt: ActReceipt;
  ok(): AfterActionHookDecision;
  /** Re-runs `step` (or the original step) once; further retries for the same step are ignored. */
  retry(step?: ActionStep): AfterActionHookDecision;
}

export type RefusalHookReason = Extract<
  ActionRefusalReason,
  | "target_not_found"
  | "ambiguous_ref"
  | "stale_snapshot"
  | "target_occluded"
  | "expect_unmet"
  | "target_disabled"
  | "target_invisible"
  | "node_detached"
  | "target_unstable"
>;

/** Every reason `onRefusal` fires for; consumers should test membership here rather than keep a copy. */
export const REFUSAL_HOOK_REASONS: readonly RefusalHookReason[] = [
  "target_not_found",
  "ambiguous_ref",
  "stale_snapshot",
  "target_occluded",
  "expect_unmet",
  "target_disabled",
  "target_invisible",
  "node_detached",
  "target_unstable",
];

export interface RefusalHookContext extends HookContextBase {
  step: ActionStep;
  reason: RefusalHookReason;
  receipt: ActReceipt;
  /** Lazy: nothing is captured unless called. */
  screenshot(): Promise<Uint8Array>;
  snapshot(): Promise<PageSnapshot>;
  retryAt(target: ActionTarget): RefusalHookDecision;
  giveUp(): RefusalHookDecision;
}

export interface GateLiveView {
  readonly url: string;
  readonly token: string;
  readonly expiresAtMs: number;
  close(): Promise<void>;
}

export interface GateCdpEndpoint {
  readonly role: ControlRole;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly expiresAtMs: number;
  close(): Promise<void>;
}

export interface GateHookContext extends HookContextBase {
  detection: HandoffDetection;
  url: string;
  title: string;
  screenshot(): Promise<Uint8Array>;
  snapshot(): Promise<PageSnapshot>;
  openLiveView(options?: { mode?: LiveViewMode; ttlMs?: number }): Promise<GateLiveView>;
  openCdpEndpoint(options?: { role?: ControlRole; ttlMs?: number }): Promise<GateCdpEndpoint>;
  /** The gate was handled; proceed. */
  continue(): GateHookDecision;
  /** Give up: the session is closed. */
  end(): GateHookDecision;
}

export interface InterceptedRequest {
  url: string;
  method: string;
  resourceType: ResourceType;
  headers: Readonly<Record<string, string>>;
}

export interface RequestHookContext extends HookContextBase, InterceptedRequest {
  continue(): RequestHookDecision;
  block(reason?: string): RequestHookDecision;
  /** Merged into the outgoing headers; `host`, `proxy-*`, and hop-by-hop headers are dropped. */
  setHeaders(headers: Record<string, string>): RequestHookDecision;
  fulfill(response: FulfillRequestInit): RequestHookDecision;
}

/** Engine-level request handler; only ever called for requests the egress policy already allows. */
export type RequestHookHandler = (request: InterceptedRequest) => Promise<RequestHookDecision>;

export interface SessionHooks {
  beforeAction?(ctx: BeforeActionHookContext): HookResult<BeforeActionHookDecision>;
  afterAction?(ctx: AfterActionHookContext): HookResult<AfterActionHookDecision>;
  onRefusal?(ctx: RefusalHookContext): HookResult<RefusalHookDecision>;
  onGate?(ctx: GateHookContext): HookResult<GateHookDecision>;
  onRequest?(ctx: RequestHookContext): HookResult<RequestHookDecision>;
}

export interface SessionHookOptions {
  /** Per-invocation deadline for every hook except `onGate` (default 5_000, max 30_000). */
  timeoutMs?: number;
  /** `onGate` deadline, sized for human or LLM handoffs (default 60_000, max 300_000). */
  gateTimeoutMs?: number;
}

export const HOOK_DEFAULT_TIMEOUT_MS = 5_000;
export const HOOK_MAX_TIMEOUT_MS = 30_000;
export const GATE_HOOK_DEFAULT_TIMEOUT_MS = 60_000;
export const GATE_HOOK_MAX_TIMEOUT_MS = 300_000;

export interface AttachControllerOptions {
  /** `exclusive` (default) holds the baton: `act`/`run`/`goto` refuse with `controller_busy` until release. */
  mode?: "exclusive" | "shared";
  ttlMs?: number;
  /** `playwright` relaxes quiet-CDP guards for a Playwright/Puppeteer client; `quiet` (default) keeps them. */
  compatibility?: CdpCompatibilityMode;
}

export interface AttachedController extends GateCdpEndpoint {
  readonly mode: "exclusive" | "shared";
  readonly released: boolean;
  release(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
