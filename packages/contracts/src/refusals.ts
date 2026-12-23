// SPDX-License-Identifier: Apache-2.0
// Why something was not done, or why nobody can say whether it was.

import { formatEgressRefusedMessage } from "./egress-policy.ts";
import { BelljarError } from "./errors.ts";
import { WIRE_LIMITS } from "./http-types.ts";
import { isLoopbackHost } from "./ip.ts";
import { messageOf } from "./process.ts";
import type { ActionRefusalReason, ActReceipt, BatchActionReceipt, StepReceipt } from "./runtime.ts";
import type { ActionReceipt } from "./types.ts";

/** The session may only read, or not do this much. */
export class ControlAuthError extends BelljarError {
  readonly code = "CONTROL_AUTH_FAILED";
  constructor(
    readonly reason: "capability_exceeded",
    readonly leaseId: string,
    detail: string,
  ) {
    super(`Control auth failed (${reason}) for lease ${leaseId}: ${detail}`);
    this.name = "ControlAuthError";
  }
}

interface RefusalMore {
  readonly receipt?: ActReceipt | BatchActionReceipt | ActionReceipt;
  /** What to do next, for the message. */
  readonly advice?: string;
}

/** A step that was refused, or that failed. `receipt` is what `act()` or `run()` would have returned. */
export class ActionRefusalError extends BelljarError {
  readonly code: string = "ACTION_REFUSED";
  readonly receipt?: RefusalMore["receipt"];
  constructor(
    readonly reason: ActionRefusalReason,
    /** Without the advice, as in the receipt. */
    readonly detail: string,
    { receipt, advice }: RefusalMore = {},
  ) {
    super(advice ? `${detail}. ${advice}` : detail);
    this.name = "ActionRefusalError";
    this.receipt = receipt;
  }
}

/** What a server may say of these: the words are ours and hold nothing of a page. */
export const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  not_paused: "The session is not paused",
  page_not_responding: "The page is not responding: a script on it keeps it busy",
  page_not_ready: "The page takes no input yet: it still waits for something to load",
};

/** The page was asked and does not answer, or does not take the mouse and the keys. */
export class PageNotRespondingError extends ActionRefusalError {
  constructor(reason: "page_not_responding" | "page_not_ready" = "page_not_responding") {
    super(reason, REFUSAL_WORDS[reason] ?? reason);
    this.name = "PageNotRespondingError";
  }
}

/** The session may not reach this site. `reason` is what the network policy said, such as `origin_not_allowed`. */
export class EgressRefusedError extends ActionRefusalError {
  override readonly code = "EGRESS_REFUSED";
  readonly outcome = "egress_refused";
  constructor(
    readonly url: string,
    reason: string,
    detail = formatEgressRefusedMessage(url, reason),
    more?: RefusalMore,
  ) {
    super(reason, detail, more);
    this.name = "EgressRefusedError";
  }
}

/** The words of one client for what its user can do. */
export interface AdviceWords {
  /** How a control is named in a step. */
  readonly byName: (name: string) => string;
  /** How to see what is on the page. */
  readonly look: string;
  /** How to let a session reach a site. */
  readonly allow: (origin: string) => string;
  /** How to end a pause of one's own. Nobody is told to end somebody else's. */
  readonly takeBack: string;
  /** How to go on after a driver, once one has looked at the page. */
  readonly review: string;
  /** How to give a session a file that a step may upload. */
  readonly giveFile: string;
}

