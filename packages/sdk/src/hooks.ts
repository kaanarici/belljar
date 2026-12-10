// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  type ActionRefusalReason,
  type ActionStep,
  type ActionTarget,
  type ActReceipt,
  type AfterActionHookDecision,
  type BatchActionReceipt,
  type BeforeActionHookDecision,
  GATE_HOOK_DEFAULT_TIMEOUT_MS,
  GATE_HOOK_MAX_TIMEOUT_MS,
  type GateHookContext,
  type GateHookDecision,
  HOOK_DEFAULT_TIMEOUT_MS,
  HOOK_MAX_TIMEOUT_MS,
  type HookAuditEntry,
  type HookFault,
  type HookName,
  type HookResult,
  type InterceptedRequest,
  type RefusalHookContext,
  type RefusalHookDecision,
  type RefusalHookReason,
  type RequestHookDecision,
  type SessionHookOptions,
  type SessionHooks,
} from "@belljar/contracts";

const REFUSAL_HOOK_REASONS: ReadonlySet<string> = new Set<RefusalHookReason>([
  "target_not_found",
  "ambiguous_ref",
  "stale_snapshot",
  "target_occluded",
  "expect_unmet",
]);

const isRefusalHookReason = (reason: string | undefined): reason is RefusalHookReason =>
  reason !== undefined && REFUSAL_HOOK_REASONS.has(reason);

/** Refusals plus `expect_unmet` (a dispatched action whose expected request never showed up). */
export function refusalHookReason(receipt: ActReceipt): RefusalHookReason | null {
  const reason = receipt.evidence.reason;
  if (reason === "expect_unmet") return reason;
  return receipt.effect === "refused" && isRefusalHookReason(reason) ? reason : null;
}

/** Same step aimed at `target`; refs from a fresh snapshot must not be pinned to the old one. */
export function withTarget(step: ActionStep, target: ActionTarget): ActionStep | null {
  switch (step.op) {
    case "click":
    case "fill":
    case "type":
    case "press":
    case "select":
    case "scroll":
      return { ...step, target, snapshotId: undefined };
    default:
      return null;
  }
}

type SessionRefusal = Extract<ActionRefusalReason, "hook_denied" | "controller_busy">;
type LeaseRef = { leaseId: string; generation: number };

export function refusedActReceipt(
  lease: LeaseRef,
  step: ActionStep,
  reason: SessionRefusal,
  detail: string,
): ActReceipt {
  const target = "target" in step && step.target !== undefined ? step.target : undefined;
  return {
    actionId: randomUUID(),
    leaseId: lease.leaseId,
    generation: lease.generation,
    op: step.op,
    ...(target !== undefined ? { target: typeof target === "string" ? target : target.ref } : {}),
    durationMs: 0,
    ok: false,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    error: detail,
  };
}

export function refusedBatchReceipt(
  lease: LeaseRef,
  reason: SessionRefusal,
  detail: string,
): BatchActionReceipt {
  return {
    actionId: randomUUID(),
    leaseId: lease.leaseId,
    generation: lease.generation,
    verb: "batch",
    ok: false,
    startedAtMs: Date.now(),
    durationMs: 0,
    totalMs: 0,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    url: "",
    title: "",
    detail,
    steps: [],
    networkReceipts: [],
    apiExchanges: [],
  };
}

interface Registration {
  index: number;
  hooks: SessionHooks;
  timeoutMs: number;
  gateTimeoutMs: number;
}

const clampMs = (value: number, max: number): number => Math.max(1, Math.min(max, value));

type Outcome<D> = { decision: D | undefined } | { fault: HookFault; reason: string };

const kindOf = (d: { kind: string } | undefined, neutral: string): string => d?.kind ?? neutral;

/**
 * Ordered hook chains with bounded, close-linked deadlines. Validating hooks (`beforeAction`,
 * `onRequest`) fail closed on timeout/error; observing hooks fall through.
 */
export class HookBus {
  readonly #registrations: Registration[] = [];
  readonly #closed = new AbortController();
  #nextIndex = 0;

