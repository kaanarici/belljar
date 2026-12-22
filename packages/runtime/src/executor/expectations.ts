// SPDX-License-Identifier: Apache-2.0
// What a caller says an action has to bring about, held against the requests it caused.
import type { ActionExpectation, ActionRequestExpectation, ObservedActionRequest } from "@belljar/contracts";
import { expectationPathRegExp } from "@belljar/contracts";
import type { Call } from "../traffic.ts";

export const observed = ({ request, url }: Call): ObservedActionRequest => ({
  method: request.method,
  url,
  status: request.answer?.status ?? 0,
});

const pathOf = (url: string) => {
  const parsed = URL.parse(url);
  return parsed ? `${parsed.pathname}${parsed.search}` : url;
};
const originOf = (raw: string) => (URL.parse(raw)?.origin ?? raw).toLowerCase();

/** An invalid pattern matches nothing. */
function pathMatcher(wanted: ActionRequestExpectation): (path: string) => boolean {
  const { path, pathPattern } = wanted;
  if (typeof path === "string") return (seen) => seen.includes(path);
  if (path === undefined && pathPattern === undefined) return () => true;
  const pattern = expectationPathRegExp(wanted);
  return (seen) => pattern !== null && seen.search(pattern) !== -1;
}

function hasStatus(status: number, wanted: ActionRequestExpectation["status"]): boolean {
  if (wanted === undefined) return status < 400;
  return typeof wanted === "number" ? status === wanted : Math.floor(status / 100) === Number(wanted[0]);
}

/** What became of the request a caller expects. */
export interface Match {
  /** It got the answer it was to get. */
  answered?: Call;
  rejected?: Call;
  /** It failed, so nobody knows whether the server got it. */
  lost?: Call;
  open: Call[];
  /** The one most like it. */
  closest?: Call;
}

export function findExpected(wanted: ActionRequestExpectation, calls: readonly Call[]): Match {
  const isOnPath = pathMatcher(wanted);
  const match: Match = { open: [] };
  let best = 0;
  for (const call of calls) {
    const { request, isApi, origin, url } = call;
    const hits = [
      isOnPath(pathOf(url)),
      !wanted.method || wanted.method.toUpperCase() === request.method,
      !wanted.origin || originOf(wanted.origin) === origin,
    ];
    const score = Number(hits[0]) * 4 + Number(hits[1]) * 2 + Number(hits[2]) + Number(isApi);
    if (score >= best) {
      match.closest = call;
      best = score;
    }
    if (hits.includes(false)) continue;
    const { answer, end } = request;
    if (end?.error) {
      if (!end.isCanceled) match.lost ??= call;
    } else if (answer && !hasStatus(answer.status, wanted.status)) {
      if (answer.status >= 400) match.rejected ??= call;
    } else if (!end) match.open.push(call);
    else if (answer) match.answered ??= call;
  }
  return match;
}

export function describeExpectation({ request, urlContains, textContains }: ActionExpectation): string {
  const { method, origin = "", path, pathPattern, pathFlags = "", status = "<400" } = request ?? {};
  const pattern = pathPattern === undefined ? "*" : `/${pathPattern}/${pathFlags}`;
  return [
    request && `${method?.toUpperCase() ?? "*"} ${origin}${path ?? pattern} ${status}`,
    urlContains !== undefined && `url contains ${JSON.stringify(urlContains)}`,
    textContains !== undefined && `text contains ${JSON.stringify(textContains)}`,
  ]
    .filter(Boolean)
    .join(" & ");
}
