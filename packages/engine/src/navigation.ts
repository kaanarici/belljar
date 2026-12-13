// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { formatEgressRefusedMessage } from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";
import { parseTargetUrl, redactUrl, resolveAndValidateTarget } from "./egress.ts";

interface NavigationAttempt {
  actionId: string;
  url: string;
  startedAtMs: number;
  startedPerf: number;
}

function navigationEvent(options: Contracts.NavigateOptions) {
  const waitUntil = options.waitUntil ?? "load";
  const eventName =
    waitUntil === "domcontentloaded"
      ? "Page.domContentEventFired"
      : waitUntil === "load"
        ? "Page.loadEventFired"
        : null;
  return eventName;
}

export async function navigate(
  ctx: ControlState,
  url: string,
  options: Contracts.NavigateOptions = {},
): Promise<Contracts.NavigateResult> {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("navigate");
  if (options.signal?.aborted) {
    throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
  }
  const attempt = { actionId: randomUUID(), url, startedAtMs: Date.now(), startedPerf: performance.now() };

  const parsed = parseTargetUrl(url);
  if (!parsed) {
    return recordNavFailure(ctx, attempt, "egress_refused", "invalid_url");
  }

  const validation = await resolveAndValidateTarget(parsed, ctx.egressPolicy, parsed.protocol === "https:");
  if (options.signal?.aborted) {
    throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
  }
  if (!validation.allowed) {
    return recordNavFailure(ctx, attempt, "egress_refused", validation.reason);
  }

  const remainingMs = Math.max(1, ctx.deadlineMs - Date.now());
  const timeoutMs = Math.min(options.timeoutMs ?? 15_000, remainingMs);
  const eventName = navigationEvent(options);

  ctx.lastMainDocumentStatus = undefined;
  ctx.blockedNavRedirectReason = undefined;
  const brokerReceiptOffset = ctx.broker.getReceipts().length;
  const eventAbort = new AbortController();
  const onExternalAbort = () => {
    eventAbort.abort();
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) {
    eventAbort.abort();
  }
  const eventPromise = eventName
    ? ctx.cdp.waitForEvent(eventName, (_params, sid) => sid === ctx.sessionId, timeoutMs, eventAbort.signal)
    : null;
  eventPromise?.catch(() => debuglog("belljar")("navigation: Navigation event unavailable"));

  let nav: { frameId: string; errorText?: string };
  try {
    nav = await ctx.cdp.send<{ frameId: string; errorText?: string }>(
      "Page.navigate",
      { url },
      ctx.sessionId,
      { timeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
    );
  } catch (error) {
    options.signal?.removeEventListener("abort", onExternalAbort);
    eventAbort.abort();
    if (options.signal?.aborted && !ctx.cdp.isClosed && !ctx.closed) {
      await ctx.cdp
        .send("Page.stopLoading", undefined, ctx.sessionId, { timeoutMs: 500 })
        .catch(() => debuglog("belljar")("navigation: Could not stop loading"));
    }
    const msg = error instanceof Error ? error.message : String(error);
    return recordNavFailure(
      ctx,
      attempt,
      "action_unknown_after_dispatch",
      options.signal?.aborted ? `navigation_aborted: ${msg}` : `control_broken_after_dispatch: ${msg}`,
    );
  }

  if (nav.frameId) {
    ctx.mainFrameId = nav.frameId;
  }

  if (nav.errorText) {
    options.signal?.removeEventListener("abort", onExternalAbort);
    eventAbort.abort();
    return recordNavigationError(ctx, attempt, brokerReceiptOffset, nav.errorText);
  }

  if (eventPromise) {
    try {
      await eventPromise;
    } catch (error) {
      if (options.signal?.aborted) {
        if (!ctx.cdp.isClosed && !ctx.closed) {
          await ctx.cdp
            .send("Page.stopLoading", undefined, ctx.sessionId, { timeoutMs: 500 })
            .catch(() => debuglog("belljar")("navigation: Navigation cleanup failed"));
        }
        const msg = error instanceof Error ? error.message : String(error);
        return recordNavFailure(ctx, attempt, "action_unknown_after_dispatch", `navigation_aborted: ${msg}`);
      }
      if (ctx.blockedNavRedirectReason) {
        return recordNavFailure(ctx, attempt, "egress_refused", ctx.blockedNavRedirectReason);
      }
      if (ctx.cdp.isClosed || ctx.closed) {
        const msg = error instanceof Error ? error.message : String(error);
        return recordNavFailure(
          ctx,
          attempt,
          "action_unknown_after_dispatch",
          `control_broken_after_dispatch: ${msg}`,
        );
      }
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  } else {
    options.signal?.removeEventListener("abort", onExternalAbort);
  }

  return finishNavigation(ctx, attempt, parsed.origin);
}

function recordNavigationError(
  ctx: ControlState,
  attempt: NavigationAttempt,
  brokerReceiptOffset: number,
  errorText: string,
): Contracts.NavigateResult {
  const blockedReason = ctx.blockedNavRedirectReason;
  if (blockedReason) {
    return recordNavFailure(ctx, attempt, "egress_refused", blockedReason);
  }

  const recentBrokerFailures = ctx.broker
    .getReceipts()
    .slice(brokerReceiptOffset)
    .filter((r) => !r.allowed && r.blockedReason);
  const upstreamProxyFailure = [...recentBrokerFailures]
    .reverse()
    .find((r) => r.blockedReason?.startsWith("upstream_proxy_"));
  const policyRefusal = [...recentBrokerFailures].reverse().find((r) => r.status === 403 || r.status === 413);

  if (upstreamProxyFailure?.blockedReason) {
    return recordNavFailure(
      ctx,
      attempt,
      "action_failed",
      `upstream_proxy_failed: ${upstreamProxyFailure.blockedReason} (${errorText})`,
    );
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
  const outcome: Contracts.TerminalOutcome = errorText.includes("ERR_BLOCKED_BY_CLIENT")
    ? "egress_refused"
    : "source_blocked";
  return recordNavFailure(ctx, attempt, outcome, errorText);
}
async function finishNavigation(
  ctx: ControlState,
  attempt: NavigationAttempt,
  requestedOrigin: string,
): Promise<Contracts.NavigateResult> {
  const { actionId, startedAtMs, startedPerf } = attempt;
  if (ctx.blockedNavRedirectReason) {
    return recordNavFailure(ctx, attempt, "egress_refused", ctx.blockedNavRedirectReason);
  }

  const finalUrl = await ctx.evalInternalReadOnly<string>("location.href");
  const finalParsed = parseTargetUrl(finalUrl);
  if (!ctx.egressPolicy.followOffsiteRedirects && finalParsed && finalParsed.origin !== requestedOrigin) {
    return recordNavFailure(ctx, attempt, "egress_refused", "offsite_redirect_blocked");
  }
  const navMs = Math.round(performance.now() - startedPerf);
  const status = ctx.lastMainDocumentStatus;
  let outcome: Contracts.TerminalOutcome = "ok";
  if (status === 403 || status === 429) {
    outcome = "source_blocked";
  }
  ctx.lastTerminalOutcome = outcome;

  const receipt: Contracts.ActionReceipt = {
    actionId,
    leaseId: ctx.leaseId,
    generation: ctx.generation,
    verb: "navigate",
    startedAtMs,
    durationMs: navMs,
    outcome,
    url: redactUrl(finalUrl),
    ...(status !== undefined ? { httpStatus: status } : {}),
  };
  ctx.actions.push(receipt);

  return {
    receipt,
    url: finalUrl,
    finalUrl,
    ...(status !== undefined ? { status } : {}),
    navMs,
  };
}
function recordNavFailure(
  ctx: ControlState,
  { actionId, url, startedAtMs, startedPerf }: NavigationAttempt,
  outcome: Contracts.TerminalOutcome,
  detail: string,
): Contracts.NavigateResult {
  const navMs = Math.round(performance.now() - startedPerf);
  ctx.lastTerminalOutcome = outcome;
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
  ctx.actions.push(receipt);
  return { receipt, url, finalUrl: url, navMs };
}
