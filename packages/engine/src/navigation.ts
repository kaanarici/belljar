// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { formatEgressRefusedMessage } from "@belljar/contracts";
import type { ControlState, TabTicket } from "./control-state.ts";
import { parseTargetUrl, redactUrl, resolveAndValidateTarget } from "./egress.ts";

export type NavigationState = Pick<
  ControlState,
  | "cdp"
  | "closed"
  | "closing"
  | "ticket"
  | "deadlineMs"
  | "egressPolicy"
  | "broker"
  | "leaseId"
  | "generation"
  | "lastMainDocumentStatus"
  | "ensureOpen"
  | "assertMutationAllowed"
  | "beginNavigation"
  | "setMainFrame"
  | "blockedRedirectFor"
  | "isCurrent"
  | "evalInternalReadOnly"
  | "recordTerminalOutcome"
>;

interface NavigationAttempt {
  actionId: string;
  url: string;
  startedAtMs: number;
  startedPerf: number;
  tab?: TabTicket;
}

const aborted = () => Object.assign(new Error("navigation_aborted"), { code: "aborted" });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function navigate(
  ctx: NavigationState,
  url: string,
  options: Contracts.NavigateOptions = {},
): Promise<Contracts.NavigateResult> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("navigate");
  if (options.signal?.aborted) throw aborted();
  const attempt: NavigationAttempt = {
    actionId: randomUUID(),
    url,
    startedAtMs: Date.now(),
    startedPerf: performance.now(),
  };
  // The tab this navigation targets is fixed now, before validation yields to a concurrent switch or close.
  const startTab = ctx.ticket();
  const parsed = parseTargetUrl(url);
  if (!parsed) return recordNavFailure(ctx, attempt, "egress_refused", "invalid_url");
  const validation = await resolveAndValidateTarget(parsed, ctx.egressPolicy, parsed.protocol === "https:");
  if (options.signal?.aborted) throw aborted();
  if (!validation.allowed) return recordNavFailure(ctx, attempt, "egress_refused", validation.reason);
  if (ctx.closed || ctx.closing)
    return recordNavFailure(ctx, attempt, "action_failed", "control_closed_before_dispatch");
  if (!ctx.isCurrent(startTab))
    return recordNavFailure(ctx, attempt, "action_failed", "tab_switched_before_dispatch");

  const timeoutMs = Math.min(options.timeoutMs ?? 15_000, Math.max(1, ctx.deadlineMs - Date.now()));
  const waitUntil = options.waitUntil ?? "load";
  const eventName =
    waitUntil === "domcontentloaded"
      ? "Page.domContentEventFired"
      : waitUntil === "load"
        ? "Page.loadEventFired"
        : null;
  // Every command and event below stays on the tab this navigation started on, even if another tab activates.
  const tab = ctx.beginNavigation();
  attempt.tab = tab;
  const brokerReceiptOffset = ctx.broker.getReceipts().length;
  const eventAbort = new AbortController();
  const onExternalAbort = () => eventAbort.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) eventAbort.abort();
  const settle = () => {
    options.signal?.removeEventListener("abort", onExternalAbort);
    eventAbort.abort();
  };
  const eventPromise = eventName
    ? ctx.cdp.waitForEvent(eventName, (_params, sid) => sid === tab.sessionId, timeoutMs, eventAbort.signal)
    : null;
  eventPromise?.catch(() => debuglog("belljar")("navigation: Navigation event unavailable"));
  const stopLoading = async () => {
    if (ctx.cdp.isClosed || ctx.closed) return;
    await ctx.cdp
      .send("Page.stopLoading", undefined, tab.sessionId, { timeoutMs: 500 })
      .catch(() => debuglog("belljar")("navigation: Could not stop loading"));
  };

  let nav: { frameId: string; errorText?: string };
  try {
    nav = await ctx.cdp.send<{ frameId: string; errorText?: string }>(
      "Page.navigate",
      { url },
      tab.sessionId,
      { timeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
    );
  } catch (error) {
    settle();
    if (options.signal?.aborted) await stopLoading();
    const detail = options.signal?.aborted ? "navigation_aborted" : "control_broken_after_dispatch";
    return recordNavFailure(ctx, attempt, "action_unknown_after_dispatch", `${detail}: ${message(error)}`);
  }
  if (nav.frameId) ctx.setMainFrame(nav.frameId, tab);
  if (nav.errorText) {
    settle();
    return recordNavigationError(ctx, attempt, brokerReceiptOffset, nav.errorText);
  }
  try {
    await eventPromise;
  } catch (error) {
    if (options.signal?.aborted) {
      await stopLoading();
      return recordNavFailure(
        ctx,
        attempt,
        "action_unknown_after_dispatch",
        `navigation_aborted: ${message(error)}`,
      );
    }
    const blocked = ctx.blockedRedirectFor(tab);
    if (blocked) return recordNavFailure(ctx, attempt, "egress_refused", blocked);
    if (ctx.cdp.isClosed || ctx.closed) {
      const detail = `control_broken_after_dispatch: ${message(error)}`;
      return recordNavFailure(ctx, attempt, "action_unknown_after_dispatch", detail);
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
  return finishNavigation(ctx, attempt, tab, parsed.origin);
}

function recordNavigationError(
  ctx: NavigationState,
  attempt: NavigationAttempt,
  brokerReceiptOffset: number,
  errorText: string,
): Contracts.NavigateResult {
  const blockedReason = attempt.tab && ctx.blockedRedirectFor(attempt.tab);
  if (blockedReason) return recordNavFailure(ctx, attempt, "egress_refused", blockedReason);
  const recentBrokerFailures = ctx.broker
    .getReceipts()
    .slice(brokerReceiptOffset)
    .filter((r) => !r.allowed && r.blockedReason)
    .reverse();
  const upstreamProxyFailure = recentBrokerFailures.find((r) =>
    r.blockedReason?.startsWith("upstream_proxy_"),
  );
  const policyRefusal = recentBrokerFailures.find((r) => r.status === 403 || r.status === 413);
  if (upstreamProxyFailure?.blockedReason) {
    const detail = `upstream_proxy_failed: ${upstreamProxyFailure.blockedReason} (${errorText})`;
    return recordNavFailure(ctx, attempt, "action_failed", detail);
  }
  if (policyRefusal?.blockedReason) {
    return recordNavFailure(ctx, attempt, "egress_refused", policyRefusal.blockedReason);
  }
  if (
    ctx.broker.hasUpstreamProxy &&
    (errorText.includes("TUNNEL_CONNECTION_FAILED") || errorText.includes("ERR_PROXY_CONNECTION_FAILED"))
  ) {
    return recordNavFailure(ctx, attempt, "action_failed", `upstream_proxy_failed (${errorText})`);
  }
  const outcome = errorText.includes("ERR_BLOCKED_BY_CLIENT") ? "egress_refused" : "source_blocked";
  return recordNavFailure(ctx, attempt, outcome, errorText);
}

async function finishNavigation(
  ctx: NavigationState,
  attempt: NavigationAttempt,
  tab: TabTicket,
  requestedOrigin: string,
): Promise<Contracts.NavigateResult> {
  const blocked = ctx.blockedRedirectFor(tab);
  if (blocked) return recordNavFailure(ctx, attempt, "egress_refused", blocked);
  // The final URL and status are read from the active tab: another tab's must never stand in for this one's.
  const finalUrl = ctx.isCurrent(tab) ? await ctx.evalInternalReadOnly<string>("location.href") : undefined;
  if (finalUrl === undefined || !ctx.isCurrent(tab)) {
    return recordNavFailure(ctx, attempt, "action_unknown_after_dispatch", "tab_switched_during_navigation");
  }
  const finalParsed = parseTargetUrl(finalUrl);
  if (!ctx.egressPolicy.followOffsiteRedirects && finalParsed && finalParsed.origin !== requestedOrigin) {
    return recordNavFailure(ctx, attempt, "egress_refused", "offsite_redirect_blocked");
  }
  const navMs = Math.round(performance.now() - attempt.startedPerf);
  const status = ctx.lastMainDocumentStatus;
  const receipt: Contracts.ActionReceipt = {
    actionId: attempt.actionId,
    leaseId: ctx.leaseId,
    generation: ctx.generation,
    verb: "navigate",
    startedAtMs: attempt.startedAtMs,
    durationMs: navMs,
    outcome: status === 403 || status === 429 ? "source_blocked" : "ok",
    url: redactUrl(finalUrl),
    ...(status !== undefined ? { httpStatus: status } : {}),
  };
  ctx.recordTerminalOutcome(receipt);
  return { receipt, url: finalUrl, finalUrl, ...(status !== undefined ? { status } : {}), navMs };
}

function recordNavFailure(
  ctx: NavigationState,
  { actionId, url, startedAtMs, startedPerf }: NavigationAttempt,
  outcome: Contracts.TerminalOutcome,
  detail: string,
): Contracts.NavigateResult {
  const navMs = Math.round(performance.now() - startedPerf);
  const refused = outcome === "egress_refused";
  const receipt: Contracts.ActionReceipt = {
    actionId,
    leaseId: ctx.leaseId,
    generation: ctx.generation,
    verb: "navigate",
    startedAtMs,
    durationMs: navMs,
    outcome,
    url: redactUrl(url),
    detail: refused ? formatEgressRefusedMessage(redactUrl(url), detail) : detail,
    ...(refused ? { refusalReason: detail } : {}),
  };
  ctx.recordTerminalOutcome(receipt);
  return { receipt, url, finalUrl: url, navMs };
}
