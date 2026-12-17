// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { NetworkCapture, ObservedRequestOutcome } from "../network-capture.ts";
import type { InputResult } from "./dispatch.ts";
import * as Expectations from "./expectations.ts";
import type * as Settle from "./settle.ts";
import type { FusedSnapshotSlot, PreActionState } from "./target.ts";

export interface PositiveSettleWindow {
  control: Contracts.BrowserControl;
  capture: NetworkCapture;
  options: Contracts.BatchRunOptions;
  stepApiStart: number;
  stepDlStart: number;
  stepNetMark: { readonly seq: number; readonly startedAtMs: number };
  navTracker: Settle.CrossDocNavTracker | null;
}

export interface PositiveSettleOutcome {
  value?: unknown;
  outcome?: Contracts.TerminalOutcome;
  effect: Contracts.ActionEffect;
  evidence: Contracts.ActionEvidence;
  settledMs?: number;
  settledMeta?: { url: string; title: string };
  rerenderSurvived?: boolean;
  expectFailure?: string;
}

export interface NetworkSnapshot {
  all: Expectations.ObservedRequest[];
  filtered: Expectations.ObservedRequest[];
  inFlight: Expectations.ObservedRequest[];
  sameOriginInFlight: Expectations.ObservedRequest[];
  failed: Expectations.ObservedRequest[];
  rejected: Contracts.ObservedActionRequest | undefined;
  okApi: Contracts.ObservedActionRequest | undefined;
  downloadTriggered: boolean;
}

function isApiType(rt: string): boolean {
  return rt === "xhr" || rt === "fetch";
}

function isRelevantType(rt: string): boolean {
  return rt === "xhr" || rt === "fetch" || rt === "document";
}

export function inspectNetwork(window: PositiveSettleWindow, preOrigin: string | undefined): NetworkSnapshot {
  const { control, capture, stepNetMark, stepApiStart, stepDlStart } = window;
  const receipts = control.networkReceipts().filter((r) => r.startedAtMs >= stepNetMark.startedAtMs);
  const exchanges =
    typeof capture.getObservedExchangesSince === "function"
      ? capture.getObservedExchangesSince(stepNetMark.seq)
      : capture.getApiExchanges(stepApiStart);
  const outcomes: ObservedRequestOutcome[] =
    typeof capture.getRequestOutcomesSince === "function"
      ? capture.getRequestOutcomesSince(stepNetMark.seq)
      : [];
  const ignoredIds = new Set(
    outcomes.filter((o) => o.isStreaming || o.isSettleIgnored).map((o) => o.requestId),
  );
  const activeOutcomes = outcomes.filter((o) => !ignoredIds.has(o.requestId));

  const all = Expectations.collectObservedRequests(receipts, exchanges, outcomes);
  const activeAll = Expectations.collectObservedRequests(
    receipts.filter((r) => !ignoredIds.has(r.requestId)),
    exchanges.filter((e) => !ignoredIds.has(e.requestId)),
    activeOutcomes,
  );
  const filtered = activeAll.filter((r) => !Expectations.isTelemetryRequest(r, preOrigin));
  const relevant = filtered.filter((r) => isRelevantType(r.resourceType));
  const originLower = preOrigin?.toLowerCase();
  const sameOriginApi = filtered.filter(
    (r) => isApiType(r.resourceType) && Boolean(originLower && r.origin === originLower),
  );
  const inFlight = relevant.filter((r) => r.finished === false && !r.failed);
  const sameOriginInFlight = sameOriginApi.filter((r) => r.finished === false && !r.failed);
  const failed = relevant.filter((r) => r.failed === true && !r.canceled);
  const rejected = Expectations.findServerRejection(filtered, preOrigin);
  const okCandidate = sameOriginApi.find(
    (r) => r.finished === true && !r.failed && r.status !== undefined && r.status >= 200 && r.status < 300,
  );
  const okApi =
    okCandidate && okCandidate.status !== undefined
      ? { method: okCandidate.method, url: okCandidate.url, status: okCandidate.status }
      : undefined;
  return {
    all,
    filtered,
    inFlight,
    sameOriginInFlight,
    failed,
    rejected,
    okApi,
    downloadTriggered: capture.getDownloads().length > stepDlStart,
  };
}