  get closeSignal(): AbortSignal {
    return this.#closed.signal;
  }

  use(hooks: SessionHooks, options: SessionHookOptions = {}): () => void {
    const registration: Registration = {
      index: this.#nextIndex++,
      hooks: { ...hooks },
      timeoutMs: clampMs(options.timeoutMs ?? HOOK_DEFAULT_TIMEOUT_MS, HOOK_MAX_TIMEOUT_MS),
      gateTimeoutMs: clampMs(options.gateTimeoutMs ?? GATE_HOOK_DEFAULT_TIMEOUT_MS, GATE_HOOK_MAX_TIMEOUT_MS),
    };
    this.#registrations.push(registration);
    return () => {
      const at = this.#registrations.indexOf(registration);
      if (at !== -1) this.#registrations.splice(at, 1);
    };
  }

  has(name: HookName): boolean {
    return this.#registrations.some((r) => r.hooks[name] !== undefined);
  }

  get isEmpty(): boolean {
    return this.#registrations.length === 0;
  }

  /** Cancels every pending hook; later dispatches see an aborted signal and settle immediately. */
  close(): void {
    this.#closed.abort(new Error("session_closed"));
  }

  async #invoke<D>(timeoutMs: number, call: (signal: AbortSignal) => HookResult<D>): Promise<Outcome<D>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("hook_timeout")), timeoutMs);
    const onClose = (): void => controller.abort(new Error("session_closed"));
    if (this.#closed.signal.aborted) onClose();
    else this.#closed.signal.addEventListener("abort", onClose, { once: true });
    try {
      const pending = Promise.resolve().then(() => call(controller.signal));
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(controller.signal.reason);
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      });
      aborted.catch(() => {});
      return { decision: await Promise.race([pending, aborted]) };
    } catch (error) {
      if (this.#closed.signal.aborted) return { fault: "aborted", reason: "session_closed" };
      if (controller.signal.aborted) return { fault: "timeout", reason: "hook_timeout" };
      return {
        fault: "error",
        reason: `hook_error: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      clearTimeout(timer);
      this.#closed.signal.removeEventListener("abort", onClose);
    }
  }

  /** Runs each registered `name` hook in order until `stop` returns true for a decision. */
  async #chain<N extends HookName, D extends { kind: string }>(
    name: N,
    neutral: D["kind"],
    audit: HookAuditEntry[],
    call: (hooks: SessionHooks, signal: AbortSignal) => HookResult<D> | undefined,
    stop: (outcome: Outcome<D>) => boolean,
  ): Promise<Outcome<D> | null> {
    for (const r of [...this.#registrations]) {
      if (r.hooks[name] === undefined) continue;
      const started = performance.now();
      const timeoutMs = name === "onGate" ? r.gateTimeoutMs : r.timeoutMs;
      const outcome = await this.#invoke(timeoutMs, (signal) => call(r.hooks, signal));
      const entry = {
        hook: name,
        index: r.index,
        decision: "fault" in outcome ? outcome.fault : kindOf(outcome.decision, neutral),
        durationMs: Math.round(performance.now() - started),
        ...("fault" in outcome ? { reason: outcome.reason } : reasonOf(outcome.decision)),
      };
      audit.push(entry as HookAuditEntry);
      if (stop(outcome)) return outcome;
    }
    return null;
  }

  async beforeAction(
    step: ActionStep,
    audit: HookAuditEntry[],
  ): Promise<{ kind: "allow"; step: ActionStep } | { kind: "deny"; reason: string }> {
    let current = step;
    const stopped = await this.#chain<"beforeAction", BeforeActionHookDecision>(
      "beforeAction",
      "allow",
      audit,
      (hooks, signal) =>
        hooks.beforeAction?.({
          step: current,
          signal,
          allow: () => ({ kind: "allow" }),
          deny: (reason) => ({ kind: "deny", reason }),
          replace: (next) => ({ kind: "replace", step: next }),
        }),
      (outcome) => {
        if ("fault" in outcome) return true;
        if (outcome.decision?.kind === "replace") current = outcome.decision.step;
        return outcome.decision?.kind === "deny";
      },
    );
    if (stopped && "fault" in stopped) return { kind: "deny", reason: stopped.reason };
    if (stopped?.decision?.kind === "deny") return { kind: "deny", reason: stopped.decision.reason };
    return { kind: "allow", step: current };
  }

  async afterAction(
    step: ActionStep,
    receipt: ActReceipt,
    audit: HookAuditEntry[],
  ): Promise<ActionStep | null> {
    const stopped = await this.#chain<"afterAction", AfterActionHookDecision>(
      "afterAction",
      "ok",
      audit,
      (hooks, signal) =>
        hooks.afterAction?.({
          step,
          receipt,
          signal,
          ok: () => ({ kind: "ok" }),
          retry: (next) => (next ? { kind: "retry", step: next } : { kind: "retry" }),
        }),
      (outcome) => "decision" in outcome && outcome.decision?.kind === "retry",
    );
    return stopped && "decision" in stopped && stopped.decision?.kind === "retry"
      ? (stopped.decision.step ?? step)
      : null;
  }

  async onRefusal(
    ctx: Omit<RefusalHookContext, "signal" | "retryAt" | "giveUp">,
    audit: HookAuditEntry[],
  ): Promise<ActionTarget | null> {
    const stopped = await this.#chain<"onRefusal", RefusalHookDecision>(
      "onRefusal",
      "giveUp",
      audit,
      (hooks, signal) =>
        hooks.onRefusal?.({
          ...ctx,
          signal,
          retryAt: (target) => ({ kind: "retryAt", target }),
          giveUp: () => ({ kind: "giveUp" }),
        }),
      (outcome) => "decision" in outcome && outcome.decision?.kind === "retryAt",
    );
    return stopped && "decision" in stopped && stopped.decision?.kind === "retryAt"
      ? stopped.decision.target
      : null;
  }

  async onGate(
    ctx: Omit<GateHookContext, "signal" | "continue" | "end">,
    audit: HookAuditEntry[],
  ): Promise<GateHookDecision["kind"]> {
    const stopped = await this.#chain<"onGate", GateHookDecision>(
      "onGate",
      "continue",
      audit,
      (hooks, signal) =>
        hooks.onGate?.({
          ...ctx,
          signal,
          continue: () => ({ kind: "continue" }),
          end: () => ({ kind: "end" }),
        }),
      (outcome) => "decision" in outcome && outcome.decision?.kind === "end",
    );
    return stopped ? "end" : "continue";
  }

  /** Composes `onRequest` hooks: first block/fulfill wins, `setHeaders` merge; faults block. */
  async onRequest(request: InterceptedRequest): Promise<RequestHookDecision> {
    let headers: Record<string, string> | null = null;
    const stopped = await this.#chain<"onRequest", RequestHookDecision>(
      "onRequest",
      "continue",
      [],
      (hooks, signal) =>
        hooks.onRequest?.({
          ...request,
          headers: { ...request.headers, ...headers },
          signal,
          continue: () => ({ kind: "continue" }),
          block: (reason) => (reason ? { kind: "block", reason } : { kind: "block" }),
          setHeaders: (next) => ({ kind: "setHeaders", headers: next }),
          fulfill: (response) => ({ kind: "fulfill", ...response }),
        }),
      (outcome) => {
        if ("fault" in outcome) return true;
        const d = outcome.decision;
        if (d?.kind === "setHeaders") headers = { ...headers, ...d.headers };
        return d?.kind === "block" || d?.kind === "fulfill";
      },
    );
    if (stopped && "fault" in stopped) return { kind: "block", reason: stopped.reason };
    if (stopped?.decision) return stopped.decision;
    return headers ? { kind: "setHeaders", headers } : { kind: "continue" };
  }
}

function reasonOf(decision: { kind: string; reason?: string } | undefined): { reason?: string } {
  return decision?.reason !== undefined ? { reason: decision.reason } : {};
}
