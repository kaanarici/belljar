// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { ActionNetworkMark, NetworkCapture } from "../network-capture.ts";
import type { InputResult, InputStep } from "./dispatch.ts";
import { settleWithPositiveEvidence } from "./evidence-settle.ts";
import * as Expectations from "./expectations.ts";
import { executeEval } from "./page-ops.ts";
import * as Settle from "./settle.ts";
import type { FusedSnapshotSlot, PreActionState } from "./target.ts";

export interface ActionWindow {
  control: Contracts.BrowserControl;
  bridge: CdpSessionBridge | null;
  capture: NetworkCapture;
  options: Contracts.BatchRunOptions;
  stepApiStart: number;
  stepDlStart: number;
  stepNetMark: ActionNetworkMark;
  navTracker: Settle.CrossDocNavTracker | null;
  tab?: string;
}

/** Exchanges whose request started after the action mark (not merely finished reading after it). */
function stepExchanges(window: ActionWindow): Expectations.ObservedExchange[] {
  const { capture, stepNetMark, stepApiStart } = window;
  return typeof capture.getObservedExchangesSince === "function"
    ? capture.getObservedExchangesSince(stepNetMark.seq)
    : capture.getApiExchanges(stepApiStart);
}

export interface StepResult {
  value?: unknown;
  outcome?: Contracts.TerminalOutcome;
  effect: Contracts.ActionEffect;
  evidence: Contracts.ActionEvidence;
  settledMs?: number;
  settledMeta?: { url: string; title: string };
  rerenderSurvived?: boolean;
  expectFailure?: string;
}

export async function evaluateScript(fn: string, window: ActionWindow): Promise<StepResult> {
  const { control, capture, stepNetMark, stepDlStart } = window;
  let pre: PreActionState;
  try {
    pre = await Settle.startGlobalPreObserver(control);
  } catch {
    // A missing observer prevents verification, but the caller's script still runs exactly once.
    return { value: await executeEval(control, fn), effect: "unverifiable", evidence: {} };
  }
  const value = await executeEval(control, fn);
  const post = await Settle.readPostActionState(control, { disconnect: true });
  const networkActivity =
    control
      .networkReceipts()
      .some(
        (r) =>
          r.startedAtMs >= stepNetMark.startedAtMs &&
          r.allowed &&
          (r.resourceType === "document" || r.resourceType === "xhr" || r.resourceType === "fetch"),
      ) || stepExchanges(window).length > 0;
  return {
    value,
    ...buildEvidenceAndEffect({
      op: "eval",
      pre,
      post,
      networkActivity,
      downloadTriggered: capture.downloads.receipts().length > stepDlStart,
    }),
  };
}

/** Reads, before the input, whether the step's page expectation already holds (see `evaluateInput`). */
export function expectationBaseline(step: InputStep, ctl: Contracts.BrowserControl): Promise<boolean> {
  const expectation = "expect" in step ? step.expect : undefined;
  return expectation ? Expectations.pageExpectationHolds(ctl, expectation) : Promise.resolve(false);
}

/**
 * Only an expectation-free final input in the main document can reuse the settled snapshot.
 * `heldBefore` is the step's `expectationBaseline`: a match that was already true before the input
 * proves nothing, so it never upgrades the effect to confirmed.
 */
export async function evaluateInput(
  step: InputStep,
  ctl: Contracts.BrowserControl,
  result: InputResult,
  window: ActionWindow,
  snapshot: FusedSnapshotSlot | undefined,
  heldBefore = false,
): Promise<StepResult> {
  const { pre: preState, expectedValue, typedText, scrollChanged } = result;
  return settleWithPositiveEvidence(
    step,
    ctl,
    result,
    window,
    snapshot,
    heldBefore,
    (post, networkActivity, downloadTriggered) =>
      buildEvidenceAndEffect({
        op: step.op,
        pre: preState,
        post,
        ...(expectedValue !== undefined ? { expectedValue } : {}),
        ...(typedText !== undefined ? { typedText } : {}),
        networkActivity,
        downloadTriggered,
        ...(scrollChanged !== undefined ? { scrollChanged } : {}),
      }),
  );
}

function buildEvidenceAndEffect(params: {
  op: Contracts.ActionStep["op"];
  pre: PreActionState;
  post: Settle.PostActionReadback;
  expectedValue?: string;
  typedText?: string;
  networkActivity: boolean;
  downloadTriggered: boolean;
  scrollChanged?: boolean;
}): { effect: Contracts.ActionEffect; evidence: Contracts.ActionEvidence } {
  const { op, pre, post, expectedValue, typedText, networkActivity, downloadTriggered, scrollChanged } =
    params;
  const urlChanged = Boolean(post.url && pre.url && post.url !== pre.url);
  const domMutated =
    post.totalMutations > 0 ||
    (Boolean(post.domDigest) && Boolean(pre.domDigest) && post.domDigest !== pre.domDigest) ||
    (!post.observerPresent && (urlChanged || networkActivity));
  const focusChanged = Boolean(post.activeElementDesc && post.activeElementDesc !== pre.activeElementDesc);
  const checkedFlipped =
    pre.targetIsCheckboxLike && post.targetChecked !== undefined && post.targetChecked !== pre.targetChecked;

  const rawAfterVal = post.targetValue;
  const valueChanged = rawAfterVal !== undefined && rawAfterVal !== pre.targetValue;
  const safeValueReadback =
    rawAfterVal !== undefined ? (pre.targetIsPassword ? "[REDACTED]" : rawAfterVal) : undefined;

  const evidence: Contracts.ActionEvidence = {
    ...(safeValueReadback !== undefined ? { valueReadback: safeValueReadback } : {}),
    ...(pre.targetIsCheckboxLike ? { checkedFlipped } : {}),
    urlChanged,
    domMutated,
    focusChanged,
  };

  const confirmed = { effect: "confirmed" as const, evidence };
  const unverifiable = { effect: "unverifiable" as const, evidence };
  const noop = (reason: string) => ({ effect: "suspected_noop" as const, evidence: { ...evidence, reason } });
  const changed = urlChanged || domMutated || networkActivity;
  switch (op) {
    case "fill":
    case "type":
    case "select": {
      const matched =
        rawAfterVal !== undefined &&
        (op === "type"
          ? typedText !== undefined &&
            (typedText.length === 0 || (valueChanged && rawAfterVal.endsWith(typedText)))
          : expectedValue !== undefined && rawAfterVal === expectedValue);
      if (matched) return confirmed;
      if (valueChanged) {
        return {
          effect: "partial",
          evidence: { ...evidence, reason: op === "select" ? "selection_partial" : "value_transformed" },
        };
      }
      if ((op !== "fill" || rawAfterVal === undefined) && (domMutated || urlChanged)) return confirmed;
      return noop(op === "select" ? "selection_unchanged" : "value_unchanged");
    }
    case "click":
    case "press":
      return changed ||
        checkedFlipped ||
        valueChanged ||
        downloadTriggered ||
        (focusChanged && (op === "press" || pre.targetEditable))
        ? confirmed
        : noop("no_observable_state_change");
    // A hover over plain content legitimately changes nothing, so silence is not a failure signal.
    case "hover":
    case "eval":
      return changed ? confirmed : unverifiable;
    case "upload":
      return valueChanged || domMutated || networkActivity ? confirmed : noop("file_input_unchanged");
    case "scroll":
      return scrollChanged || domMutated || networkActivity ? confirmed : noop("scroll_position_unchanged");
    default:
      return confirmed;
  }
}
