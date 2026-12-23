// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a step has done so far, and whether that is all.
import {
  isChecked,
  isConnected,
  type RawSnapshotResult,
  resolvePinned,
  roleOf,
  type SnapshotRequest,
  shownTextOf,
  snapshot,
  tagOf,
} from "@belljar/engine/page";
import { type Before, chosenIn, isCheckboxLike } from "./before.ts";
import { hasLastingChange } from "./changes.ts";
import { comeToRest, endDrag, isRepainted } from "./drag.ts";
import { holds } from "./editors.ts";
import { describeFocus, digest } from "./focus.ts";
import { endStep } from "./habits.ts";
import type { Other } from "./ownership.ts";
import { hasPending, mayFollow, ownTimeout } from "./pending.ts";
import { current, stopWatching, type Watched } from "./watching.ts";

export interface SettleRequest {
  /** Goes on watching while the target has not changed. */
  readonly keep?: boolean;
  readonly before?: Before;
  /** A new focus counts as such a change. */
  readonly focusCounts?: boolean;
  /** What the page does so soon after this look is still the step's. */
  readonly lateMs?: number;
  /** What an editor should hold now. */
  readonly text?: string;
  /** Takes a snapshot too. */
  readonly snapshot?: SnapshotRequest;
}
export interface Settled {
  readonly snapshot?: { readonly raw: RawSnapshotResult; readonly ms: number };
  readonly url: string;
  readonly title: string;
  readonly activeElementDesc: string;
  readonly targetConnected: boolean;
  /** Whether what was dragged is somewhere else. Only after a drag. */
  readonly isArranged?: boolean;
  readonly targetValue?: string;
  readonly targetChecked?: boolean;
  readonly totalMutations: number;
  readonly causalMutations: number;
  readonly persistentDomChanged: boolean;
  readonly urlChangedInInputTurn: boolean;
  readonly invalidEventFired: boolean;
  readonly submitEventFired: boolean;
  /** Why the page never got the press. */
  readonly heldBack?: string;
  /** Whose doing it can be. */
  readonly doing?: Doing;
  readonly domDigest: string;
  readonly observerPresent: boolean;
}

/** Whose doing something on the page can be. */
export interface Doing {
  /** When the page's handlers of our own input ran, as times of day. */
  readonly spans: readonly (readonly [from: number, to: number])[];
  /** When everything was over that can come of our input without a trace. Undefined if it is not yet. */
  readonly overAt?: number;
  /** When something in the page asked for another document, if anything did. */
  readonly leftAt?: number;
  readonly hasSubmitted: boolean;
  /** What anybody else did meanwhile. */
  readonly others: readonly Other[];
  /** Our press came, but no click of it, and somebody else pressed too: Chrome has only one mouse. */
  readonly isCutShort: boolean;
  /** Our input has set something in motion that can still do things. */
  readonly mayFollow: boolean;
}
export const doingOf = (watched: Watched): Doing => ({
  spans: watched.inputSpans,
  overAt: watched.turnOverAt,
  leftAt: watched.leftAt,
  hasSubmitted: watched.submitEventFired,
  others: watched.others,
  isCutShort:
    watched.owner?.isPressed === true &&
    !watched.owner.hasClicked &&
    watched.others.some(({ isPress }) => isPress),
  mayFollow: mayFollow(watched),
});
/** Nothing shows that a page waits for its database, so what comes later on one that has any can be ours. */
export async function doing(): Promise<Doing | null> {
  const watched = current();
  if (!watched) return null;
  if (doingOf(watched).mayFollow || watched.leftAt !== undefined) return doingOf(watched);
  const hasStores = await Promise.race([hasDatabase(), leaving(watched)]);
  const own = doingOf(watched);
  return { ...own, mayFollow: own.mayFollow || hasStores };
}
/** Chrome asks a page nothing more once it is leaving, so what is asked already has to be answered then. */
const leaving = (watched: Watched): Promise<false> =>
  new Promise((resolve) => watched.onLeaving.add(() => resolve(false)));
async function hasDatabase(): Promise<boolean> {
  try {
    return (await indexedDB.databases()).length > 0;
  } catch {
    return false;
  }
}

/** The target, or what has taken its place. */
function targetNow({ targetEl: el, target, expectedSnapshotId }: Watched): Element | null {
  if (!el || isConnected(el) || !target) return el;
  const found = resolvePinned(target, expectedSnapshotId);
  return found.ok ? found.entry.el : el;
}
async function changeOf(watched: Watched, keep: boolean) {
  const { drag, paint } = watched;
  // Asked first: it also learns what the page does by itself.
  const isLasting = hasLastingChange(watched);
  if (drag && !keep) {
    const { isArranged, isChanged } = await endDrag(drag, watched);
    return { isArranged, persistentDomChanged: isChanged };
  }
  return { persistentDomChanged: isLasting || (paint !== undefined && (await isRepainted(paint))) };
}
/** As it was written, if the editor shows the same in its own way. */
const textNow = (el: Element, wanted?: string) =>
  wanted !== undefined && holds(el, wanted) ? wanted : shownTextOf(el as HTMLElement);
