// SPDX-License-Identifier: Apache-2.0
import * as Contracts from "@belljar/contracts";
import type { InputResult, InputStep } from "./dispatch.ts";
import { settleWithExpectation } from "./evidence-expect.ts";
import {
  buildBaseEvidence,
  buildCausalScope,
  type CausalNetworkScope,
  finalizeResult,
  formatLostDetail,
  inspectNetwork,
  type PositiveSettleOutcome,
  type PositiveSettleWindow,
  uncertainOutcome,
  waitForEventOrTime,
} from "./evidence-shared.ts";
import { probeTargetActivationListeners } from "./listener-probe.ts";
import * as Settle from "./settle.ts";
import type { FusedSnapshotSlot } from "./target.ts";

export type { PositiveSettleOutcome, PositiveSettleWindow } from "./evidence-shared.ts";

const CONSERVATIVE_NOOP_WINDOW_MS = 180;

interface UnannotatedCtx {
  readonly step: InputStep;
  readonly ctl: Contracts.BrowserControl;
  readonly result: InputResult;
  readonly window: PositiveSettleWindow;
  readonly fused: FusedSnapshotSlot | undefined;
  readonly preOrigin: string | undefined;
  readonly causalScope: CausalNetworkScope;
  readonly settleEnabled: boolean;
  readonly settleMaxMs: number;
  readonly deadline: number;
  readonly t0: number;
}

function finalizeRejected(
  ctx: UnannotatedCtx,
  post: Settle.PostActionReadback,
  rejected?: Contracts.ObservedActionRequest,
  reason = "server_rejected",
): PositiveSettleOutcome {
  const domMutated = post.totalMutations > 0 || (post.causalMutations ?? 0) > 0;
  const { evidence } = buildBaseEvidence(ctx.result.pre, post, { domMutated });
  return finalizeResult(
    domMutated ? "partial" : "suspected_noop",
    { ...evidence, ...(rejected ? { serverRejected: rejected } : {}), reason },
    post,
    ctx.result,
    ctx.fused,
    { settleEnabled: ctx.settleEnabled, expectationPresent: false, t0: ctx.t0 },
  );
}

function knownNoopOutcome(ctx: UnannotatedCtx, post: Settle.PostActionReadback): PositiveSettleOutcome {
  const { evidence } = buildBaseEvidence(ctx.result.pre, post, { urlChanged: false, domMutated: false });
  return finalizeResult(
    "suspected_noop",
    { ...evidence, reason: "no_observable_state_change" },
    post,
    ctx.result,
    ctx.fused,
    { settleEnabled: ctx.settleEnabled, expectationPresent: false, t0: ctx.t0 },
  );
}

/**
 * Whether this action's own handlers told the user something with an `alert`. A `confirm` or `prompt` asks
 * instead: answering it, above all with the default "no", does not show that the click did anything, and it
 * makes an alert beside it ("Cancelled") no proof either.
 *
 * Only the action's tab counts: that tab runs one thing at a time, so while the handlers run nothing else in it
 * can raise a dialog (Chrome lets no cross-origin frame raise any). The handlers must still run after the answer
 * was sent: a dialog that was due opens as they finish.
 */
function raisedAlert({ window }: UnannotatedCtx, post: Settle.PostActionReadback): boolean {
  if (window.tab === undefined) return false;
  const raised = (window.control.dialogEvents?.(window.tab) ?? []).filter((d) =>
    (post.inputWindows ?? []).some(([start, end]) => d.openedAtMs >= start && d.timestampMs < end),
  );
  return raised.length > 0 && raised.every((d) => d.type === "alert");
}

async function isKnownNoopAfterWindow(
  ctx: UnannotatedCtx,
  post: Settle.PostActionReadback,
): Promise<boolean> {
  const { step, result, window } = ctx;
  const pre = result.pre;
  if (
    step.op === "click" &&
    pre.targetIsFormSubmit &&
    post.invalidEventFired &&
    !post.submitEventFired &&
    !pre.targetHasInlineHandler
  ) {
    if (!window.bridge || !result.dispatchPoint) return false;
    const probe = await probeTargetActivationListeners(
      window.bridge,
      "blocked_submit",
      result.dispatchPoint,
      window.capture.mainFrameId,
    );
    return probe.known && !probe.hasListener;
  }
  if (step.op === "press" && !pre.targetHasInlineHandler && !pre.targetHasNativeAction && window.bridge) {
    const probe = await probeTargetActivationListeners(
      window.bridge,
      "press",
      undefined,
      window.capture.mainFrameId,
    );
    return probe.known && !probe.hasListener;
  }
  return false;
}

