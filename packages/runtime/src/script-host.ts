import type * as Contracts from "@belljar/contracts";
import { WIRE_LIMITS } from "@belljar/contracts";

export interface ScriptRuntimeTarget {
  goto(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult>;
  snapshot(options?: Contracts.SnapshotOptions): Promise<Contracts.PageSnapshot>;
  act(step: Contracts.ActionStep, options?: Contracts.ActOptions): Promise<Contracts.ActReceipt>;
  run(
    steps: readonly Contracts.ActionStep[],
    options?: Contracts.BatchRunOptions,
  ): Promise<Contracts.BatchActionReceipt>;
  detectHandoff(): Promise<Contracts.HandoffDetection>;
}

export interface ExecuteSandboxedScriptOptions extends Contracts.ScriptOptions {
  capability?: Contracts.ControlCapability;
  signal?: AbortSignal;
  assertAuthorized?: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function scrollStep(spec: unknown) {
  let step: Extract<Contracts.ActionStep, { op: "scroll" }>;
  if (typeof spec === "number") {
    step = { op: "scroll", deltaY: spec };
  } else if (typeof spec === "string") {
    step = { op: "scroll", target: spec, deltaY: 400 };
  } else if (isPlainRecord(spec)) {
    step = {
      op: "scroll",
      ...(spec.target !== undefined ? { target: spec.target as string } : {}),
      ...(typeof spec.y === "number" ? { y: spec.y } : {}),
      ...(typeof spec.deltaY === "number" ? { deltaY: spec.deltaY } : {}),
    };
  } else {
    step = { op: "scroll", deltaY: 400 };
  }
  return step;
}
export function createScriptHost(
  runtime: ScriptRuntimeTarget,
  options: ExecuteSandboxedScriptOptions,
  {
    timeoutMs,
    deadlineMs,
    maxOps,
    capability,
  }: { timeoutMs: number; deadlineMs: number; maxOps: number; capability: Contracts.ControlCapability },
  scriptAbortController: AbortController,
  getAbort: () => { code: Contracts.ScriptErrorCode; message: string } | null,
  isStopping: () => boolean,
) {
  let opsExecuted = 0;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeSleepRejectors = new Set<(err: Error) => void>();

  const cancelPendingSleeps = (message: string) => {
    for (const t of activeTimers) {
      clearTimeout(t);
    }
    activeTimers.clear();
    const rejectors = [...activeSleepRejectors];
    activeSleepRejectors.clear();
    for (const rej of rejectors) {
      rej(new Error(message));
    }
  };
  const checkNotAborted = (): void => {
    if (options.signal?.aborted) {
      throw Object.assign(new Error("lease_closed: lease ended during script execution"), {
        code: "lease_closed",
      });
    }
    const abortedReason = getAbort();
    if (abortedReason) {
      throw Object.assign(new Error(abortedReason.message), { code: abortedReason.code });
    }
    if (isStopping() || scriptAbortController.signal.aborted) {
      throw Object.assign(new Error("script_aborted: script execution cancelled"), { code: "runtime_error" });
    }
    if (Date.now() >= deadlineMs) {
      throw Object.assign(new Error(`script_timeout: Script execution timed out after ${timeoutMs}ms`), {
        code: "timeout",
      });
    }
    options.assertAuthorized?.();
  };

  const chargeOps = (cost: number): void => {
    const safeCost = Math.max(1, Math.floor(cost));
    if (opsExecuted + safeCost > maxOps) {
      throw Object.assign(new Error(`script_max_ops_exceeded: limit is ${maxOps} ops per script`), {
        code: "max_ops_exceeded",
      });
    }
    opsExecuted += safeCost;
  };

  const assertStepAllowed = (step: Contracts.ActionStep): void => {
    if (capability === "read" && step.op !== "extract") {
      throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
    }
    if (capability !== "full" && step.op === "eval") {
      throw Object.assign(new Error("capability_requires_full"), { code: "capability_denied" });
    }
  };
  async function sleep(obj: Record<string, unknown>) {
    const rawMs = typeof obj.ms === "number" && Number.isFinite(obj.ms) ? obj.ms : 0;
    const sleepMs = Math.max(0, Math.min(rawMs, WIRE_LIMITS.SCRIPT_MAX_TIMEOUT_MS + 1_000));
    if (sleepMs === 0) {
      checkNotAborted();
      return null;
    }
    await new Promise<void>((resolve, reject) => {
      const onReject = (err: Error) => {
        clearTimeout(t);
        activeTimers.delete(t);
        activeSleepRejectors.delete(onReject);
        reject(err);
      };
      const t = setTimeout(() => {
        activeTimers.delete(t);
        activeSleepRejectors.delete(onReject);
        resolve();
      }, sleepMs);
      t.unref?.();
      activeTimers.add(t);
      activeSleepRejectors.add(onReject);
    });
    checkNotAborted();
    return null;
  }
  return {
    runtime,
    checkNotAborted,
    chargeOps,
    assertStepAllowed,
    capability,
    scriptAbortController,
    sleep,
    cancelPendingSleeps,
    get opsExecuted() {
      return opsExecuted;
    },
  };
}
export type ScriptHost = ReturnType<typeof createScriptHost>;
export async function dispatchHostOp(host: ScriptHost, method: string, args: unknown): Promise<unknown> {
  const { runtime, checkNotAborted, chargeOps, assertStepAllowed, capability, scriptAbortController, sleep } =
    host;
  checkNotAborted();
  const obj = isPlainRecord(args) ? args : {};
  const opSignal = scriptAbortController.signal;

  function requireInput() {
    if (capability === "read") {
      throw Object.assign(new Error("capability_read_only"), { code: "capability_denied" });
    }
  }
  const actionOptions = (): Contracts.ActOptions => ({
    ...(isPlainRecord(obj.options) ? obj.options : {}),
    signal: opSignal,
  });
  switch (method) {
    case "goto": {
      requireInput();
      const url = typeof obj.url === "string" ? obj.url : "";
      if (!url) throw new Error("page.goto requires a non-empty url string");
      chargeOps(1);
      const navOpts = isPlainRecord(obj.options) ? (obj.options as Contracts.NavigateOptions) : undefined;
      return runtime.goto(url, { ...(navOpts ?? {}), signal: opSignal });
    }
    case "snapshot": {
      chargeOps(1);
      const snapOpts = isPlainRecord(args) ? (args as Contracts.SnapshotOptions) : undefined;
      return runtime.snapshot({ ...(snapOpts ?? {}), signal: opSignal });
    }
    case "act": {
      const step = obj.step as Contracts.ActionStep | undefined;
      if (!step || typeof step !== "object" || typeof step.op !== "string") {
        throw new Error("page.act requires a valid step object");
      }
      assertStepAllowed(step);
      chargeOps(1);
      return runtime.act(step, actionOptions());
    }
    case "run": {
      const steps = Array.isArray(obj.steps) ? (obj.steps as Contracts.ActionStep[]) : [];
      if (steps.length === 0) throw new Error("page.run requires a non-empty steps array");
      if (steps.length > WIRE_LIMITS.MAX_BATCH_STEPS) {
        throw new Error(`page.run exceeds max batch steps (${WIRE_LIMITS.MAX_BATCH_STEPS})`);
      }
      for (const step of steps) {
        assertStepAllowed(step);
      }
      chargeOps(steps.length);
      const runOpts = isPlainRecord(obj.options) ? (obj.options as Contracts.BatchRunOptions) : undefined;
      return runtime.run(steps, { ...(runOpts ?? {}), signal: opSignal });
    }
    case "click":
    case "fill":
    case "select":
    case "press":
    case "scroll": {
      requireInput();
      const target = obj.target as string | undefined;
      if (method === "scroll") {
        chargeOps(1);
        return runtime.act(scrollStep(obj.targetOrSpec), actionOptions());
      }
      if (method === "press") {
        const key = typeof obj.key === "string" ? obj.key : "";
        if (!key) throw new Error("page.press requires a key");
        chargeOps(1);
        return runtime.act({ op: method, key, ...(target !== undefined ? { target } : {}) }, actionOptions());
      }
      if (!target) throw new Error(`page.${method} requires a target`);
      chargeOps(1);
      const value = typeof obj.value === "string" ? obj.value : "";
      return runtime.act(
        method === "click" ? { op: method, target } : { op: method, target, value },
        actionOptions(),
      );
    }
    case "extract": {
      chargeOps(1);
      const spec = obj.selectorOrSpec;
      let step: Extract<Contracts.ActionStep, { op: "extract" }>;
      if (typeof spec === "string") {
        step = { op: "extract", selector: spec };
      } else if (isPlainRecord(spec)) {
        step = {
          op: "extract",
          ...(typeof spec.selector === "string" ? { selector: spec.selector } : {}),
          ...(isPlainRecord(spec.schema)
            ? { schema: spec.schema as Record<string, Contracts.ExtractFieldSpec> }
            : {}),
          ...(typeof spec.all === "boolean" ? { all: spec.all } : {}),
        };
      } else {
        step = { op: "extract" };
      }
      const receipt = await runtime.act(step, actionOptions());
      return receipt.value ?? null;
    }
    case "detectHandoff": {
      chargeOps(1);
      return runtime.detectHandoff();
    }
    case "sleep": {
      chargeOps(1);
      return sleep(obj);
    }
    default:
      throw new Error(`Unknown page method: ${method}`);
  }
}
