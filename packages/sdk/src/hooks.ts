// SPDX-License-Identifier: Apache-2.0
// The caller's own code around each step. Hooks run in the order they were added, each for a limited time.
import type * as Contracts from "@belljar/contracts";
import {
  defined,
  GATE_HOOK_DEFAULT_TIMEOUT_MS,
  GATE_HOOK_MAX_TIMEOUT_MS,
  HOOK_DEFAULT_TIMEOUT_MS,
  HOOK_MAX_TIMEOUT_MS,
  REFUSAL_HOOK_REASONS,
} from "@belljar/contracts";

/** Why `onRefusal` hooks hear of this receipt, if they do. */
export function refusalHookReason({
  effect,
  evidence,
}: Contracts.ActReceipt): Contracts.RefusalHookReason | undefined {
  const reason = REFUSAL_HOOK_REASONS.find((known) => known === evidence.reason);
  // Sent, but the request it was expected to cause never showed up.
  return effect === "refused" || reason === "expect_unmet" ? reason : undefined;
}

/** The step aimed elsewhere, or undefined for one that aims at nothing. */
export function withTarget(
  step: Contracts.ActionStep,
  target: Contracts.ActionTarget,
): Contracts.ActionStep | undefined {
  const { op } = step;
  const isAimed =
    op === "click" || op === "fill" || op === "type" || op === "press" || op === "select" || op === "scroll";
  // The new target may be a ref of a newer snapshot than the one the step named.
  return isAimed ? { ...step, target, snapshotId: undefined } : undefined;
}

export interface Registration {
  readonly hooks: Contracts.SessionHooks;
  readonly options: Contracts.SessionHookOptions;
}
interface Decision {
  readonly kind: string;
  readonly reason?: string;
}
interface Fault {
  readonly kind: Contracts.HookFault;
  readonly reason: string;
}

/** What a hook can answer. Each kind of hook is offered its own. */
const verbs = {
  allow: () => ({ kind: "allow" }) as const,
  deny: (reason: string) => ({ kind: "deny", reason }) as const,
  replace: (step: Contracts.ActionStep) => ({ kind: "replace", step }) as const,
  ok: () => ({ kind: "ok" }) as const,
  retry: (step?: Contracts.ActionStep) => ({ kind: "retry", step }) as const,
  retryAt: (target: Contracts.ActionTarget) => ({ kind: "retryAt", target }) as const,
  giveUp: () => ({ kind: "giveUp" }) as const,
  continue: () => ({ kind: "continue" }) as const,
  end: () => ({ kind: "end" }) as const,
  block: (reason?: string) => ({ kind: "block", reason }) as const,
  setHeaders: (headers: Record<string, string>) => ({ kind: "setHeaders", headers }) as const,
  fulfill: (response: Contracts.FulfillRequestInit) => ({ kind: "fulfill", ...response }) as const,
};
export const NEUTRAL = {
  beforeAction: "allow",
  afterAction: "ok",
  onRefusal: "giveUp",
  onGate: "continue",
  onRequest: "continue",
} as const satisfies Record<Contracts.HookName, string>;

export class HookBus {
  /** By the number it was added as, which audit entries name. */
  readonly #registered = new Map<number, Registration>();
  readonly #closed = new AbortController();
  #count = 0;

