// SPDX-License-Identifier: Apache-2.0
// A step that surely did not do what was asked throws, and says in TypeScript what to do next.
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  type AdviceWords,
  adviceFor,
  EgressRefusedError,
  hasFailed,
} from "@belljar/contracts";

const SAY: AdviceWords = {
  byName: (name) => `target: { name: ${JSON.stringify(name)} }`,
  look: "session.snapshot() shows what is on the page",
  allow: (origin) => `To allow it, open the session with allow: [${JSON.stringify(origin)}, ...]`,
  takeBack:
    "If this pause is yours, end it with session.handoff().resume(); if a person is reviewing the page, wait for them",
  review:
    "Look at it with session.snapshot(), then take control back with session.handoff().resume(undefined, { reviewed: true })",
  giveFile: "Give it one with session.uploadFile(path), and use the path that returns",
};

/** The same error, and what to do about it. */
export function advised(error: unknown): unknown {
  if (!(error instanceof ActionRefusalError) || error instanceof EgressRefusedError) return error;
  const { reason, detail, receipt } = error;
  const advice = adviceFor({ reason, detail }, SAY);
  return advice && error.message === detail
    ? new ActionRefusalError(reason, detail, { receipt, advice })
    : error;
}

type Options = { readonly throwOnRefusal?: boolean };

/** The receipt, unless what it is about has failed. */
export function assertDone<R extends Contracts.ActReceipt | Contracts.BatchActionReceipt>(
  receipt: R,
  steps: readonly Contracts.ActionStep[],
  { throwOnRefusal = true }: Options = {},
): R {
  if (!throwOnRefusal || !hasFailed(receipt)) return receipt;
  const failed = "steps" in receipt ? receipt.steps.find((step) => hasFailed(step)) : undefined;
  const { outcome, evidence = {}, error } = failed ?? { error: undefined, ...receipt };
  const step = steps[failed?.index ?? 0];
  const { target, url } = Object(step) as { target?: unknown; url?: string };
  const why = error ?? ("detail" in receipt ? receipt.detail : undefined) ?? `The step failed (${outcome})`;
  const detail = failed && steps.length > 1 ? `steps[${failed.index}] (${failed.op}): ${why}` : why;
  const { reason = outcome ?? "action_failed" } = evidence;
  // A click goes to an address that only the page knows, and the receipt.
  const blocked = url ?? failed?.url ?? receipt.url;
  const more = { receipt, advice: adviceFor({ reason, detail: why, target, url: blocked }, SAY) };
  if (outcome === "egress_refused") throw new EgressRefusedError(blocked, reason, detail, more);
  throw new ActionRefusalError(reason, detail, more);
}

/** The same for `goto`. A page that says 404 or 403 is a page. */
export function assertArrived(
  url: string,
  result: Contracts.NavigateResult,
  { throwOnRefusal = true }: Options = {},
): Contracts.NavigateResult {
  const { outcome, refusalReason: reason = "origin_not_allowed", detail } = result.receipt;
  if (!throwOnRefusal) return result;
  if (outcome === "egress_refused") {
    const more = { receipt: result.receipt, advice: adviceFor({ reason, url }, SAY) };
    throw new EgressRefusedError(url, reason, detail, more);
  }
  // The proxy writes a page of its own when it finds no server, and says why. When the answer is a file to download,
  // Chrome gives up on the page.
  const isPage = result.status !== undefined && !detail;
  const isThere = outcome === "ok" || isPage || detail?.includes("ERR_ABORTED");
  if (isThere || outcome === "action_unknown_after_dispatch") return result;
  const { receipt } = result;
  throw new ActionRefusalError("navigation_failed", `${url} did not load: ${detail ?? outcome}`, { receipt });
}