async function finalizeUnannotatedTerminal(
  ctx: UnannotatedCtx,
  hasPossibleHandler: boolean,
): Promise<PositiveSettleOutcome> {
  const { step, ctl, result, window, fused, preOrigin, causalScope, settleEnabled, deadline, t0 } = ctx;
  const { capture, navTracker } = window;
  const pre = result.pre;
  const post = await Settle.readPostActionState(ctl, {
    disconnect: true,
    ...(navTracker ? { navTracker } : {}),
    deadline: Math.max(deadline, Date.now() + 200),
    ...(fused?.expression ? { snapshotExpression: fused.expression } : {}),
    t0,
  });
  const alertRaised = raisedAlert(ctx, post);
  if (!hasPossibleHandler && !alertRaised) return knownNoopOutcome(ctx, post);

  const finalNet = inspectNetwork(window, preOrigin, causalScope);
  if (finalNet.failed.length > 0 && !navTracker?.detected) {
    return uncertainOutcome(
      "lost_reply",
      formatLostDetail(finalNet.failed),
      pre,
      post,
      result,
      settleEnabled,
      t0,
      fused,
    );
  }
  if (finalNet.readonlyBlocked)
    return finalizeRejected(ctx, post, undefined, Contracts.READ_ONLY_EGRESS_BLOCKED);
  if (finalNet.rejected) return finalizeRejected(ctx, post, finalNet.rejected);
  if (finalNet.okApi) {
    const { evidence } = buildBaseEvidence(pre, post, { domMutated: true });
    return finalizeResult("confirmed", { ...evidence, requestMatched: finalNet.okApi }, post, result, fused, {
      settleEnabled,
      expectationPresent: false,
      t0,
    });
  }

  const ambientSameDocNav = Boolean(capture.hasAmbientSameDocNav || pre.ambientNavSeen);
  const rawUrlChanged = Boolean(post.url && pre.url && post.url !== pre.url);
  const causalUrlChanged = Boolean(
    rawUrlChanged && !ambientSameDocNav && (post.urlChangedInInputTurn || pre.targetIsAnchorLink),
  );
  const { evidence, checkedFlipped, valueChanged, focusChanged } = buildBaseEvidence(pre, post, {
    urlChanged: causalUrlChanged,
  });
  const positive =
    alertRaised ||
    causalUrlChanged ||
    checkedFlipped ||
    valueChanged ||
    Boolean(post.persistentDomChanged) ||
    (focusChanged && (step.op === "press" || pre.targetEditable));
  if (positive) {
    const shown = alertRaised ? { ...evidence, alertRaised } : evidence;
    return finalizeResult("confirmed", shown, post, result, fused, {
      settleEnabled,
      expectationPresent: false,
      t0,
    });
  }
  if (await isKnownNoopAfterWindow(ctx, post)) return knownNoopOutcome(ctx, post);

  return uncertainOutcome(
    "unconfirmed_handler_activity",
    `${step.op} invoked handler(s) or native activation without observable causal confirmation`,
    pre,
    post,
    result,
    settleEnabled,
    t0,
    fused,
  );
}

