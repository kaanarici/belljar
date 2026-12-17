// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { InputResult } from "./dispatch.ts";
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
import * as Expectations from "./expectations.ts";
import * as Settle from "./settle.ts";
import type { PreActionState } from "./target.ts";

function watchForFailure(
  window: PositiveSettleWindow,
  preOrigin: string | undefined,
  causalScope: CausalNetworkScope,
  expectReq: Contracts.ActionRequestExpectation | undefined,
): { promise: Promise<Expectations.ObservedRequest | null>; cancel: () => void } {
  let done = false;
  let offNet: (() => void) | null = null;
  const findFailed = (): Expectations.ObservedRequest | null => {
    const net = inspectNetwork(window, preOrigin, causalScope);
    if (expectReq) {
      return (
        net.all.find(
          (r) => r.failed === true && !r.canceled && Expectations.requestShapeMatches(expectReq, r),
        ) ?? null
      );
    }
    return window.navTracker?.detected ? null : (net.failed[0] ?? null);
  };
  let resolveFn: ((hit: Expectations.ObservedRequest | null) => void) | null = null;
  const promise = new Promise<Expectations.ObservedRequest | null>((resolve) => {
    resolveFn = resolve;
    const hit = findFailed();
    if (hit) {
      done = true;
      resolve(hit);
      return;
    }
    offNet = window.capture.onNetworkUpdate(() => {
      if (done) return;
      const f = findFailed();
      if (f) {
        done = true;
        offNet?.();
        resolve(f);
      }
    });
  });
  return {
    promise,
    cancel: () => {
      if (done) return;
      done = true;
      offNet?.();
      resolveFn?.(null);
    },
  };
}

function buildExpectFailure(
  pre: PreActionState,
  post: Settle.PostActionReadback,
  expectation: Contracts.ActionExpectation,
  verdict: Expectations.ExpectationVerdict,
  settleMaxMs: number,
  result: InputResult,
  settleEnabled: boolean,
  t0: number,
): PositiveSettleOutcome {
  const { evidence } = buildBaseEvidence(pre, post);
  const expected = Expectations.describeExpectation(expectation);
  const reason = verdict.kind === "server_rejected" ? "server_rejected" : "expect_unmet";
  const closest =
    verdict.kind === "unmet"
      ? verdict.closest
      : verdict.kind === "server_rejected"
        ? verdict.serverRejected
        : undefined;
  const expectFailure =
    verdict.kind === "server_rejected"
      ? `${reason}: ${verdict.serverRejected.method} ${verdict.serverRejected.url} returned ${verdict.serverRejected.status} (expected ${expected})`
      : `${reason}: ${expected} not observed within ${settleMaxMs}ms`;
  return finalizeResult(
    "suspected_noop",
    {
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
    },
    post,
    result,
    undefined,
    { settleEnabled, expectationPresent: true, expectFailure, t0 },
  );
}

async function waitPageClause(
  ctl: Contracts.BrowserControl,
  expectation: Contracts.ActionExpectation,
  window: PositiveSettleWindow,
  preOrigin: string | undefined,
  causalScope: CausalNetworkScope,
  deadline: number,
  t0: number,
): Promise<
  | { kind: "matched" }
  | { kind: "nav" }
  | { kind: "lost"; req: Expectations.ObservedRequest }
  | { kind: "unmet" }
> {
  const { navTracker } = window;
  if (navTracker?.detected) {
    if (!navTracker.domContentLoaded) {
      await navTracker.waitForDocumentReady(Math.max(10, deadline - Date.now()));
    }
    const postNav = await Settle.readPostNavigationState(ctl, navTracker, deadline, t0);
    const urlOk = expectation.urlContains === undefined || postNav.url.includes(expectation.urlContains);
    if (!urlOk) return { kind: "unmet" };
    if (expectation.textContains === undefined) return { kind: "matched" };
    const pred = await Settle.waitForPagePredicate(ctl, {
      ...(expectation.urlContains !== undefined ? { urlContains: expectation.urlContains } : {}),
      textContains: expectation.textContains,
      timeoutMs: Math.max(1, deadline - Date.now()),
    }).catch(() => ({ matched: false, url: postNav.url }));
    return pred.matched ? { kind: "matched" } : { kind: "unmet" };
  }
  const failWatch = watchForFailure(window, preOrigin, causalScope, expectation.request);
  const predPromise = Settle.waitForPagePredicate(ctl, {
    ...(expectation.urlContains !== undefined ? { urlContains: expectation.urlContains } : {}),
    ...(expectation.textContains !== undefined ? { textContains: expectation.textContains } : {}),
    timeoutMs: Math.max(1, deadline - Date.now()),
  }).catch(() => ({ matched: false, url: "" }));
  const racers: Array<
    Promise<
      | { kind: "pred"; matched: boolean }
      | { kind: "nav" }
      | { kind: "fail"; req: Expectations.ObservedRequest | null }
    >
  > = [
    predPromise.then((r) => ({ kind: "pred" as const, matched: r.matched })),
    failWatch.promise.then((req) => ({ kind: "fail" as const, req })),
  ];
  if (navTracker) racers.push(navTracker.detectedPromise.then(() => ({ kind: "nav" as const })));
  const winner = await Promise.race(racers);
  failWatch.cancel();
  if (winner.kind === "nav") return { kind: "nav" };
  if (winner.kind === "fail" && winner.req) return { kind: "lost", req: winner.req };
  return winner.kind === "pred" && winner.matched ? { kind: "matched" } : { kind: "unmet" };
}

