import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, attachSnapshotHelpers } from "@belljar/contracts";
import type { RawSnapshotResult } from "@belljar/engine/internal";
import { type TargetOptions, targetArgs } from "./action-dom.ts";
import { callAction, type FrameScopedControl, isFrameScoped } from "./action-lib.ts";
import type { PointerState } from "./humanize.ts";
import type { IdempotencyLedger } from "./idempotency.ts";

export { ActionRefusalError };

export interface ExecutorContext {
  /** False once the writer gate fenced this action's turn (stop, revoke, handoff); checked before input. */
  writerLive?: () => boolean;
  getLatestSnapshotId?: () => number;
  getHumanInteractionSeq?: () => number;
  onNavigation?: () => void;
  idempotencyLedger?: IdempotencyLedger;
  /** Resolves `secret` fill/type steps for the page origin and scrubs secrets from receipts. */
  secretVault?: Contracts.SecretResolver;
  /** Session principal; a principal-scoped secret resolves only for its own principal. */
  principalId?: string;
  /** Asks the last step's settle eval to also walk the returned snapshot, saving a separate eval. */
  fusedSnapshot?: FusedSnapshotSlot;
  /** The snapshot `{ role, name }` query targets resolve against (the session's latest). */
  getLatestSnapshot?: () => Contracts.PageSnapshot | undefined;
  /** Directories `upload` may read files from; with none, every upload is refused. */
  uploadRoots?: readonly string[];
  /** Session-level humanized input physics default (overridable per act/run call). */
  humanize?: boolean | Contracts.HumanizeOptions;
  /** Persistent per-session pointer coordinates for smooth cross-action cursor paths. */
  pointerState?: PointerState;
  /**
   * Runs after target and interference checks, immediately before the first mutating input of a step.
   * A durable caller prepares here and rechecks authority and target; a throw means nothing was sent.
   */
  beforeEffect?: (guard: EffectGuard) => Promise<void>;
  /** Optional per-step hook fired after each batch step completes (with redacted receipt and captured URL). */
  onBatchStep?: (
    step: Contracts.ActionStep,
    receipt: Contracts.StepReceipt,
    index: number,
  ) => Promise<void> | void;
}

export interface EffectGuard {
  checkInterference: () => void;
  /** Re-resolves the step's target once; throws an `ActionRefusalError` when it changed. */
  recheckTarget?: () => Promise<void>;
}

export { type FrameScopedControl, isFrameScoped };

export function isPointTarget(
  target: Contracts.ActionTarget | undefined,
): target is Contracts.ActionPointTarget {
  return (
    typeof target === "object" &&
    target !== null &&
    typeof (target as Contracts.ActionPointTarget).x === "number" &&
    typeof (target as Contracts.ActionPointTarget).y === "number" &&
    typeof (target as { ref?: unknown }).ref !== "string"
  );
}

export function isQueryTarget(
  target: Contracts.ActionTarget | undefined,
): target is Contracts.ActionQueryTarget {
  return (
    typeof target === "object" &&
    target !== null &&
    !isPointTarget(target) &&
    typeof (target as { ref?: unknown }).ref !== "string" &&
    ("role" in target || "name" in target)
  );
}

/** Human-readable form of a non-ref target for receipts. */
export function describeTarget(target: Contracts.ActionTarget): string | undefined {
  if (isPointTarget(target)) return `point(${target.x},${target.y})`;
  if (isQueryTarget(target)) {
    const parts = [
      target.role ? `role=${target.role}` : "",
      target.name !== undefined ? `name${target.exact ? "==" : "~="}${JSON.stringify(target.name)}` : "",
    ].filter(Boolean);
    return `query(${parts.join(" ")})`;
  }
  return normalizeTarget(target);
}

export interface FusedSnapshotSlot {
  /** Owner snapshot expression stamped with the id the session will assign next. */
  readonly expression: string;
  readonly snapshotId: number;
  /** Set once the expression was sent: the page's ref table may now carry `snapshotId`. */
  attempted?: boolean;
  result?: { raw: RawSnapshotResult; ms: number };
}

export interface PreActionState {
  url: string;
  activeElementDesc: string;
  targetTag: string;
  targetType: string;
  targetRole: string;
  targetValue: string;
  targetChecked: boolean;
  targetEditable: boolean;
  targetIsCheckboxLike: boolean;
  targetIsPassword: boolean;
  targetHasInlineHandler?: boolean;
  targetHasNativeAction?: boolean;
  targetIsAnchorLink?: boolean;
  targetIsFormSubmit?: boolean;
  targetInSubframe?: boolean;
  ambientResourcePaths?: readonly string[];
  ambientNavSeen?: boolean;
  domDigest: string;
}

export type PreparedTarget =
  | {
      ok: true;
      rerenderSurvived: boolean;
      cx: number;
      cy: number;
      width: number;
      height: number;
      tag: string;
      pre: PreActionState;
    }
  | {
      ok: false;
      reason: Contracts.ActionRefusalReason;
      detail: string;
      immediateRefusal?: boolean;
    };

export function normalizeTarget(target: Contracts.ActionTarget | undefined): string | undefined {
  if (target === undefined) return undefined;
  if (typeof target === "string") return target;
  if (target && typeof target === "object" && typeof target.ref === "string") {
    return target.ref;
  }
  return undefined;
}

export function getStepTarget(step: Contracts.ActionStep): string | undefined {
  if (step && typeof step === "object") {
    if ("target" in step) return step.target === undefined ? undefined : describeTarget(step.target);
    if ("url" in step) return step.url;
    if ("selector" in step) return step.selector;
  }
  return undefined;
}

