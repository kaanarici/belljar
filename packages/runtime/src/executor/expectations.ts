// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { expectationPathRegExp } from "@belljar/contracts";
import type { ObservedRequestOutcome } from "../network-capture.ts";

type Expectation = NonNullable<Contracts.ActOptions["expect"]>;
type RequestExpectation = NonNullable<Expectation["request"]>;
type ObservedStatus = NonNullable<Contracts.ActionEvidence["requestMatched"]>;

export interface ObservedRequest {
  method: string;
  url: string;
  origin: string;
  pathname?: string;
  resourceType: string;
  frameId?: string;
  startedAtMs?: number;
  isAmbient?: boolean;
  status?: number;
  finished?: boolean;
  failed?: boolean;
  canceled?: boolean;
  errorText?: string;
}

/** A captured exchange, optionally tagged with the real resource type of its request. */
export type ObservedExchange = Contracts.CapturedApiExchange & { resourceType?: string };

export type ExpectationVerdict =
  | { kind: "matched"; requestMatched?: ObservedStatus }
  | { kind: "server_rejected"; serverRejected: ObservedStatus }
  | { kind: "unmet"; closest?: ObservedRequest };

const THIRD_PARTY_TELEMETRY_PATH_RE =
  /(?:^|[/._-])(?:analytics|telemetry|beacon|collect|pixel|track(?:ing)?|metrics|log|events?|gtag)(?:[/._?-]|$)/i;

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function isApiRequest(r: ObservedRequest): boolean {
  return r.resourceType === "xhr" || r.resourceType === "fetch";
}

function toObservedStatus(r: ObservedRequest & { status: number }): ObservedStatus {
  return { method: r.method, url: r.url, status: r.status };
}

/**
 * Merge CDP/broker receipts with captured API exchanges started after the action mark. An exchange's
 * own `resourceType` wins over the legacy `"fetch"` default when no receipt covers it.
 */
export function collectObservedRequests(
  receipts: readonly Contracts.NetworkReceipt[],
  exchanges: readonly ObservedExchange[],
  outcomes: readonly ObservedRequestOutcome[] = [],
): ObservedRequest[] {
  const byId = new Map<string, ObservedRequest>();
  for (const r of receipts) {
    const failed = !r.allowed && Boolean(r.blockedReason);
    byId.set(r.requestId, {
      method: r.method.toUpperCase(),
      url: r.url,
      origin: r.origin.toLowerCase(),
      resourceType: r.resourceType,
      startedAtMs: r.startedAtMs,
      ...(r.status !== undefined ? { status: r.status } : {}),
      finished: !failed,
      failed,
      ...(failed && r.blockedReason ? { errorText: r.blockedReason } : {}),
    });
  }
  for (const o of outcomes) {
    const known = byId.get(o.requestId);
    const status = o.status ?? known?.status;
    byId.set(o.requestId, {
      method: o.method.toUpperCase(),
      url: o.url,
      origin: o.origin.toLowerCase(),
      pathname: o.pathname,
      resourceType: o.resourceType || known?.resourceType || "fetch",
      ...(o.frameId ? { frameId: o.frameId } : {}),
      startedAtMs: o.startedAtMs,
      isAmbient: o.isAmbient,
      ...(status !== undefined ? { status } : {}),
      finished: o.finished,
      failed: o.failed,
      canceled: o.canceled,
      ...(o.errorText ? { errorText: o.errorText } : {}),
    });
  }
  for (const ex of exchanges) {
    const known = byId.get(ex.requestId);
    const status = ex.status > 0 ? ex.status : known?.status;
    byId.set(ex.requestId, {
      method: ex.method.toUpperCase(),
      url: ex.url,
      origin: ex.origin.toLowerCase(),
      ...(known?.pathname !== undefined ? { pathname: known.pathname } : { pathname: ex.pathname }),
      resourceType: known?.resourceType ?? ex.resourceType ?? "fetch",
      ...(known?.frameId ? { frameId: known.frameId } : {}),
      ...(known?.startedAtMs !== undefined ? { startedAtMs: known.startedAtMs } : {}),
      ...(known?.isAmbient !== undefined ? { isAmbient: known.isAmbient } : {}),
      ...(status !== undefined ? { status } : {}),
      finished: !known?.failed,
      failed: known?.failed ?? false,
      ...(known?.canceled !== undefined ? { canceled: known.canceled } : {}),
      ...(known?.errorText ? { errorText: known.errorText } : {}),
    });
  }
  return [...byId.values()];
}