async function finalizeMatchedPageExpect(
  ctl: Contracts.BrowserControl,
  expectation: Contracts.ActionExpectation,
  requestMatched: Contracts.ObservedActionRequest | undefined,
  result: InputResult,
  window: PositiveSettleWindow,
  preOrigin: string | undefined,
  causalScope: CausalNetworkScope,
  heldBefore: boolean,
  settleEnabled: boolean,
  settleMaxMs: number,
  deadline: number,
  t0: number,
): Promise<PositiveSettleOutcome> {
  const { capture, navTracker } = window;
  const pre = result.pre;
  // Wait for any in-flight same-origin API call so an optimistic DOM/URL match never hides a 500 or lost reply.
  while (!expectation.request && Date.now() < deadline) {
    const netNow = inspectNetwork(window, preOrigin, causalScope);
    if (netNow.failed.length > 0 && !navTracker?.detected) {
      await Settle.disconnectActionObserver(ctl);
      return uncertainOutcome(
        "lost_reply",
        formatLostDetail(netNow.failed),
        pre,
        null,
        result,
        settleEnabled,
        t0,
      );
    }
    if (netNow.sameOriginInFlight.length === 0) break;
    await waitForEventOrTime(capture, navTracker, deadline);
  }
  const netAfter = inspectNetwork(window, preOrigin, causalScope);
  if (!expectation.request && netAfter.failed.length > 0 && !navTracker?.detected) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "lost_reply",
      formatLostDetail(netAfter.failed),
      pre,
      null,
      result,
      settleEnabled,
      t0,
    );
  }
  if (!expectation.request && netAfter.sameOriginInFlight.length > 0) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "in_flight_timeout",
      `${netAfter.sameOriginInFlight.length} destination request(s) still in flight after ${settleMaxMs}ms`,
      pre,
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
    t0,
  });
  const { evidence } = buildBaseEvidence(pre, post, {
    domMutated: post.totalMutations > 0 || post.url !== pre.url,
  });
  const mergedEvidence: Contracts.ActionEvidence = {
    ...evidence,
    ...(requestMatched ? { requestMatched } : {}),
  };
  const serverRejected = expectation.request
    ? undefined
    : Expectations.findServerRejection(netAfter.filtered, preOrigin);
  if (serverRejected) {
    return finalizeResult(
      "partial",
      { ...mergedEvidence, serverRejected, reason: "server_rejected" },
      post,
      result,
      undefined,
      { settleEnabled, expectationPresent: true, t0 },
    );
  }
  if (heldBefore) {
    return finalizeResult(
      "unverifiable",
      { ...mergedEvidence, reason: "expect_held_before_action" },
      post,
      result,
      undefined,
      { settleEnabled, expectationPresent: true, t0 },
    );
  }
  return finalizeResult("confirmed", mergedEvidence, post, result, undefined, {
    settleEnabled,
    expectationPresent: true,
    t0,
  });
}

