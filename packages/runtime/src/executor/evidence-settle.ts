// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { InputResult, InputStep } from "./dispatch.ts";
import { settleWithExpectation } from "./evidence-expect.ts";
import {
  buildBaseEvidence,
  finalizeResult,
  formatLostDetail,
  inspectNetwork,
  type PositiveSettleOutcome,
  type PositiveSettleWindow,
  uncertainOutcome,
  waitForEventOrTime,
} from "./evidence-shared.ts";
import * as Settle from "./settle.ts";
import type { FusedSnapshotSlot, PreActionState } from "./target.ts";

export type { PositiveSettleOutcome, PositiveSettleWindow } from "./evidence-shared.ts";

const CONSERVATIVE_NOOP_WINDOW_MS = 180;

function finalizeRejected(
  pre: PreActionState,
  post: Settle.PostActionReadback,
  rejected: Contracts.ObservedActionRequest,
  result: InputResult,
  fused: FusedSnapshotSlot | undefined,
  settleEnabled: boolean,
  t0: number,
): PositiveSettleOutcome {
  const domMutated = post.totalMutations > 0 || (post.causalMutations ?? 0) > 0;
  const { evidence } = buildBaseEvidence(pre, post, { domMutated });
  return finalizeResult(
    domMutated ? "partial" : "suspected_noop",
    { ...evidence, serverRejected: rejected, reason: "server_rejected" },
    post,
    result,
    fused,
    { settleEnabled, expectationPresent: false, t0 },
  );
}

async function finalizeUnannotatedTerminal(
  step: InputStep,
  ctl: Contracts.BrowserControl,
  result: InputResult,
  window: PositiveSettleWindow,
  fused: FusedSnapshotSlot | undefined,
  preOrigin: string | undefined,
  settleEnabled: boolean,
  deadline: number,
  t0: number,
): Promise<PositiveSettleOutcome> {
  const { navTracker } = window;
  const pre = result.pre;
  const snapExpr = fused?.expression;
  const post = await Settle.readPostActionState(ctl, {
    disconnect: true,
    ...(navTracker ? { navTracker } : {}),
    deadline: Math.max(deadline, Date.now() + 200),
    ...(snapExpr ? { snapshotExpression: snapExpr } : {}),
    t0,
  });
  const finalNet = inspectNetwork(window, preOrigin);
  if (finalNet.failed.length > 0 && !navTracker?.detected) {
    return uncertainOutcome(
      "lost_reply",
      formatLostDetail(finalNet.failed),
      pre,
      post,
      result,
      settleEnabled,
      t0,
    );
  }
  if (finalNet.rejected) {
    return finalizeRejected(pre, post, finalNet.rejected, result, fused, settleEnabled, t0);
  }
  if (finalNet.okApi) {
    const { evidence } = buildBaseEvidence(pre, post, { domMutated: true });
    return finalizeResult("confirmed", { ...evidence, requestMatched: finalNet.okApi }, post, result, fused, {
      settleEnabled,
      expectationPresent: false,
      t0,
    });
  }
  const { evidence, urlChanged, checkedFlipped, valueChanged, focusChanged } = buildBaseEvidence(pre, post);
  const positive =
    urlChanged ||
    checkedFlipped ||
    valueChanged ||
    Boolean(post.persistentDomChanged) ||
    (focusChanged && (step.op === "press" || pre.targetEditable));
  return finalizeResult(
    positive ? "confirmed" : "suspected_noop",
    positive ? evidence : { ...evidence, domMutated: false, reason: "no_observable_state_change" },
    post,
    result,
    fused,
    { settleEnabled, expectationPresent: false, t0 },
  );
}

async function tryDirectLocalConfirm(
  step: InputStep,
  ctl: Contracts.BrowserControl,
  result: InputResult,
  window: PositiveSettleWindow,
  fused: FusedSnapshotSlot | undefined,
  preOrigin: string | undefined,
  settleEnabled: boolean,
  deadline: number,
  t0: number,
): Promise<PositiveSettleOutcome | null> {
  const { navTracker } = window;
  const pre = result.pre;
  const post = await Settle.readPostActionState(ctl, {
    disconnect: false,
    disconnectIfDirectChange: {
      preChecked: pre.targetChecked,
      preValue: pre.targetValue,
      preActive: pre.activeElementDesc,
      checkFocus: step.op === "press" || pre.targetEditable,
      isCheckboxLike: pre.targetIsCheckboxLike,
    },
    ...(navTracker ? { navTracker } : {}),
    deadline,
    t0,
  });
  const afterNet = inspectNetwork(window, preOrigin);
  const { evidence, checkedFlipped, valueChanged, focusChanged } = buildBaseEvidence(pre, post);
  if (
    afterNet.inFlight.length === 0 &&
    afterNet.failed.length === 0 &&
    !afterNet.rejected &&
    !navTracker?.started &&
    (checkedFlipped || valueChanged || (focusChanged && (step.op === "press" || pre.targetEditable)))
  ) {
    return finalizeResult("confirmed", evidence, post, result, fused, {
      settleEnabled,
      expectationPresent: false,
      t0,
    });
  }
  return null;
}