function targetState(watched: Watched, text?: string) {
  const el = targetNow(watched);
  if (!el || !isConnected(el)) return { targetConnected: false };
  return {
    targetConnected: true,
    ...(/^(?:INPUT|TEXTAREA|SELECT)$/.test(tagOf(el)) ? { targetValue: chosenIn(el) } : {}),
    ...(watched.isEditor ? { targetValue: textNow(el, text) } : {}),
    ...(isCheckboxLike(roleOf(el)) ? { targetChecked: isChecked(el) } : {}),
  };
}
type TargetState = Pick<Settled, "targetConnected" | "targetValue" | "targetChecked">;

/** What the page looks like now. Ends the watch, unless asked to keep it while the target has not changed. */
export async function settle(wanted: SettleRequest): Promise<Settled> {
  const { keep = false, before, focusCounts, lateMs = 0, snapshot: request } = wanted;
  const watched = current();
  const activeElementDesc = describeFocus();
  const { totalMutations = 0, causalMutations = 0, urlChangedInInputTurn = false } = watched ?? {};
  const change = watched ? await changeOf(watched, keep) : { persistentDomChanged: false };
  const target: TargetState = watched ? targetState(watched, wanted.text) : { targetConnected: false };
  const { targetValue: value, targetChecked: checked } = target;
  const isAnswered =
    before !== undefined &&
    ((before.targetIsCheckboxLike && checked !== undefined && checked !== before.targetChecked) ||
      (value !== undefined && value !== before.targetValue) ||
      (focusCounts && activeElementDesc !== "" && activeElementDesc !== before.activeElementDesc));
  const doing = watched ? doingOf(watched) : undefined;
  if (watched && (!keep || isAnswered)) {
    stopWatching();
    endStep(lateMs);
  } else if (!watched && !keep) endStep();

  const { targetRoot, targetDoc } = watched ?? {};
  const started = performance.now();
  return {
    ...(request ? { snapshot: { raw: snapshot(request), ms: performance.now() - started } } : {}),
    url: location.href,
    title: document.title || "",
    activeElementDesc,
    ...target,
    ...change,
    totalMutations,
    causalMutations,
    urlChangedInInputTurn,
    invalidEventFired: Boolean(watched?.invalidEventFired),
    submitEventFired: Boolean(watched?.submitEventFired),
    heldBack: watched?.press?.heldBack() || undefined,
    doing,
    domDigest: digest(targetRoot && targetRoot !== document ? targetRoot : targetDoc),
    observerPresent: watched !== null,
  };
}

export interface CalmRequest {
  readonly calmMs: number;
  /** Asked before the click, and about what comes after it. */
  readonly isAhead?: boolean;
}
export interface Calm {
  /** The page has shown what the input did, and has nothing going that could still add to it. */
  readonly isOver: boolean;
  readonly doing: Doing | null;
}
export async function isOver({ calmMs, isAhead }: CalmRequest): Promise<Calm> {
  const watched = current();
  if (!watched) return { isOver: false, doing: null };
  let hasStores = false;
  const isCalm = async () => {
    if (isAhead && watched.owner && !watched.owner.isDone)
      await new Promise<void>((resolve) => watched.onDone.add(() => resolve()));
    if (hasPending(watched)) return false;
    // Nothing shows that a page waits for its database, so one that has any may. The first answer can come while one
    // is still being made, but then it is slow, and the next answer waits for that.
    const pause = () => new Promise<boolean>((resolve) => ownTimeout(() => resolve(true), calmMs / 2));
    const half = pause();
    hasStores = await Promise.race([hasDatabase(), half]);
    if (hasStores) return false;
    await half;
    await pause();
    hasStores = await Promise.race([hasDatabase(), pause()]);
    if (hasStores) return false;
    if (current() !== watched || hasPending(watched)) return false;
    return performance.now() - watched.changedAt >= calmMs / 2 && hasLastingChange(watched);
  };
  const isOver = await Promise.race([isCalm(), leaving(watched)]);
  const doing = doingOf(watched);
  return { isOver, doing: { ...doing, mayFollow: doing.mayFollow || hasStores } };
}
export async function rest({ timeoutMs }: { readonly timeoutMs: number }): Promise<boolean> {
  const drag = current()?.drag;
  return drag ? comeToRest(drag, timeoutMs) : false;
}
export function disconnect(): void {
  stopWatching();
  endStep();
}
