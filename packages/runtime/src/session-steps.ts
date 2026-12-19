import type * as Contracts from "@belljar/contracts";

export function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) throw Object.assign(new Error(message), { code: "aborted" });
}

type ExpectStep = Extract<
  Contracts.ActionStep,
  { op: "click" | "upload" | "fill" | "type" | "press" | "select" }
>;
const EXPECT_OPS = new Set<string>([
  "click",
  "upload",
  "fill",
  "type",
  "press",
  "select",
] satisfies ExpectStep["op"][]);

/** The step `executeAction` actually runs: an options-level `expect` fills in where the op takes one. */
export function withOptionsExpect(
  step: Contracts.ActionStep,
  expect: Contracts.ActOptions["expect"],
): Contracts.ActionStep {
  if (!expect || !EXPECT_OPS.has(step.op)) return step;
  const target = step as ExpectStep;
  return target.expect ? target : { ...target, expect };
}

export function returnSnapshotOptions(
  options: Contracts.ActOptions | Contracts.BatchRunOptions,
): Contracts.SnapshotOptions {
  return { ...(options.returnSnapshotOptions ?? {}), diff: options.returnSnapshot === "diff" };
}
