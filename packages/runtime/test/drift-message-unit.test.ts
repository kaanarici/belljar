// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { type CompiledWorkflowDrift, CompiledWorkflowDriftError } from "../src/workflow-model.ts";

const click = { kind: "browser_action", seq: 2, step: { op: "click", target: "#city" } };
const message = (drift: object) =>
  new CompiledWorkflowDriftError({
    stepIndex: 0,
    step: click,
    retryable: true,
    kind: "action_refused",
    reason: "target_not_found",
    ...drift,
  } as CompiledWorkflowDrift).message;

test("a replay that starts on the wrong page says why and what to do", () => {
  expect(message({})).toBe(
    "Compiled workflow drift (action_refused: target_not_found) at step 0 (trace seq 2). The recording starts without a page load: open that page first, or start recording before the first goto",
  );
  expect(message({ kind: "target_drift", reason: undefined, matches: 0 })).toContain("without a page load");
});

test("other drift names its reason and gives no wrong advice, nor the recorded values", () => {
  expect(message({ stepIndex: 3 })).toEndWith("at step 3 (trace seq 2)");
  const refused = message({ reason: "controller_busy", detail: "typed: secret" });
  expect(refused).toBe("Compiled workflow drift (action_refused: controller_busy) at step 0 (trace seq 2)");
  expect(message({ kind: "target_drift", matches: 2 })).not.toContain("page load");
});