/** Pings, beacons, and third-party pixels/analytics never prove that an action took effect. */
export function isTelemetryRequest(r: ObservedRequest, pageOrigin: string | undefined): boolean {
  if (r.resourceType === "ping" || r.resourceType === "beacon") return true;
  if (!pageOrigin || !r.origin || r.origin === pageOrigin.toLowerCase()) return false;
  return (
    r.resourceType === "image" ||
    r.resourceType === "other" ||
    THIRD_PARTY_TELEMETRY_PATH_RE.test(pathOf(r.url))
  );
}

/** First same-origin backing API call in the action window that the server rejected. */
export function findServerRejection(
  observed: readonly ObservedRequest[],
  pageOrigin: string | undefined,
): ObservedStatus | undefined {
  if (!pageOrigin) return undefined;
  const origin = pageOrigin.toLowerCase();
  for (const r of observed) {
    if (isApiRequest(r) && r.origin === origin && r.status !== undefined && r.status >= 400) {
      return toObservedStatus({ ...r, status: r.status });
    }
  }
  return undefined;
}

function statusMatches(expected: RequestExpectation["status"], status: number): boolean {
  if (expected === undefined) return status < 400;
  if (typeof expected === "number") return status === expected;
  return Math.floor(status / 100) === Number(expected[0]);
}

