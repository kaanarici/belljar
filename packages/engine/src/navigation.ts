// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { DEFAULT_NAVIGATION_TIMEOUT_MS, formatEgressRefusedMessage } from "@belljar/contracts";
import type { ControlState, TabTicket } from "./control-state.ts";
import {
  leavesSite,
  type ParsedTarget,
  parseTargetUrl,
  redactUrl,
  resolveAndValidateTarget,
} from "./egress.ts";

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
  | "lastMainDocumentHeaders"
  | "ensureOpen"
  | "assertMutationAllowed"
  | "beginNavigation"
  | "setMainFrame"
  | "blockedRedirectFor"
  | "redirectedTo"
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
const isTimeout = (error: unknown) => /timed out/i.test(message(error));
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

  const timeoutMs = Math.min(
    options.timeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    Math.max(1, ctx.deadlineMs - Date.now()),
  );
  // The site gets as long as the navigation does, so a late answer is never replaced by a gateway error.
  if (options.timeoutMs !== undefined) ctx.broker.waitForSite(timeoutMs + 5_000);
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

  const timedOut = (note = "") =>
    recordNavFailure(
      ctx,
      attempt,
      "action_unknown_after_dispatch",
      `navigation timed out after ${Math.round(timeoutMs / 100) / 10} s${note}`,
    );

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
    else if (!ctx.cdp.isClosed && isTimeout(error)) return timedOut();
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
    if (isTimeout(error)) return timedOut(" (the page opened but did not finish loading)");
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
  return finishNavigation(ctx, attempt, tab, parsed);
}

function receiptOrigin(receipt: Contracts.NetworkReceipt): string | undefined {
  return receipt.origin || parseTargetUrl(receipt.url)?.origin;
}

