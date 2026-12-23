// SPDX-License-Identifier: Apache-2.0
// Takes a tab somewhere, and says why if it did not get there. A navigation keeps to the tab it started on,
// whichever tab comes to the front meanwhile.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  defined,
  formatEgressRefusedMessage,
  ignored,
  isDnsFailure,
  messageOf,
  NAVIGATION_TIMEOUT_MS,
  noSiteAt,
  PageNotRespondingError,
} from "@belljar/contracts";
import { CdpTimeoutError, type QuietCdpClient, withPatience } from "./cdp.ts";
import { leavesSite, parseTargetUrl, redactUrl, resolveAndValidateTarget } from "./egress.ts";
import type { RequestLog } from "./request-log.ts";
import type { ControlOptions, Targets } from "./targets.ts";
import type { Worlds } from "./worlds.ts";

const STOP_TIMEOUT_MS = 500;
/** A page that is left has this long to show that no script holds it. */
const LEAVE_MS = 1_500;
/** More for the site than for the page, so that the proxy never answers before a late site does. */
const SITE_GRACE_MS = 5_000;
const DONE = { load: "Page.loadEventFired", domcontentloaded: "Page.domContentEventFired" } as const;

interface Browser {
  readonly options: ControlOptions;
  readonly cdp: QuietCdpClient;
  readonly targets: Targets;
  readonly worlds: Worlds;
  readonly log: RequestLog;
  readonly isClosed: boolean;
}

/** How it ended. For a refusal, `detail` is its reason. */
type Ending = Pick<Contracts.ActionReceipt, "outcome" | "detail" | "httpStatus"> & {
  finalUrl?: string;
  /** Of a page that was not refused and yet has one. */
  reason?: string;
  isLoading?: true;
};

const refused = (detail: string): Ending => ({ outcome: "egress_refused", detail });
/** Why the request for `url` did not leave. Says it of the redirect when that is not the address asked for. */
const unsent = (url: string, reason: string, asked = url): Ending => {
  if (isDnsFailure(reason)) return { outcome: "source_blocked", detail: noSiteAt(url, reason), reason };
  const isRedirect = url !== asked && /^(?:origin_not_allowed|ssrf_)/.test(reason);
  return refused(isRedirect ? `redirect_${reason}` : reason);
};
const failed = (detail: string): Ending => ({ outcome: "action_failed", detail });
/** It may have arrived anyway. */
const unknown = (detail: string): Ending => ({ outcome: "action_unknown_after_dispatch", detail });

export async function navigate(
  browser: Browser,
  url: string,
  options: Contracts.NavigateOptions = {},
  isReload = false,
): Promise<Contracts.NavigateResult> {
  const startedAtMs = Date.now();
  const start = performance.now();
  const ended = await go(browser, url, options, isReload);
  const { finalUrl = url, outcome, detail, httpStatus, reason, isLoading } = ended;
  const isRefused = outcome === "egress_refused" && detail !== undefined;
  const navMs = Math.round(performance.now() - start);
  const shown = redactUrl(finalUrl);
  const receipt: Contracts.ActionReceipt = defined({
    actionId: randomUUID(),
    leaseId: browser.options.leaseId,
    generation: browser.options.generation,
    verb: "navigate",
    startedAtMs,
    durationMs: navMs,
    outcome,
    url: shown,
    httpStatus,
    detail: isRefused ? formatEgressRefusedMessage(shown, detail) : detail,
    refusalReason: isRefused ? detail : reason,
  });
  return defined({ receipt, url: finalUrl, finalUrl, status: httpStatus, navMs, isLoading });
}