/** Event-driven wait until the next network/nav update or `untilMs` (single exact timer, zero polling). */
export function waitForEventOrTime(
  capture: NetworkCapture,
  navTracker: Settle.CrossDocNavTracker | null,
  untilMs: number,
): Promise<void> {
  const waitMs = untilMs - Date.now();
  if (waitMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const wake = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      offNet();
      offNav?.();
      resolve();
    };
    const timer = setTimeout(wake, waitMs);
    const offNet = capture.onNetworkUpdate(wake);
    const offNav = navTracker?.onUpdate(wake);
  });
}

export function buildBaseEvidence(
  pre: PreActionState,
  post: Settle.PostActionReadback | null,
  opts: { domMutated?: boolean; urlChanged?: boolean } = {},
) {
  const urlChanged = opts.urlChanged ?? Boolean(post?.url && pre.url && post.url !== pre.url);
  const focusChanged = Boolean(post?.activeElementDesc && post.activeElementDesc !== pre.activeElementDesc);
  const checkedFlipped = Boolean(
    pre.targetIsCheckboxLike && post?.targetChecked !== undefined && post.targetChecked !== pre.targetChecked,
  );
  const rawAfterVal = post?.targetValue;
  const valueChanged = rawAfterVal !== undefined && rawAfterVal !== pre.targetValue;
  const safeValueReadback =
    rawAfterVal !== undefined ? (pre.targetIsPassword ? "[REDACTED]" : rawAfterVal) : undefined;
  const domMutated =
    opts.domMutated ?? Boolean(post?.persistentDomChanged || (!post?.observerPresent && urlChanged));
  return {
    evidence: {
      ...(safeValueReadback !== undefined ? { valueReadback: safeValueReadback } : {}),
      ...(pre.targetIsCheckboxLike ? { checkedFlipped } : {}),
      urlChanged,
      domMutated,
      focusChanged,
    } satisfies Contracts.ActionEvidence,
    urlChanged,
    checkedFlipped,
    valueChanged,
    focusChanged,
    rawAfterVal,
  };
}

export function uncertainOutcome(
  reason: "lost_reply" | "in_flight_timeout",
  detail: string,
  pre: PreActionState,
  post: Settle.PostActionReadback | null,
  result: InputResult,
  settleEnabled: boolean,
  t0: number,
): PositiveSettleOutcome {
  const { evidence } = buildBaseEvidence(pre, post, { domMutated: false });
  return {
    outcome: "action_unknown_after_dispatch",
    effect: "unverifiable",
    evidence: { ...evidence, reason },
    value: result.value,
    rerenderSurvived: result.rerenderSurvived,
    expectFailure: `${reason}: ${detail}`,
    ...(settleEnabled ? { settledMs: Math.round(performance.now() - t0) } : {}),
  };
}

export function finalizeResult(
  effect: Contracts.ActionEffect,
  evidence: Contracts.ActionEvidence,
  post: Settle.PostActionReadback | null,
  result: InputResult,
  fused: FusedSnapshotSlot | undefined,
  opts: { settleEnabled: boolean; expectationPresent: boolean; expectFailure?: string; t0: number },
): PositiveSettleOutcome {
  if (fused && post?.snapshot) fused.result = post.snapshot;
  const settledMeta =
    !opts.expectationPresent && post && post.title !== undefined
      ? { url: post.url, title: post.title }
      : undefined;
  return {
    effect,
    evidence,
    value: result.value,
    rerenderSurvived: result.rerenderSurvived,
    ...(settledMeta ? { settledMeta } : {}),
    ...(opts.expectFailure ? { expectFailure: opts.expectFailure } : {}),
    ...(opts.settleEnabled ? { settledMs: post?.settledMs ?? Math.round(performance.now() - opts.t0) } : {}),
  };
}

export function formatLostDetail(failed: readonly Expectations.ObservedRequest[]): string {
  const first = failed[0];
  return first
    ? `${first.method} ${first.url} failed (${first.errorText ?? "loading_failed"})`
    : "destination request failed";
}