async function tryDirectLocalConfirm(ctx: UnannotatedCtx): Promise<PositiveSettleOutcome | null> {
  const { step, ctl, result, window, fused, preOrigin, causalScope, settleEnabled, deadline, t0 } = ctx;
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
  const afterNet = inspectNetwork(window, preOrigin, causalScope);
  const { evidence, checkedFlipped, valueChanged, focusChanged } = buildBaseEvidence(pre, post);
  if (
    afterNet.inFlight.length === 0 &&
    afterNet.failed.length === 0 &&
    !afterNet.readonlyBlocked &&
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

async function confirmCrossDocNav(ctx: UnannotatedCtx): Promise<PositiveSettleOutcome> {
  const { ctl, result, window, fused, settleEnabled, deadline, t0 } = ctx;
  const { control, navTracker } = window;
  const pre = result.pre;
  const post = await Settle.readPostNavigationState(
    ctl,
    navTracker as Settle.CrossDocNavTracker,
    deadline,
    t0,
  );
  const docStatus = navTracker?.documentStatus ?? control.getLastMainDocumentStatus?.();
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

async function tryCausalSameDocNav(
  ctx: UnannotatedCtx,
  readFinal: () => Promise<Settle.PostActionReadback>,
): Promise<PositiveSettleOutcome | null> {
  const { ctl, result, window, fused, settleEnabled, deadline, t0 } = ctx;
  const { navTracker } = window;
  const pre = result.pre;
  const probePost = await Settle.readPostActionState(ctl, {
    disconnect: false,
    ...(navTracker ? { navTracker } : {}),
    deadline,
    t0,
  });
  const rawUrlChanged = Boolean(probePost.url && pre.url && probePost.url !== pre.url);
  if (!(rawUrlChanged && (probePost.urlChangedInInputTurn || pre.targetIsAnchorLink))) return null;
  const post = await readFinal();
  const { evidence } = buildBaseEvidence(pre, post, { urlChanged: true });
  return finalizeResult("confirmed", evidence, post, result, fused, {
    settleEnabled,
    expectationPresent: false,
    t0,
  });
}

async function settleClickOrPressUnannotated(ctx: UnannotatedCtx): Promise<PositiveSettleOutcome> {
  const {
    step,
    ctl,
    result,
    window,
    fused,
    preOrigin,
    causalScope,
    settleEnabled,
    settleMaxMs,
    deadline,
    t0,
  } = ctx;
  const { capture, navTracker } = window;
  const pre = result.pre;
  const hasPossibleHandler = result.hasPossibleHandler !== false;
  if (!hasPossibleHandler) return finalizeUnannotatedTerminal(ctx, false);

  const hasEventStream = capture.isNetworkDomainEnabled || navTracker !== null;
  const noopDeadline =
    Date.now() + (settleEnabled && hasEventStream ? Math.min(settleMaxMs, CONSERVATIVE_NOOP_WINDOW_MS) : 0);
  const isDirectCandidate = pre.targetIsCheckboxLike || pre.targetEditable || step.op === "press";
  let checkedDirectControl = false;
  let checkedSameDocNav = false;

  const readFinal = () =>
    Settle.readPostActionState(ctl, {
      disconnect: true,
      ...(navTracker ? { navTracker } : {}),
      deadline,
      ...(fused?.expression ? { snapshotExpression: fused.expression } : {}),
      t0,
    });

  for (;;) {
    const net = inspectNetwork(window, preOrigin, causalScope);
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
    if (net.readonlyBlocked)
      return finalizeRejected(ctx, await readFinal(), undefined, Contracts.READ_ONLY_EGRESS_BLOCKED);
    if (net.rejected) return finalizeRejected(ctx, await readFinal(), net.rejected);
    if (navTracker?.detected) return confirmCrossDocNav(ctx);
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
    const ambientSameDocNav = Boolean(capture.hasAmbientSameDocNav || pre.ambientNavSeen);
    if (
      !checkedSameDocNav &&
      navTracker?.sameDocNavigated &&
      !ambientSameDocNav &&
      net.inFlight.length === 0 &&
      !navTracker.started
    ) {
      checkedSameDocNav = true;
      const sameDoc = await tryCausalSameDocNav(ctx, readFinal);
      if (sameDoc) return sameDoc;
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
      const direct = await tryDirectLocalConfirm(ctx);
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
      return finalizeUnannotatedTerminal(ctx, true);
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
    const hasPossibleHandler = result.hasPossibleHandler !== false;
    return settleClickOrPressUnannotated({
      step,
      ctl,
      result,
      window,
      fused,
      preOrigin,
      causalScope: buildCausalScope(window, result, { allowUnconfirmedRequests: hasPossibleHandler }),
      settleEnabled,
      settleMaxMs,
      deadline: Date.now() + settleMaxMs,
      t0,
    });
  }

  const causalScope = buildCausalScope(window, result);
  const deadline = Date.now() + settleMaxMs;
  if (settleEnabled && capture.isNetworkDomainEnabled) {
    while (Date.now() < deadline) {
      const net = inspectNetwork(window, preOrigin, causalScope);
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
  const net = inspectNetwork(window, preOrigin, causalScope);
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