function originOf(raw: string): string {
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** Matcher for `path` (substring) or a `RegExp` / wire `pathPattern`; an invalid pattern never matches. */
function pathMatcher(req: RequestExpectation): (path: string) => boolean {
  if (typeof req.path === "string") {
    const needle = req.path;
    return (path) => path.includes(needle);
  }
  if (req.path === undefined && req.pathPattern === undefined) return () => true;
  const re = expectationPathRegExp(req);
  return (path) => re !== null && path.search(re) !== -1;
}

function shapeScore(
  req: RequestExpectation,
  pathOk: (path: string) => boolean,
  r: ObservedRequest,
): { score: number; full: boolean } {
  const methodOk = req.method === undefined || req.method.toUpperCase() === r.method;
  const originOk = req.origin === undefined || originOf(req.origin) === r.origin;
  const pathMatched = pathOk(pathOf(r.url));
  return {
    score: (pathMatched ? 4 : 0) + (methodOk ? 2 : 0) + (originOk ? 1 : 0) + (isApiRequest(r) ? 1 : 0),
    full: methodOk && originOk && pathMatched,
  };
}

export function describeExpectation(expect: Expectation): string {
  const parts: string[] = [];
  if (expect.request) {
    const { method, origin, path, pathPattern, pathFlags, status } = expect.request;
    const shownPath =
      path?.toString() ?? (pathPattern !== undefined ? `/${pathPattern}/${pathFlags ?? ""}` : "*");
    parts.push(`${method?.toUpperCase() ?? "*"} ${origin ?? ""}${shownPath} ${status ?? "<400"}`);
  }
  if (expect.urlContains !== undefined) parts.push(`url contains ${JSON.stringify(expect.urlContains)}`);
  if (expect.textContains !== undefined) parts.push(`text contains ${JSON.stringify(expect.textContains)}`);
  return parts.join(" & ");
}

export function requestShapeMatches(req: RequestExpectation, r: ObservedRequest): boolean {
  return shapeScore(req, pathMatcher(req), r).full;
}

export function evaluateExpectation(
  expect: Expectation,
  observed: readonly ObservedRequest[],
  page: { url: string; hasText: boolean },
): ExpectationVerdict {
  let requestMatched: ObservedStatus | undefined;
  if (expect.request) {
    const req = expect.request;
    const pathOk = pathMatcher(req);
    let closest: ObservedRequest | undefined;
    let closestScore = -1;
    let rejected: ObservedStatus | undefined;
    for (const r of observed) {
      const { score, full } = shapeScore(req, pathOk, r);
      if (score >= closestScore) {
        closest = r;
        closestScore = score;
      }
      if (!full || r.status === undefined || r.failed) continue;
      if (statusMatches(req.status, r.status)) {
        if (r.finished === false) continue;
        requestMatched = toObservedStatus({ ...r, status: r.status });
        break;
      }
      if (r.status >= 400) rejected ??= toObservedStatus({ ...r, status: r.status });
    }
    if (!requestMatched) {
      if (rejected) return { kind: "server_rejected", serverRejected: rejected };
      return { kind: "unmet", ...(closest ? { closest } : {}) };
    }
  }
  if (expect.urlContains !== undefined && !page.url.includes(expect.urlContains)) return { kind: "unmet" };
  if (expect.textContains !== undefined && !page.hasText) return { kind: "unmet" };
  return { kind: "matched", ...(requestMatched ? { requestMatched } : {}) };
}

async function readExpectationPage(
  control: Contracts.BrowserControl,
  textContains: string | undefined,
): Promise<{ url: string; hasText: boolean }> {
  const needle = textContains === undefined ? "null" : JSON.stringify(textContains);
  return control
    .evaluateIsolated<{ url: string; hasText: boolean }>(`(() => {
      const needle = ${needle};
      const has = (win) => {
        try {
          const doc = win.document;
          if (doc?.body && (doc.body.innerText || "").includes(needle)) return true;
          for (let i = 0; i < win.frames.length; i++) {
            if (has(win.frames[i])) return true;
          }
        } catch {}
        return false;
      };
      return { url: location.href, hasText: needle === null || has(window) };
    })()`)
    .catch(() => ({ url: "", hasText: false }));
}

/**
 * True when a page-only expectation (URL or text, no request matcher) already holds before the action,
 * so seeing it afterwards is no evidence that the action did anything.
 */
export async function pageExpectationHolds(
  control: Contracts.BrowserControl,
  expect: Expectation,
): Promise<boolean> {
  if (expect.request || (expect.urlContains === undefined && expect.textContains === undefined)) return false;
  const page = await readExpectationPage(control, expect.textContains);
  return page.url !== "" && evaluateExpectation(expect, [], page).kind === "matched";
}

/** Sleep up to `maxMs`, waking early on the first `onUpdate` notification. */
function nextWake(maxMs: number, onUpdate?: (listener: () => void) => () => void): Promise<void> {
  return new Promise<void>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      off?.();
      resolve();
    };
    const timer = setTimeout(wake, maxMs);
    const off = onUpdate?.(wake);
  });
}

/**
 * Re-check until the expectation is matched or rejected, or `deadlineMs` passes. A network-only
 * expectation wakes on each `onUpdate` event; the 25 ms timer stays as the page-read cadence and as
 * a fallback for broker receipts that arrive without a capture event.
 */
export async function awaitExpectation(
  control: Contracts.BrowserControl,
  expect: Expectation,
  observe: () => ObservedRequest[],
  deadlineMs: number,
  onUpdate?: (listener: () => void) => () => void,
): Promise<ExpectationVerdict> {
  const needsPage = expect.urlContains !== undefined || expect.textContains !== undefined;
  for (;;) {
    const page = needsPage
      ? await readExpectationPage(control, expect.textContains)
      : { url: "", hasText: true };
    const verdict = evaluateExpectation(expect, observe(), page);
    if (verdict.kind !== "unmet" || Date.now() >= deadlineMs) return verdict;
    await nextWake(Math.max(0, Math.min(25, deadlineMs - Date.now())), needsPage ? undefined : onUpdate);
  }
}