/** What was given is no address: often one without its `https://`. */
function notAnAddress(url: string): Ending {
  const guess = url.trim().replace(/^\/*/, "");
  const isLocal = /^(?:localhost|127\.0\.0\.1)(?:[:/]|$)/.test(guess);
  const full = `${isLocal ? "http" : "https"}://${guess}`;
  const isLikely = isLocal || /^[^\s/:]+\.[^\s/:]+(?:[:/]|$)/.test(guess);
  const help = isLikely && URL.canParse(full) ? `. Did you mean ${full}?` : ", such as https://example.org";
  return { ...failed(`${JSON.stringify(url)} is not a full address${help}`), reason: "invalid_url" };
}

/** Whether there is anything on a page that has not loaded yet. */
const HAS_CONTENT = `document.readyState !== "loading" || Boolean(document.title || document.body?.childNodes.length)`;

async function go(
  browser: Browser,
  url: string,
  { signal, timeoutMs, waitUntil = "load" }: Contracts.NavigateOptions,
  isReload: boolean,
): Promise<Ending> {
  const { cdp, targets, worlds, log } = browser;
  const { egressPolicy, broker, deadlineMs } = browser.options;
  const assertWanted = () => {
    if (signal?.aborted) throw Object.assign(new Error("navigation_aborted"), { code: "aborted" });
  };
  assertWanted();
  const tab = targets.active;
  const asked = parseTargetUrl(url);
  if (!asked) return notAnAddress(url);
  const [checked, isAnswering] = await Promise.all([
    resolveAndValidateTarget(asked, egressPolicy, asked.protocol === "https:"),
    cdp.isAnswering(tab.sessionId, LEAVE_MS),
  ]);
  assertWanted();
  if (!checked.allowed) return unsent(url, checked.reason);
  if (browser.isClosed) return failed("control_closed_before_dispatch");

  // The next page can live in the same process, and would never come while a script of this one runs.
  if (!isAnswering)
    await cdp
      .send("Runtime.terminateExecution", undefined, { sessionId: tab.sessionId, timeoutMs: STOP_TIMEOUT_MS })
      .catch(ignored("navigation: stuck page"));

  tab.status = tab.loadingFrom = tab.address = undefined;
  const cursor = log.receipts.total;
  const left = Math.min(timeoutMs ?? NAVIGATION_TIMEOUT_MS, Math.max(1, deadlineMs - Date.now()));
  if (timeoutMs !== undefined) broker.waitForSites(left + SITE_GRACE_MS);
  const over = new AbortController();
  const limits = { timeoutMs: left, signal: AbortSignal.any([over.signal, ...(signal ? [signal] : [])]) };
  const isDone =
    waitUntil === "commit" ? undefined : cdp.waitForEvent(DONE[waitUntil], tab.sessionId, limits);
  isDone?.catch(ignored("navigation: load"));
  // The next look at the page finds its world there already.
  const offArrival = cdp.on("Page.frameNavigated", ({ frame }, sessionId) => {
    if (sessionId === tab.sessionId && !(frame as { parentId?: string }).parentId) worlds.prepare(tab);
  });
  const stop = () =>
    cdp
      .send("Page.stopLoading", undefined, { sessionId: tab.sessionId, timeoutMs: STOP_TIMEOUT_MS })
      .catch(ignored("navigation: stop"));
  /** Nothing came. What was there before stays, and is not replaced later. */
  const unanswered = async (why: string) => {
    await stop();
    const seconds = Math.round(left / 100) / 10;
    return { ...failed(`navigation timed out after ${seconds} s: ${why}`), reason: "timed_out" };
  };
  let hasStarted = false;
  try {
    const address = { sessionId: tab.sessionId, timeoutMs: left, signal };
    type Reply = { frameId?: string; loaderId?: string; errorText?: string };
    const { frameId, loaderId, errorText } = await cdp.send<Reply>(
      isReload ? "Page.reload" : "Page.navigate",
      isReload ? undefined : { url },
      address,
    );
    hasStarted = true;
    if (frameId) tab.mainFrameId = frameId;
    if (errorText) {
      const { items } = log.receipts.since(cursor);
      const origins = { at: tab.loadingFrom ?? asked.origin, asked: asked.origin };
      return whyNot(errorText, origins, items, broker.hasUpstreamProxy);
    }
    // Without a loader it went to another place of the same page, and nothing loads.
    let isLoading: true | undefined;
    if (isReload || loaderId)
      await isDone?.catch((error) => {
        if (!(error instanceof CdpTimeoutError)) throw error;
        isLoading = true;
      });
    if (isLoading && !(await withPatience(LEAVE_MS, () => worlds.evaluate<boolean>(tab, HAS_CONTENT))))
      return await unanswered("the server sent no page");
    const finalUrl = tab.address ?? (await worlds.evaluate<string>(tab, "location.href"));
    const reached = parseTargetUrl(finalUrl) ?? asked;
    const { origin } = reached;
    if (egressPolicy.followOffsiteRedirects === false && leavesSite(asked, reached))
      return refused("offsite_redirect_blocked");
    if (finalUrl.startsWith("chrome-error:")) {
      const why = log.receipts.since(cursor).items.findLast(({ blockedReason }) => blockedReason);
      const detail = ["browser error page", why?.blockedReason].filter(Boolean).join(": ");
      return { finalUrl, outcome: "source_blocked", detail };
    }
    const httpStatus = tab.status;
    // The proxy writes the page itself when it did not let the request out, or found nobody there.
    const { blockedReason } =
      log.receipts
        .since(cursor)
        .items.findLast((one) => one.blockedReason && one.origin === origin && one.status === httpStatus) ??
      {};
    if (isDnsFailure(blockedReason)) return { ...unsent(finalUrl, `${blockedReason}`), finalUrl, httpStatus };
    if (blockedReason && httpStatus === 403) return unsent(origin, blockedReason, asked.origin);
    const isBlocked = blockedReason !== undefined || httpStatus === 403 || httpStatus === 429;
    const outcome = isBlocked ? "source_blocked" : "ok";
    return { finalUrl, httpStatus, outcome, detail: blockedReason, isLoading };
  } catch (error) {
    if (signal?.aborted) {
      await stop();
      return unknown(`navigation_aborted: ${messageOf(error)}`);
    }
    if (browser.isClosed) return unknown(`control_broken_after_dispatch: ${messageOf(error)}`);
    if (error instanceof CdpTimeoutError) return await unanswered("the server did not answer");
    if (error instanceof PageNotRespondingError) return { ...failed(error.detail), reason: error.reason };
    if (!hasStarted) return unknown(`control_broken_after_dispatch: ${messageOf(error)}`);
    throw error;
  } finally {
    offArrival();
    over.abort();
  }
}

/** What Chrome's error stands for. The proxy knows better than Chrome why a connection did not come about. */
function whyNot(
  errorText: string,
  { at: origin, asked }: { readonly at: string; readonly asked: string },
  receipts: readonly Contracts.NetworkReceipt[],
  hasUpstreamProxy: boolean,
): Ending {
  const isTunnel = /TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED/.test(errorText);
  // Chrome talks to servers of its own too, so only what concerned this page counts.
  const { blockedReason: reason, status = 0 } =
    receipts.findLast(
      ({ blockedReason, origin: from, status }) =>
        blockedReason && !blockedReason.startsWith("net::") && (from === origin || status === 413),
    ) ?? {};
  if (reason?.startsWith("upstream_proxy_")) return failed(`upstream_proxy_failed: ${reason} (${errorText})`);
  // A site that hung up or could not be reached was not refused by anybody.
  if (status >= 500) return { outcome: "source_blocked", detail: `${errorText}: ${reason}` };
  if (reason) return unsent(origin, reason, asked);
  if (hasUpstreamProxy && isTunnel) return failed(`upstream_proxy_failed (${errorText})`);
  if (errorText.includes("ERR_BLOCKED_BY_CLIENT")) return refused(errorText);
  return { outcome: "source_blocked", detail: errorText };
}
