// SPDX-License-Identifier: Apache-2.0
// `browser_yield`: a person takes over on a page of their own, and only their press there gives control back.
import { debuglog } from "node:util";
import { ActionRefusalError, type HandoffReason } from "@belljar/contracts";
import type { BrowserSession, LiveViewEndpoint } from "@belljar/sdk";
import { type ToolArgs, type ToolResult, textResult } from "./mcp-tools.ts";

const log = (error: unknown) => debuglog("belljar")("mcp yield: %s", String(error));
export const HANDOFF_REASONS: readonly HandoffReason[] = [
  "manual",
  "auth_required",
  "interactive_challenge",
  "security_block",
];
const NOT_APPROVED =
  "The person has not returned control. Ask them to press Return control (or Resume) on the review page, or start another review. Only they can do this.";

interface Review {
  readonly view: LiveViewEndpoint;
  readonly reason: HandoffReason;
}
export interface YieldHost {
  readonly session: BrowserSession;
  /** The link a person was given. Starts at the same time share one. */
  review?: Promise<Review>;
}

/** Ends the link, also one that is still being opened. */
export async function closeReview(host: YieldHost): Promise<void> {
  const opening = host.review;
  host.review = undefined;
  await opening?.then(({ view }) => view.close()).catch(log);
}

async function openReview(session: BrowserSession, reason: HandoffReason, ttlMs?: number): Promise<Review> {
  const handoff = session.handoff();
  await handoff.pause(reason);
  let view: LiveViewEndpoint | undefined;
  try {
    view = await session.openLiveView({ mode: "interactive", ttlMs });
    await handoff.pause(reason, { review: true });
    return { view, reason };
  } catch (error) {
    await view?.close().catch(log);
    await handoff.cancel().catch(log);
    throw error;
  }
}

const isExpired = ({ view }: Review) => Date.now() >= view.expiresAtMs;
const about = (review: Review) => ({
  reason: review.reason,
  url: review.view.url,
  viewerUrl: review.view.url,
  expiresAtMs: review.view.expiresAtMs,
  endpointStatus: isExpired(review) ? "expired" : "paused",
});

/** False when only the person can end the pause. */
async function isAllowed(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof ActionRefusalError && error.reason === "controller_busy") return false;
    throw error;
  }
}

export async function runBrowserYield(
  host: YieldHost,
  args: ToolArgs,
  expiresInMs: () => number,
): Promise<ToolResult> {
  const { session } = host;
  const handoff = session.handoff();
  const sessionId = args.need("sessionId");
  const isPaused = () => handoff.state === "paused_for_human";
  const answer = (more: object) =>
    textResult({ sessionId, ...more, state: handoff.state, expiresInMs: expiresInMs() });
  const review = await host.review?.catch(() => undefined);
  switch (args.str("action") ?? "start") {
    case "status":
      return answer({ ...(review && about(review)), active: isPaused() && !!review && !isExpired(review) });
    case "resume":
      if (isPaused() && !(await isAllowed(handoff.resume())))
        return answer({ ...(review && about(review)), status: "waiting_for_person", hint: NOT_APPROVED });
      await closeReview(host);
      return answer({ status: "resumed" });
    case "cancel": {
      await closeReview(host);
      const isFree = !isPaused() || (await isAllowed(handoff.cancel()));
      return answer({ status: "cancelled", ...(isFree ? {} : { hint: NOT_APPROVED }) });
    }
    default: {
      if (review && (isExpired(review) || !isPaused())) await closeReview(host);
      const reason = HANDOFF_REASONS.find((known) => known === args.str("reason")) ?? "manual";
      host.review ??= openReview(session, reason, args.num("ttlMs"));
      const opening = host.review;
      try {
        const shown = about(await opening);
        return answer({ ...shown, status: "paused", handoffState: handoff.state });
      } catch (error) {
        if (host.review === opening) host.review = undefined;
        throw error;
      }
    }
  }
}
