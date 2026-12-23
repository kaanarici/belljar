// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a step has done so far, and whether that is all.
import {
  isChecked,
  isConnected,
  type RawSnapshotResult,
  resolvePinned,
  roleOf,
  type SnapshotRequest,
  snapshot,
  tagOf,
} from "@belljar/engine/page";
import { type Before, chosenIn, isCheckboxLike } from "./before.ts";
import { hasLastingChange } from "./changes.ts";
import { comeToRest, endDrag, isRepainted } from "./drag.ts";
import { describeFocus, digest } from "./focus.ts";
import { endStep } from "./habits.ts";
import { hasPending, ownTimeout } from "./pending.ts";
import { current, stopWatching, type Watched } from "./watching.ts";

export interface SettleRequest {
  /** Goes on watching while the target has not changed. */
  readonly keep?: boolean;
  readonly before?: Before;
  /** A new focus counts as such a change. */
  readonly focusCounts?: boolean;
  /** What the page does so soon after this look is still the step's. */
  readonly lateMs?: number;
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
  /** When the page's handlers of the input ran, as times of day. */
  readonly inputSpans?: readonly (readonly [from: number, to: number])[];
  readonly domDigest: string;
  readonly observerPresent: boolean;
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
function targetState(watched: Watched) {
  const el = targetNow(watched);
  if (!el || !isConnected(el)) return { targetConnected: false };
  return {
    targetConnected: true,
    ...(/^(?:INPUT|TEXTAREA|SELECT)$/.test(tagOf(el)) ? { targetValue: chosenIn(el) } : {}),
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
  const target: TargetState = watched ? targetState(watched) : { targetConnected: false };
  const { targetValue: value, targetChecked: checked } = target;
  const isAnswered =
    before !== undefined &&
    ((before.targetIsCheckboxLike && checked !== undefined && checked !== before.targetChecked) ||
      (value !== undefined && value !== before.targetValue) ||
      (focusCounts && activeElementDesc !== "" && activeElementDesc !== before.activeElementDesc));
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
    inputSpans: watched?.inputSpans,
    domDigest: digest(targetRoot && targetRoot !== document ? targetRoot : targetDoc),
    observerPresent: watched !== null,
  };
}

/** Whether the page has shown what the input did, and has nothing going that could still add to it. */
export async function isOver({ calmMs }: { readonly calmMs: number }): Promise<boolean> {
  const watched = current();
  if (!watched || hasPending(watched)) return false;
  // Nothing shows that a page waits for its database, so one that has any may. The first answer can come while one
  // is still being made, but then it is slow, and the next answer waits for that.
  const pause = () => new Promise<boolean>((resolve) => ownTimeout(watched, () => resolve(true), calmMs / 2));
  const hasDatabase = async () => {
    try {
      return (await indexedDB.databases()).length > 0;
    } catch {
      return false;
    }
  };
  const half = pause();
  if (await Promise.race([hasDatabase(), half])) return false;
  await half;
  await pause();
  if (await Promise.race([hasDatabase(), pause()])) return false;
  if (current() !== watched || hasPending(watched)) return false;
  return performance.now() - watched.changedAt >= calmMs / 2 && hasLastingChange(watched);
}
export async function rest({ timeoutMs }: { readonly timeoutMs: number }): Promise<boolean> {
  const drag = current()?.drag;
  return drag ? comeToRest(drag, timeoutMs) : false;
}
export function disconnect(): void {
  stopWatching();
  endStep();
}