async function settleClickOrPressUnannotated(
  step: InputStep,
  ctl: Contracts.BrowserControl,
  result: InputResult,
  window: PositiveSettleWindow,
  fused: FusedSnapshotSlot | undefined,
  preOrigin: string | undefined,
  settleEnabled: boolean,
  settleMaxMs: number,
  t0: number,
): Promise<PositiveSettleOutcome> {
  const { control, capture, navTracker } = window;
  const pre = result.pre;
  const hasEventStream = capture.isNetworkDomainEnabled || navTracker !== null;
  const deadline = Date.now() + settleMaxMs;
  const noopDeadline =
    Date.now() + (settleEnabled && hasEventStream ? Math.min(settleMaxMs, CONSERVATIVE_NOOP_WINDOW_MS) : 0);
  const snapExpr = fused?.expression;
  const isDirectCandidate = pre.targetIsCheckboxLike || pre.targetEditable || step.op === "press";
  let checkedDirectControl = false;

  const readFinal = () =>
    Settle.readPostActionState(ctl, {
      disconnect: true,
      ...(navTracker ? { navTracker } : {}),
      deadline,
      ...(snapExpr ? { snapshotExpression: snapExpr } : {}),
      t0,
    });

  for (;;) {
    const net = inspectNetwork(window, preOrigin);
    if (net.failed.length > 0 && !navTracker?.detected) {
      await Settle.disconnectActionObserver(ctl);
      return uncertainOutcome(
        "lost_reply",
        formatLostDetail(net.failed),
        pre,
        null,
        result,
        settleEnabled,
        t0,
      );
    }
    if (net.rejected) {
      return finalizeRejected(pre, await readFinal(), net.rejected, result, fused, settleEnabled, t0);
    }
    if (navTracker?.detected) {
      const post = await Settle.readPostNavigationState(ctl, navTracker, deadline, t0);
      const docStatus = navTracker.documentStatus ?? control.getLastMainDocumentStatus?.();
      const urlChanged = Boolean(post.url && pre.url && post.url !== pre.url);
      const { evidence } = buildBaseEvidence(pre, post, { urlChanged, domMutated: true });
      const rejectedNav = docStatus !== undefined && docStatus >= 400;
      return finalizeResult(
        rejectedNav ? "suspected_noop" : "confirmed",
        rejectedNav ? { ...evidence, reason: "nav_server_rejected" } : evidence,
        post,
        result,
        fused,
        { settleEnabled, expectationPresent: false, t0 },
      );
    }
    if (net.downloadTriggered) {
      const post = await readFinal();
      return finalizeResult("confirmed", buildBaseEvidence(pre, post).evidence, post, result, fused, {
        settleEnabled,
        expectationPresent: false,
        t0,
      });
    }
    if (net.okApi && net.inFlight.length === 0 && !navTracker?.started) {
      const post = await readFinal();
      const { evidence } = buildBaseEvidence(pre, post, { domMutated: true });
      return finalizeResult("confirmed", { ...evidence, requestMatched: net.okApi }, post, result, fused, {
        settleEnabled,
        expectationPresent: false,
        t0,
      });
    }
    if (navTracker?.sameDocNavigated && net.inFlight.length === 0 && !navTracker.started) {
      const post = await readFinal();
      const { evidence, urlChanged } = buildBaseEvidence(pre, post);
      if (urlChanged) {
        return finalizeResult("confirmed", evidence, post, result, fused, {
          settleEnabled,
          expectationPresent: false,
          t0,
        });
      }
    }
    if (
      !checkedDirectControl &&
      isDirectCandidate &&
      net.inFlight.length === 0 &&
      !navTracker?.started &&
      settleEnabled &&
      hasEventStream
    ) {
      checkedDirectControl = true;
      const direct = await tryDirectLocalConfirm(
        step,
        ctl,
        result,
        window,
        fused,
        preOrigin,
        settleEnabled,
        deadline,
        t0,
      );
      if (direct) return direct;
    }

    const hasActiveWork = net.inFlight.length > 0 || Boolean(navTracker?.started);
    const now = Date.now();
    if (!settleEnabled || !hasEventStream || (!hasActiveWork && now >= noopDeadline) || now >= deadline) {
      if (now >= deadline && net.inFlight.length > 0) {
        await Settle.disconnectActionObserver(ctl);
        return uncertainOutcome(
          "in_flight_timeout",
          `${net.inFlight.length} destination request(s) still in flight after ${settleMaxMs}ms`,
          pre,
          null,
          result,
          settleEnabled,
          t0,
        );
      }
      return finalizeUnannotatedTerminal(
        step,
        ctl,
        result,
        window,
        fused,
        preOrigin,
        settleEnabled,
        deadline,
        t0,
      );
    }

    await waitForEventOrTime(capture, navTracker, hasActiveWork ? deadline : noopDeadline);
  }
}