async function finalizeExpiredExpect(
  ctl: Contracts.BrowserControl,
  expectation: Contracts.ActionExpectation,
  result: InputResult,
  window: PositiveSettleWindow,
  preOrigin: string | undefined,
  causalScope: CausalNetworkScope,
  settleEnabled: boolean,
  settleMaxMs: number,
  t0: number,
): Promise<PositiveSettleOutcome> {
  const { navTracker } = window;
  const pre = result.pre;
  const finalNet = inspectNetwork(window, preOrigin, causalScope);
  const reqExp = expectation.request;
  const relevantFailed = reqExp
    ? finalNet.all.filter(
        (r) => r.failed === true && !r.canceled && Expectations.requestShapeMatches(reqExp, r),
      )
    : finalNet.failed;
  if (relevantFailed.length > 0 && !navTracker?.detected) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "lost_reply",
      formatLostDetail(relevantFailed),
      pre,
      null,
      result,
      settleEnabled,
      t0,
    );
  }
  const relevantInFlight = reqExp
    ? finalNet.all.filter(
        (r) => r.finished === false && !r.failed && Expectations.requestShapeMatches(reqExp, r),
      )
    : finalNet.inFlight;
  if (relevantInFlight.length > 0) {
    await Settle.disconnectActionObserver(ctl);
    return uncertainOutcome(
      "in_flight_timeout",
      `${relevantInFlight.length} destination request(s) still in flight after ${settleMaxMs}ms`,
      pre,
      null,
      result,
      settleEnabled,
      t0,
    );
  }
  const post = await Settle.readPostActionState(ctl, {
    disconnect: true,
    ...(navTracker ? { navTracker } : {}),
    deadline: Date.now() + 200,
    t0,
  });
  const verdict = Expectations.evaluateExpectation(expectation, finalNet.all, {
    url: post.url,
    hasText: false,
  });
  return buildExpectFailure(pre, post, expectation, verdict, settleMaxMs, result, settleEnabled, t0);
}

export async function settleWithExpectation(
  ctl: Contracts.BrowserControl,
  expectation: Contracts.ActionExpectation,
  result: InputResult,
  window: PositiveSettleWindow,
  preOrigin: string | undefined,
  heldBefore: boolean,
  settleEnabled: boolean,
  settleMaxMs: number,
  t0: number,
): Promise<PositiveSettleOutcome> {
  const { capture, navTracker } = window;
  const pre = result.pre;
  const causalScope = buildCausalScope(window, result);
  const deadline = Date.now() + settleMaxMs;
  const needsPage = expectation.urlContains !== undefined || expectation.textContains !== undefined;
  let requestMatched: Contracts.ObservedActionRequest | undefined;

  while (Date.now() <= deadline) {
    const net = inspectNetwork(window, preOrigin, causalScope);
    if (expectation.request) {
      const reqExp = expectation.request;
      const failedMatch = net.all.find(
        (r) => r.failed === true && !r.canceled && Expectations.requestShapeMatches(reqExp, r),
      );
      if (failedMatch) {
        await Settle.disconnectActionObserver(ctl);
        return uncertainOutcome(
          "lost_reply",
          formatLostDetail([failedMatch]),
          pre,
          null,
          result,
          settleEnabled,
          t0,
        );
      }
      const reqVerdict = Expectations.evaluateExpectation({ request: reqExp }, net.all, {
        url: "",
        hasText: true,
      });
      if (reqVerdict.kind === "server_rejected") {
        const post = await Settle.readPostActionState(ctl, {
          disconnect: true,
          ...(navTracker ? { navTracker } : {}),
          deadline,
          t0,
        });
        return buildExpectFailure(pre, post, expectation, reqVerdict, settleMaxMs, result, settleEnabled, t0);
      }
      if (reqVerdict.kind === "matched") {
        requestMatched = reqVerdict.requestMatched;
      } else {
        if (Date.now() >= deadline) break;
        await waitForEventOrTime(capture, navTracker, deadline);
        continue;
      }
    } else if (net.failed.length > 0 && !navTracker?.detected) {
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

    if (!needsPage) {
      const post = await Settle.readPostActionState(ctl, {
        disconnect: true,
        ...(navTracker ? { navTracker } : {}),
        deadline,
        t0,
      });
      const { evidence } = buildBaseEvidence(pre, post, { domMutated: true });
      return finalizeResult(
        "confirmed",
        { ...evidence, ...(requestMatched ? { requestMatched } : {}) },
        post,
        result,
        undefined,
        { settleEnabled, expectationPresent: true, t0 },
      );
    }

    const pageRes = await waitPageClause(ctl, expectation, window, preOrigin, causalScope, deadline, t0);
    if (pageRes.kind === "nav") continue;
    if (pageRes.kind === "lost") {
      await Settle.disconnectActionObserver(ctl);
      return uncertainOutcome(
        "lost_reply",
        formatLostDetail([pageRes.req]),
        pre,
        null,
        result,
        settleEnabled,
        t0,
      );
    }
    if (pageRes.kind === "matched") {
      return finalizeMatchedPageExpect(
        ctl,
        expectation,
        requestMatched,
        result,
        window,
        preOrigin,
        causalScope,
        heldBefore,
        settleEnabled,
        settleMaxMs,
        deadline,
        t0,
      );
    }
    if (Date.now() >= deadline) break;
    await waitForEventOrTime(capture, navTracker, deadline);
  }

  return finalizeExpiredExpect(
    ctl,
    expectation,
    result,
    window,
    preOrigin,
    causalScope,
    settleEnabled,
    settleMaxMs,
    t0,
  );
}
