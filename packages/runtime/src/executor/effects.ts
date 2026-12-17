// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { ActionNetworkMark, NetworkCapture } from "../network-capture.ts";
import type { InputResult, InputStep } from "./dispatch.ts";
import * as Expectations from "./expectations.ts";
import { executeEval } from "./page-ops.ts";
import * as Settle from "./settle.ts";
import type { FusedSnapshotSlot, PreActionState } from "./target.ts";

export interface ActionWindow {
  control: Contracts.BrowserControl;
  capture: NetworkCapture;
  options: Contracts.BatchRunOptions;
  stepApiStart: number;
  stepDlStart: number;
  stepNetMark: ActionNetworkMark;
  navTracker: Settle.CrossDocNavTracker | null;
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
  effect: Contracts.ActionEffect;
  evidence: Contracts.ActionEvidence;
  settledMs?: number;
  settledMeta?: { url: string; title: string };
  rerenderSurvived?: boolean;
  expectFailure?: string;
}

export async function evaluateScript(fn: string, window: ActionWindow): Promise<StepResult> {
  const { control, capture, stepNetMark, stepDlStart, options } = window;
  let pre: PreActionState;
  try {
    pre = await Settle.startGlobalPreObserver(control);
  } catch {
    // A missing observer prevents verification, but the caller's script still runs exactly once.
    return { value: await executeEval(control, fn), effect: "unverifiable", evidence: {} };
  }
  const value = await executeEval(control, fn);
  const post = await Settle.settleAndReadPostState(control, capture, {
    settleEnabled: false,
    windowMs: options.settleQuietMs ?? 50,
    maxMs: 0,
  });
  const networkActivity =
    control
      .networkReceipts()
      .some(
        (r) =>
          r.startedAtMs >= stepNetMark.startedAtMs &&
          (r.resourceType === "document" || r.resourceType === "xhr" || r.resourceType === "fetch"),
      ) || stepExchanges(window).length > 0;
  return {
    value,
    ...buildEvidenceAndEffect({
      op: "eval",
      pre,
      post,
      networkActivity,
      downloadTriggered: capture.getDownloads().length > stepDlStart,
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
  const { control, options, capture, stepDlStart, stepNetMark, navTracker } = window;
  const { pre: preState, expectedValue, typedText, scrollChanged } = result;
  const { settle: settleEnabled = true, settleQuietMs = 50, settleMaxMs = 2000 } = options;
  let expectFailure: string | undefined;
  let settledMeta: StepResult["settledMeta"];
  const preOrigin = preState.url ? URL.parse(preState.url)?.origin : undefined;
  const actionNetMark: ActionNetworkMark = {
    ...stepNetMark,
    ...(preOrigin ? { origin: preOrigin } : {}),
  };
  const expectDeadline = Date.now() + settleMaxMs;
  const expectation = "expect" in step ? step.expect : undefined;
  // `expect` keeps polling after settle, so only an expect-free last step can walk the snapshot early.
  // The fused walk is a top-document snapshot, so a step inside a frame settles without it.
  const fused = !expectation && ctl === control ? snapshot : undefined;
  if (fused) fused.attempted = true;
  const post = await Settle.settleAndReadPostState(ctl, capture, {
    settleEnabled,
    windowMs: settleQuietMs,
    maxMs: settleMaxMs,
    actionNetMark,
    ...(navTracker ? { navTracker } : {}),
    ...(fused ? { snapshotExpression: fused.expression } : {}),
  });
  if (fused && post.snapshot) fused.result = post.snapshot;
  if (!expectation && post.title !== undefined) settledMeta = { url: post.url, title: post.title };

  // An explicit `expect` matches every request in the action window (a cross-origin `/events`
  // write can be the point); only the no-expect heuristic below ignores telemetry.
  const observeAll = () =>
    Expectations.collectObservedRequests(
      control.networkReceipts().filter((r) => r.startedAtMs >= stepNetMark.startedAtMs),
      stepExchanges(window),
    );
  const observed = observeAll().filter((r) => !Expectations.isTelemetryRequest(r, preOrigin));
  const networkActivity =
    observed.some(
      (r) => r.resourceType === "document" || r.resourceType === "xhr" || r.resourceType === "fetch",
    ) || capture.getInFlightApiRequests(stepNetMark.seq).length > 0;
  const downloadTriggered = capture.getDownloads().length > stepDlStart;

  const evaluated = buildEvidenceAndEffect({
    op: step.op,
    pre: preState,
    post,
    ...(expectedValue !== undefined ? { expectedValue } : {}),
    ...(typedText !== undefined ? { typedText } : {}),
    networkActivity,
    downloadTriggered,
    ...(scrollChanged !== undefined ? { scrollChanged } : {}),
  });
  let { effect, evidence } = evaluated;
  if (expectation) {
    const verdict = await Expectations.awaitExpectation(ctl, expectation, observeAll, expectDeadline, (l) =>
      capture.onNetworkUpdate(l),
    );
    if (verdict.kind === "matched") {
      evidence = {
        ...evidence,
        ...(verdict.requestMatched ? { requestMatched: verdict.requestMatched } : {}),
      };
      delete evidence.reason;
      // Without a request matcher, a same-origin API rejection in the window outweighs a page match.
      const serverRejected = verdict.requestMatched
        ? undefined
        : Expectations.findServerRejection(
            observeAll().filter((r) => !Expectations.isTelemetryRequest(r, preOrigin)),
            preOrigin,
          );
      if (serverRejected) {
        effect = "partial";
        evidence = { ...evidence, serverRejected, reason: "server_rejected" };
      } else if (heldBefore) {
        effect = "unverifiable";
        evidence.reason = "expect_held_before_action";
      } else {
        effect = "confirmed";
      }
    } else {
      const expected = Expectations.describeExpectation(expectation);
      const reason = verdict.kind === "server_rejected" ? "server_rejected" : "expect_unmet";
      const closest = verdict.kind === "unmet" ? verdict.closest : verdict.serverRejected;
      effect = "suspected_noop";
      evidence = {
        ...evidence,
        ...(verdict.kind === "server_rejected" ? { serverRejected: verdict.serverRejected } : {}),
        expectMiss: {
          expected,
          ...(closest
            ? {
                closestRequest: {
                  method: closest.method,
                  url: closest.url,
                  ...(closest.status !== undefined ? { status: closest.status } : {}),
                },
              }
            : {}),
        },
        reason,
      };
      expectFailure =
        verdict.kind === "server_rejected"
          ? `${reason}: ${verdict.serverRejected.method} ${verdict.serverRejected.url} returned ${verdict.serverRejected.status} (expected ${expected})`
          : `${reason}: ${expected} not observed within ${settleMaxMs}ms`;
    }
  } else {
    const serverRejected = Expectations.findServerRejection(observed, preOrigin);
    if (serverRejected) {
      evidence = { ...evidence, serverRejected };
      if (effect === "confirmed") {
        effect = "partial";
        evidence.reason = "server_rejected";
      }
    }
  }

  return {
    effect,
    evidence,
    value: result.value,
    rerenderSurvived: result.rerenderSurvived,
    ...(settledMeta ? { settledMeta } : {}),
    ...(expectFailure ? { expectFailure } : {}),
    ...(settleEnabled ? { settledMs: post.settledMs } : {}),
  };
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
