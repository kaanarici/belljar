// SPDX-License-Identifier: Apache-2.0
import type {
  ActionEffect,
  ActionEvidence,
  ActionStep,
  BatchRunOptions,
  BrowserControl,
} from "@belljar/contracts";
import type { ActionNetworkMark, NetworkCapture } from "../network-capture.ts";
import type { InputResult, InputStep } from "./dispatch.ts";
import {
  awaitExpectation,
  collectObservedRequests,
  describeExpectation,
  findServerRejection,
  isTelemetryRequest,
} from "./expectations.ts";
import { executeEval } from "./page-ops.ts";
import {
  type CrossDocNavTracker,
  type PostActionReadback,
  settleAndReadPostState,
  startGlobalPreObserver,
} from "./settle.ts";
import type { FusedSnapshotSlot, PreActionState } from "./target.ts";

export interface ActionWindow {
  control: BrowserControl;
  capture: NetworkCapture;
  options: BatchRunOptions;
  stepApiStart: number;
  stepDlStart: number;
  stepNetMark: ActionNetworkMark;
  navTracker: CrossDocNavTracker | null;
}

export interface StepResult {
  value?: unknown;
  effect: ActionEffect;
  evidence: ActionEvidence;
  settledMs?: number;
  settledMeta?: { url: string; title: string };
  rerenderSurvived?: boolean;
  expectFailure?: string;
}

export async function evaluateScript(fn: string, window: ActionWindow): Promise<StepResult> {
  const { control, capture, stepNetMark, stepApiStart, stepDlStart, options } = window;
  let pre: PreActionState;
  try {
    pre = await startGlobalPreObserver(control);
  } catch {
    // A missing observer prevents verification, but the caller's script still runs exactly once.
    return { value: await executeEval(control, fn), effect: "unverifiable", evidence: {} };
  }
  const value = await executeEval(control, fn);
  const post = await settleAndReadPostState(control, capture, {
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
      ) || capture.getExchangeCount() > stepApiStart;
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

/** Only an expectation-free final input in the main document can reuse the settled snapshot. */
export async function evaluateInput(
  step: InputStep,
  ctl: BrowserControl,
  result: InputResult,
  window: ActionWindow,
  snapshot: FusedSnapshotSlot | undefined,
): Promise<StepResult> {
  const { control, options, capture, stepApiStart, stepDlStart, stepNetMark, navTracker } = window;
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
  const post = await settleAndReadPostState(ctl, capture, {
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
    collectObservedRequests(
      control.networkReceipts().filter((r) => r.startedAtMs >= stepNetMark.startedAtMs),
      capture.getApiExchanges(stepApiStart),
    );
  const observed = observeAll().filter((r) => !isTelemetryRequest(r, preOrigin));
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
    const verdict = await awaitExpectation(ctl, expectation, observeAll, expectDeadline);
    if (verdict.kind === "matched") {
      effect = "confirmed";
      evidence = {
        ...evidence,
        ...(verdict.requestMatched ? { requestMatched: verdict.requestMatched } : {}),
      };
      delete evidence.reason;
    } else {
      const expected = describeExpectation(expectation);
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
    const serverRejected = findServerRejection(observed, preOrigin);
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
  op: ActionStep["op"];
  pre: PreActionState;
  post: PostActionReadback;
  expectedValue?: string;
  typedText?: string;
  networkActivity: boolean;
  downloadTriggered: boolean;
  scrollChanged?: boolean;
}): { effect: ActionEffect; evidence: ActionEvidence } {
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

  const evidence: ActionEvidence = {
    ...(safeValueReadback !== undefined ? { valueReadback: safeValueReadback } : {}),
    ...(pre.targetIsCheckboxLike ? { checkedFlipped } : {}),
    urlChanged,
    domMutated,
    focusChanged,
  };

  if (op === "fill") {
    if (rawAfterVal !== undefined && expectedValue !== undefined && rawAfterVal === expectedValue) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "value_transformed" } };
    }
    if (rawAfterVal === undefined && (domMutated || urlChanged)) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "value_unchanged" } };
  }

  if (op === "type") {
    if (
      rawAfterVal !== undefined &&
      typedText !== undefined &&
      (typedText.length === 0 || (valueChanged && rawAfterVal.endsWith(typedText)))
    ) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "value_transformed" } };
    }
    if (domMutated || urlChanged) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "value_unchanged" } };
  }

  if (op === "select") {
    if (rawAfterVal !== undefined && expectedValue !== undefined && rawAfterVal === expectedValue) {
      return { effect: "confirmed", evidence };
    }
    if (valueChanged) {
      return { effect: "partial", evidence: { ...evidence, reason: "selection_partial" } };
    }
    if (domMutated || urlChanged) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "selection_unchanged" } };
  }

  if (op === "click") {
    if (checkedFlipped || urlChanged || domMutated || valueChanged || networkActivity || downloadTriggered) {
      return { effect: "confirmed", evidence };
    }
    if (focusChanged && pre.targetEditable) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "no_observable_state_change" },
    };
  }

  if (op === "press") {
    if (checkedFlipped || urlChanged || domMutated || valueChanged || networkActivity || downloadTriggered) {
      return { effect: "confirmed", evidence };
    }
    if (focusChanged) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "no_observable_state_change" },
    };
  }

  if (op === "hover") {
    // A hover over plain content legitimately changes nothing, so silence is not a failure signal.
    return urlChanged || domMutated || networkActivity
      ? { effect: "confirmed", evidence }
      : { effect: "unverifiable", evidence };
  }

  if (op === "upload") {
    if (valueChanged || domMutated || networkActivity) return { effect: "confirmed", evidence };
    return { effect: "suspected_noop", evidence: { ...evidence, reason: "file_input_unchanged" } };
  }

  if (op === "scroll") {
    if (scrollChanged || domMutated || networkActivity) {
      return { effect: "confirmed", evidence };
    }
    return {
      effect: "suspected_noop",
      evidence: { ...evidence, reason: "scroll_position_unchanged" },
    };
  }

  if (op === "eval") {
    if (urlChanged || domMutated || networkActivity) {
      return { effect: "confirmed", evidence };
    }
    return { effect: "unverifiable", evidence };
  }

  return { effect: "confirmed", evidence };
}