export async function settleWithPositiveEvidence(
  step: InputStep,
  ctl: Contracts.BrowserControl,
  result: InputResult,
  window: PositiveSettleWindow,
  snapshot: FusedSnapshotSlot | undefined,
  heldBefore: boolean,
  fallbackClassify: (
    post: Settle.PostActionReadback,
    networkActivity: boolean,
    downloadTriggered: boolean,
  ) => { effect: Contracts.ActionEffect; evidence: Contracts.ActionEvidence },
): Promise<PositiveSettleOutcome> {
  const t0 = performance.now();
  const { control, options, capture, navTracker } = window;
  const { settle: settleEnabled = true, settleMaxMs = 2000 } = options;
  const preOrigin = result.pre.url ? URL.parse(result.pre.url)?.origin : undefined;
  const expectation = "expect" in step ? step.expect : undefined;
  const fused = !expectation && ctl === control ? snapshot : undefined;
  if (fused) fused.attempted = true;

  if (expectation) {
    return settleWithExpectation(
      ctl,
      expectation,
      result,
      window,
      preOrigin,
      heldBefore,
      settleEnabled,
      settleMaxMs,
      t0,
    );
  }
  if (step.op === "click" || step.op === "press") {
    return settleClickOrPressUnannotated(
      step,
      ctl,
      result,
      window,
      fused,
      preOrigin,
      settleEnabled,
      settleMaxMs,
      t0,
    );
  }

  const deadline = Date.now() + settleMaxMs;
  if (settleEnabled && capture.isNetworkDomainEnabled) {
    while (Date.now() < deadline) {
      const net = inspectNetwork(window, preOrigin);
      if (net.failed.length > 0 && !navTracker?.detected) {
        await Settle.disconnectActionObserver(ctl);
        return uncertainOutcome(
          "lost_reply",
          formatLostDetail(net.failed),
          result.pre,
          null,
          result,
          settleEnabled,
          t0,
        );
      }
      if (net.sameOriginInFlight.length === 0) break;
      await waitForEventOrTime(capture, navTracker, deadline);
    }
  }
  const net = inspectNetwork(window, preOrigin);
  if (net.failed.length > 0 && !navTracker?.detected) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "lost_reply",
      formatLostDetail(net.failed),
      result.pre,
      null,
      result,
      settleEnabled,
      t0,
    );
  }
  if (net.sameOriginInFlight.length > 0 && Date.now() >= deadline) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "in_flight_timeout",
      `${net.sameOriginInFlight.length} destination request(s) still in flight after ${settleMaxMs}ms`,
      result.pre,
      null,
      result,
      settleEnabled,
      t0,
    );
  }
  const post = await Settle.readPostActionState(ctl, {
    disconnect: true,
    ...(navTracker ? { navTracker } : {}),
    deadline,
    ...(fused ? { snapshotExpression: fused.expression } : {}),
    t0,
  });
  const networkActivity =
    Boolean(net.okApi) ||
    net.filtered.some((r) => r.resourceType === "document" && r.finished === true && !r.failed);
  let { effect, evidence } = fallbackClassify(post, networkActivity, net.downloadTriggered);
  if (net.rejected) {
    evidence = { ...evidence, serverRejected: net.rejected };
    if (effect === "confirmed") {
      effect = "partial";
      evidence.reason = "server_rejected";
    }
  }
  return finalizeResult(effect, evidence, post, result, fused, {
    settleEnabled,
    expectationPresent: false,
    t0,
  });
}