  get registrations(): Registration[] {
    return [...this.#registered.values()];
  }
  get isEmpty(): boolean {
    return this.#registered.size === 0;
  }
  has(name: Contracts.HookName): boolean {
    return this.registrations.some(({ hooks }) => hooks[name]);
  }

  use(hooks: Contracts.SessionHooks, options: Contracts.SessionHookOptions = {}): () => void {
    const index = this.#count++;
    this.#registered.set(index, { hooks: { ...hooks }, options });
    return () => void this.#registered.delete(index);
  }

  /** Whatever runs is told to stop, and nothing it still answers counts. */
  close(): void {
    this.#closed.abort(new Error("session_closed"));
  }

  async #ask<D extends Decision>(
    call: (signal: AbortSignal) => Contracts.HookResult<D> | undefined,
    timeoutMs: number,
  ): Promise<D | Fault | undefined> {
    const signal = AbortSignal.any([this.#closed.signal, AbortSignal.timeout(timeoutMs)]);
    const stopped = Promise.withResolvers<never>();
    const stop = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      return await Promise.race([Promise.resolve().then(() => call(signal)), stopped.promise]);
    } catch (error) {
      if (this.#closed.signal.aborted) return { kind: "aborted", reason: "session_closed" };
      if (signal.aborted) return { kind: "timeout", reason: "hook_timeout" };
      return { kind: "error", reason: `hook_error: ${error instanceof Error ? error.message : error}` };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Asks each hook of one kind until an answer settles the matter, and returns that answer. */
  async #askAll<D extends Decision>(
    name: Contracts.HookName,
    audit: Contracts.HookAuditEntry[],
    call: (hooks: Contracts.SessionHooks, signal: AbortSignal) => Contracts.HookResult<D> | undefined,
    settles: (answer: D | Fault) => boolean,
  ): Promise<D | Fault | undefined> {
    for (const [index, { hooks, options }] of [...this.#registered]) {
      if (!hooks[name]) continue;
      const startedAtMs = performance.now();
      const [chosen, most] =
        name === "onGate"
          ? [options.gateTimeoutMs ?? GATE_HOOK_DEFAULT_TIMEOUT_MS, GATE_HOOK_MAX_TIMEOUT_MS]
          : [options.timeoutMs ?? HOOK_DEFAULT_TIMEOUT_MS, HOOK_MAX_TIMEOUT_MS];
      const timeoutMs = Math.max(1, Math.min(most, chosen));
      const answer = await this.#ask((signal) => call(hooks, signal), timeoutMs);
      const entry = {
        hook: name,
        index,
        decision: answer?.kind ?? NEUTRAL[name],
        reason: answer?.reason,
        durationMs: Math.round(performance.now() - startedAtMs),
      } as Contracts.HookAuditEntry;
      audit.push(defined(entry));
      if (answer && settles(answer)) return answer;
    }
    return undefined;
  }

  /** The step to take, or why not to. A hook that fails has not allowed it. */
  async beforeAction(
    step: Contracts.ActionStep,
    audit: Contracts.HookAuditEntry[],
  ): Promise<{ readonly step: Contracts.ActionStep; readonly denied?: string }> {
    let current = step;
    const settled = await this.#askAll<Contracts.BeforeActionHookDecision>(
      "beforeAction",
      audit,
      (hooks, signal) => hooks.beforeAction?.({ ...verbs, step: current, signal }),
      (answer) => {
        if (answer.kind === "replace") current = answer.step;
        return answer.kind !== "replace" && answer.kind !== "allow";
      },
    );
    return { step: current, denied: settled && "reason" in settled ? settled.reason : undefined };
  }

  /** The step to take once more, if a hook wants that. */
  async afterAction(
    step: Contracts.ActionStep,
    receipt: Contracts.ActReceipt,
    audit: Contracts.HookAuditEntry[],
  ): Promise<Contracts.ActionStep | undefined> {
    const settled = await this.#askAll<Contracts.AfterActionHookDecision>(
      "afterAction",
      audit,
      (hooks, signal) => hooks.afterAction?.({ ...verbs, step, receipt, signal }),
      ({ kind }) => kind === "retry",
    );
    return settled?.kind === "retry" ? (settled.step ?? step) : undefined;
  }

  async onRefusal(
    refusal: Omit<Contracts.RefusalHookContext, "signal" | "retryAt" | "giveUp">,
    audit: Contracts.HookAuditEntry[],
  ): Promise<Contracts.ActionTarget | undefined> {
    const settled = await this.#askAll<Contracts.RefusalHookDecision>(
      "onRefusal",
      audit,
      (hooks, signal) => hooks.onRefusal?.({ ...verbs, ...refusal, signal }),
      ({ kind }) => kind === "retryAt",
    );
    return settled?.kind === "retryAt" ? settled.target : undefined;
  }

  /** Whether a hook gave the session up. */
  async onGate(
    gate: Omit<Contracts.GateHookContext, "signal" | "continue" | "end">,
    audit: Contracts.HookAuditEntry[],
  ): Promise<boolean> {
    const settled = await this.#askAll<Contracts.GateHookDecision>(
      "onGate",
      audit,
      (hooks, signal) => hooks.onGate?.({ ...verbs, ...gate, signal }),
      ({ kind }) => kind === "end",
    );
    return settled !== undefined;
  }

  /** The first to block or answer a request wins, and headers add up. A hook that fails has blocked it. */
  onRequest = async (request: Contracts.InterceptedRequest): Promise<Contracts.RequestHookDecision> => {
    let headers: Record<string, string> | undefined;
    const settled = await this.#askAll<Contracts.RequestHookDecision>(
      "onRequest",
      [],
      (hooks, signal) =>
        hooks.onRequest?.({ ...verbs, ...request, headers: { ...request.headers, ...headers }, signal }),
      (answer) => {
        if (answer.kind === "setHeaders") headers = { ...headers, ...answer.headers };
        return answer.kind !== "setHeaders" && answer.kind !== "continue";
      },
    );
    if (settled)
      return settled.kind === "fulfill"
        ? settled
        : verbs.block("reason" in settled ? settled.reason : undefined);
    return headers ? verbs.setHeaders(headers) : verbs.continue();
  };
}