function redirectLocationOrigin(receipt: Contracts.NetworkReceipt): string | undefined {
  for (const [key, value] of Object.entries(receipt.responseHeaders)) {
    if (key.toLowerCase() !== "location") continue;
    try {
      return new URL(value, receipt.url).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function navigationOrigins(
  recentReceipts: readonly Contracts.NetworkReceipt[],
  attemptOrigin: string | undefined,
  redirectedTo: ReadonlySet<string>,
): Set<string> | null {
  if (!attemptOrigin) return null;
  const origins = new Set<string>([attemptOrigin, ...redirectedTo]);
  for (const r of recentReceipts) {
    if (!r.allowed || r.status === undefined || r.status < 300 || r.status >= 400) continue;
    const from = receiptOrigin(r);
    if (!from || !origins.has(from)) continue;
    const next = redirectLocationOrigin(r);
    if (next) origins.add(next);
  }
  return origins;
}

function matchesNavigationOrigins(receipt: Contracts.NetworkReceipt, origins: Set<string> | null): boolean {
  if (!origins) return true;
  const candidate = receiptOrigin(receipt);
  return candidate !== undefined && origins.has(candidate);
}

/** Why an address was refused, said of the redirect when it is not the address that was asked for. */
function refusalOf(reason: string, at: string | undefined, asked: string | undefined): string {
  return at !== asked && /^(?:origin_not_allowed|ssrf_|dns_resolution_)/.test(reason)
    ? `redirect_${reason}`
    : reason;
}

function recordNavigationError(
  ctx: NavigationState,
  attempt: NavigationAttempt,
  brokerReceiptOffset: number,
  errorText: string,
): Contracts.NavigateResult {
  const blockedReason = attempt.tab && ctx.blockedRedirectFor(attempt.tab);
  if (blockedReason) return recordNavFailure(ctx, attempt, "egress_refused", blockedReason);
  const attemptOrigin = parseTargetUrl(attempt.url)?.origin;
  const recentReceipts = ctx.broker.getReceipts().slice(brokerReceiptOffset);
  const allowedOrigins = navigationOrigins(
    recentReceipts,
    attemptOrigin,
    attempt.tab ? ctx.redirectedTo(attempt.tab) : new Set(),
  );
  const isTunnelError =
    errorText.includes("TUNNEL_CONNECTION_FAILED") || errorText.includes("ERR_PROXY_CONNECTION_FAILED");
  const recentBrokerFailures = recentReceipts.filter((r) => !r.allowed && r.blockedReason).reverse();
  const upstreamProxyFailure =
    recentBrokerFailures.find(
      (r) => r.blockedReason?.startsWith("upstream_proxy_") && matchesNavigationOrigins(r, allowedOrigins),
    ) ??
    (isTunnelError
      ? recentBrokerFailures.find((r) => r.blockedReason?.startsWith("upstream_proxy_"))
      : undefined);
  // Ignore unrelated 403s from Chrome's own background pings (e.g. accounts.google.com) when an allowed
  // document navigation aborts (such as a PDF download with enablePdfViewer: false).
  const policyRefusal = recentBrokerFailures.find((r) => {
    if (r.status !== 403 && r.status !== 413) return false;
    if (r.status === 413) return true;
    if (r.blockedReason === "offsite_redirect_blocked" || r.blockedReason === "offsite_redirect_invalid")
      return true;
    return matchesNavigationOrigins(r, allowedOrigins);
  });
  if (upstreamProxyFailure?.blockedReason) {
    const detail = `upstream_proxy_failed: ${upstreamProxyFailure.blockedReason} (${errorText})`;
    return recordNavFailure(ctx, attempt, "action_failed", detail);
  }
  if (policyRefusal?.blockedReason) {
    const reason = refusalOf(policyRefusal.blockedReason, receiptOrigin(policyRefusal), attemptOrigin);
    return recordNavFailure(ctx, attempt, "egress_refused", reason);
  }
  // Chrome goes straight to https for the sites on its https-only list, with no redirect to see.
  const target = parseTargetUrl(attempt.url);
  const ownHttps =
    target?.protocol === "http:" && target.port === 80 ? `https://${target.hostname}` : undefined;
  if (recentBrokerFailures.some((r) => r.origin === ownHttps && r.blockedReason === "origin_not_allowed"))
    return recordNavFailure(ctx, attempt, "egress_refused", "redirect_origin_not_allowed");
  if (ctx.broker.hasUpstreamProxy && isTunnelError) {
    return recordNavFailure(ctx, attempt, "action_failed", `upstream_proxy_failed (${errorText})`);
  }
  const outcome = errorText.includes("ERR_BLOCKED_BY_CLIENT") ? "egress_refused" : "source_blocked";
  return recordNavFailure(ctx, attempt, outcome, errorText);
}

async function finishNavigation(
  ctx: NavigationState,
  attempt: NavigationAttempt,
  tab: TabTicket,
  requested: ParsedTarget,
): Promise<Contracts.NavigateResult> {
  const blocked = ctx.blockedRedirectFor(tab);
  if (blocked) return recordNavFailure(ctx, attempt, "egress_refused", blocked);
  // The final URL and status are read from the active tab: another tab's must never stand in for this one's.
  const finalUrl = ctx.isCurrent(tab) ? await ctx.evalInternalReadOnly<string>("location.href") : undefined;
  if (finalUrl === undefined || !ctx.isCurrent(tab)) {
    return recordNavFailure(ctx, attempt, "action_unknown_after_dispatch", "tab_switched_during_navigation");
  }
  const finalParsed = parseTargetUrl(finalUrl);
  if (
    ctx.egressPolicy.followOffsiteRedirects === false &&
    finalParsed &&
    leavesSite(requested, finalParsed)
  ) {
    return recordNavFailure(ctx, attempt, "egress_refused", "offsite_redirect_blocked");
  }
  // Over http the page may be Belljar's own refusal. The proxy strips this header from what sites send; https
  // answers don't pass through it, so there the header proves nothing.
  const refusal = finalParsed?.protocol === "http:" && ctx.lastMainDocumentHeaders?.["x-belljar-egress"];
  if (refusal) {
    const reason = refusalOf(refusal, finalParsed?.origin, requested.origin);
    return recordNavFailure(ctx, attempt, "egress_refused", reason);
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