/** A target that reads like the words on a button and not like a CSS selector. */
const WORDS = /^(?:text=)?(\p{L}[\p{L}\p{N} ,'!?&-]*)$/u;

/** A pause, by the caller or for a person. Other reasons why someone else has control say more themselves. */
export const PAUSED = "Session is paused for handoff";
/** A driver, such as Playwright, clicked or typed, and was released or lost. What it did is for the caller to see. */
export const UNREVIEWED =
  "A driver holds control (held): it acted on this page and is gone, and nobody has looked at the page since";

/** What to do next about a refusal, or undefined when nobody can say. */
export function adviceFor(
  { reason, detail, target, url = "" }: { reason?: string; detail?: string; target?: unknown; url?: string },
  say: AdviceWords,
): string | undefined {
  const { origin, hostname = "" } = URL.parse(url) ?? {};
  const isSelf = isLoopbackHost(hostname) && reason === "ssrf_private_ip_blocked";
  switch (reason) {
    case "target_not_found": {
      const [, name] = WORDS.exec(typeof target === "string" ? target : "") ?? [];
      return name ? `To find it by its name, use ${say.byName(name)}` : say.look;
    }
    case "ambiguous_ref":
      return `Give its whole name or its role, or a ref. ${say.look}`;
    case "stale_snapshot":
    case "node_detached":
      return `A ref is good until the page changes. ${say.look}`;
    case "page_not_responding":
    case "page_not_ready":
      return "Go to a page again to get away from it";
    case "expect_unmet":
      return `The step was sent, so look before you repeat it. ${say.look}`;
    case "upload_path_refused":
      return say.giveFile;
    case "controller_busy":
      if (detail === UNREVIEWED) return say.review;
      return detail === PAUSED ? say.takeBack : undefined;
    case "origin_not_allowed":
    case "ssrf_private_ip_blocked":
      return origin && (isSelf || reason === "origin_not_allowed") ? say.allow(origin) : undefined;
  }
  return undefined;
}

/** Whether a step surely did not do what was asked. One that may have is no failure: its receipt says so. */
export function hasFailed({
  ok,
  outcome,
  effect,
  steps,
}: Pick<StepReceipt, "ok" | "outcome" | "effect"> & { readonly steps?: readonly StepReceipt[] }): boolean {
  // The last ones may be missing, when the caller has called them off.
  if (steps?.length) return outcome === "action_failed" || steps.some((step) => hasFailed(step));
  return !ok && (effect === "refused" || outcome !== "action_unknown_after_dispatch");
}

export class ActionUnknownAfterDispatchError extends BelljarError {
  readonly code = "ACTION_UNKNOWN_AFTER_DISPATCH";
  readonly outcome = "action_unknown_after_dispatch" as const;
  readonly nonIdempotent = true;
  constructor(
    readonly verb: string,
    readonly actionId: string,
    causeMessage: string,
  ) {
    super(
      `Control channel broke after dispatching non-idempotent "${verb}" (${actionId}); outcome is unknown and must not be auto-retried: ${causeMessage}`,
    );
    this.name = "ActionUnknownAfterDispatchError";
  }
}

const REFUSED_BECAUSE: Readonly<Record<string, string>> = {
  host_memory_ceiling:
    "The machine has too little free memory for one more session. Close one, or wait for room with `waitMs`",
  host_cpu_ceiling:
    "The sessions here already wait for a processor. Close one, or wait until they are less busy with `waitMs`",
  too_many_starting: "Many sessions have just started. Wait a moment for them with `waitMs`",
  max_active_slots_reached:
    "As many sessions are open as `maxConcurrent` allows. Close one, or wait for one to end with `waitMs`",
};

/** Every browser is busy. `retryAfterMs` says when to ask again. */
export class LeaseRefusedError extends BelljarError {
  readonly code = "lease_refused";
  readonly outcome = "capacity_refused";
  constructor(
    readonly reason: string,
    readonly retryAfterMs?: number,
  ) {
    const what = REFUSED_BECAUSE[reason];
    super(`Browser lease refused (capacity_refused): ${reason}${what ? `. ${what}` : ""}`, {
      retryable: true,
    });
    this.name = "LeaseRefusedError";
  }
}

/** `86_460_000` is "24 hours and 1 minute". */
export function durationText(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  const parts = [
    [Math.floor(seconds / 3_600), "hour"],
    [Math.floor(seconds / 60) % 60, "minute"],
    [seconds % 60, "second"],
  ] as const;
  const said = parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`);
  return said.join(" and ");
}

/** Why no session can last `ttlMs`, or undefined when one can. */
export function tooLong(ttlMs: number, maxTtlMs: number = WIRE_LIMITS.MAX_TTL_MS): string | undefined {
  if (ttlMs <= maxTtlMs) return undefined;
  return `A session can last at most ${durationText(maxTtlMs)} (ttlMs: ${maxTtlMs}), and ${ttlMs} was asked for`;
}

/** Why a session is over that nobody ended, or undefined when `reason` says something else. */
export function clockSays(reason: string | undefined): string | undefined {
  if (reason === "idle_expired")
    return `This session ended because nobody used it for ${durationText(WIRE_LIMITS.SESSION_IDLE_MS)}. Open a new one`;
  if (reason === "deadline_expired") return "This session has reached the end of its time. Open a new one";
  return undefined;
}

/** The same, and also why the machine ended it. */
export function overBecause(reason: string | undefined): string | undefined {
  if (reason === "host_memory_exhausted")
    return "The machine ran out of memory and this session used the most, so its browser was ended. Have fewer open at once";
  return clockSays(reason);
}

/** The lease is over: its time is up, or somebody ended it. */
export class LeaseExpiredError extends BelljarError {
  readonly code = "LEASE_EXPIRED";
  constructor(
    readonly leaseId: string,
    readonly deadlineMs: number,
    readonly reason?: string,
  ) {
    const how = Date.now() < deadlineMs ? "has ended" : `expired at ${deadlineMs}`;
    super(overBecause(reason) ?? `Lease ${leaseId} ${reason ? `was lost: ${reason}` : how}`);
    this.name = "LeaseExpiredError";
  }
}

/** A person was to have more time than the session may last. */
export class ReviewTooLongError extends BelljarError {
  readonly code = "REVIEW_TOO_LONG";
  readonly reason = "review_exceeds_session_limit";
  constructor(maxSessionMs: number, leftMs: number) {
    const seconds = Math.max(0, Math.floor(leftMs / 1000));
    super(
      `This review does not fit: a review can keep a session for at most ${durationText(maxSessionMs)} and this one can go on for ${seconds} s more. Ask for less time or open a new session.`,
    );
    this.name = "ReviewTooLongError";
  }
}

/** The caller looked at the lease before something about it changed. */
export class StaleGenerationError extends BelljarError {
  readonly code = "STALE_GENERATION";
  constructor(
    readonly leaseId: string,
    readonly expectedGeneration: number,
    readonly actualGeneration: number,
  ) {
    super(
      `Stale generation for lease ${leaseId}: expected ${expectedGeneration}, current is ${actualGeneration}`,
    );
    this.name = "StaleGenerationError";
  }
}

export class UnconfirmedProcessExitError extends BelljarError {
  readonly code = "UNCONFIRMED_PROCESS_EXIT";
  constructor(
    readonly component: string,
    readonly pid: number,
  ) {
    super(`${component} process (pid=${pid}) did not confirm exit after SIGTERM/SIGKILL`);
    this.name = "UnconfirmedProcessExitError";
  }
}

export class IncompleteCloseError extends BelljarError {
  readonly code = "INCOMPLETE_CLOSE";
  constructor(readonly causes: readonly unknown[]) {
    const why = causes.map(messageOf).join("; ");
    super(`close() failed to confirm teardown of ${causes.length} browser(s): ${why}`);
    this.name = "IncompleteCloseError";
  }
}