export function getStepSnapshotId(step: Contracts.ActionStep, fallback?: number): number | undefined {
  if (step && typeof step === "object" && "snapshotId" in step && step.snapshotId !== undefined) {
    return step.snapshotId;
  }
  return fallback;
}

export function assertHumanDidNotInterfere(
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq?: number,
): void {
  if (ctx.writerLive && !ctx.writerLive()) {
    throw new ActionRefusalError("controller_busy", "This action's turn was revoked before input");
  }
  const currentSeq = ctx.getHumanInteractionSeq?.() ?? 0;
  if (expectedHumanSeq !== undefined && currentSeq !== expectedHumanSeq) {
    throw new ActionRefusalError(
      "human_activity_yield",
      `Human interaction seq advanced (${expectedHumanSeq} -> ${currentSeq}); yielding control`,
    );
  }
  if (currentSeq !== startHumanSeq) {
    throw new ActionRefusalError(
      "human_activity_yield",
      `Human interacted during action (${startHumanSeq} -> ${currentSeq}); yielding control`,
    );
  }
}

export async function prepareActionableTarget(
  control: Contracts.BrowserControl,
  target: string,
  options: TargetOptions,
): Promise<PreparedTarget> {
  const deadline = Date.now() + options.timeoutMs;
  const args = targetArgs(target, options);
  let last: PreparedTarget = { ok: false, reason: "target_not_found", detail: `Target not found: ${target}` };
  let occludedAttempts = 0;

  const frame = isFrameScoped(control) ? control : null;
  for (;;) {
    last = await callAction<PreparedTarget>(control, "target", args);
    if (last.ok && frame) {
      // In-frame coordinates move into the top page, where input is dispatched; the frame itself must be hit.
      last = { ...last, cx: last.cx + frame.frameOffset.x, cy: last.cy + frame.frameOffset.y };
      if (options.requireHitTest && !(await frame.frameHitTest(last.cx, last.cy))) {
        last = {
          ok: false,
          reason: "target_occluded",
          detail: `Frame of ${target} is occluded in the top page`,
        };
      }
    }
    if (last.ok) return last;
    if (last.immediateRefusal) return last;
    if (last.reason === "target_occluded") {
      occludedAttempts += 1;
      if (occludedAttempts >= 2) return last;
      await new Promise((resolve) => setTimeout(resolve, 40));
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
  }

  return last;
}

/** Resolves a `{ role, name }` target to exactly one node of the latest snapshot, or refuses (fail closed). */
export function resolveQueryTarget(
  query: Contracts.ActionQueryTarget,
  snapshot: Contracts.PageSnapshot | undefined,
): { ref: string; snapshotId: number } {
  if (query.role === undefined && query.name === undefined) {
    throw new ActionRefusalError("target_not_found", "query target needs a role or a name");
  }
  if (!snapshot) {
    throw new ActionRefusalError("target_not_found", "query target needs a snapshot; take one first");
  }
  const snap = typeof snapshot.findAll === "function" ? snapshot : attachSnapshotHelpers({ ...snapshot });
  const baseQuery = {
    ...(query.role !== undefined ? { role: query.role } : {}),
    ...(query.name !== undefined ? { name: query.name } : {}),
    ...(query.exact ? { exact: true } : {}),
  };
  const matches = snap.findAll(baseQuery);
  // A substring query that also has exactly one exact match means that one.
  const exact =
    !query.exact && query.name !== undefined && matches.length > 1
      ? snap.findAll({ ...baseQuery, exact: true })
      : [];
  const chosen = exact.length === 1 ? exact : matches;
  const [only] = chosen;
  if (!only) {
    throw new ActionRefusalError(
      "target_not_found",
      `no node in snapshot ${snapshot.snapshotId} matches ${describeTarget(query)}${
        snapshot.truncated ? "; that snapshot was cut, so take one with a query or a larger maxNodes" : ""
      }`,
    );
  }
  if (chosen.length > 1) {
    throw new ActionRefusalError(
      "ambiguous_ref",
      `${chosen.length} nodes in snapshot ${snapshot.snapshotId} match ${describeTarget(query)}: ${chosen
        .slice(0, 5)
        .map((n) => n.ref)
        .join(", ")}`,
    );
  }
  return { ref: only.ref, snapshotId: snapshot.snapshotId };
}

/**
 * A view of `control` whose isolated evals run inside cross-origin frame `frameIndex`. Scrolls the frame
 * into view first and records where its viewport sits in the top page.
 */
export async function frameScopedControl(
  control: Contracts.BrowserControl,
  frameIndex: number,
): Promise<FrameScopedControl> {
  const evalInFrame = control.evaluateIsolatedInFrame?.bind(control);
  if (!evalInFrame || !control.frameViewportOrigin) {
    throw new ActionRefusalError(
      "target_not_found",
      `cross-origin frame refs are not supported by this control`,
    );
  }
  let frameOffset: { x: number; y: number };
  try {
    frameOffset = await control.frameViewportOrigin(frameIndex);
  } catch (error) {
    throw new ActionRefusalError(
      "node_detached",
      `cross-origin frame ${frameIndex} is gone: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const overrides: Record<PropertyKey, unknown> = {
    frameIndex,
    frameOffset,
    evaluateIsolated: (expression: string) => evalInFrame(frameIndex, expression),
    frameHitTest: (x: number, y: number) => callAction<boolean>(control, "frameHit", { x, y }),
  };
  return new Proxy(control, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as FrameScopedControl;
}
