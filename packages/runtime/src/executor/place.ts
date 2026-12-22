// SPDX-License-Identifier: Apache-2.0
// What a step acts on: an element or a point, in the page itself or in a frame of another origin.
import {
  type ActionQueryTarget,
  ActionRefusalError,
  type ActionRefusalReason,
  type ActionStep,
  type ActionTarget,
  attachSnapshotHelpers,
  type PageSnapshot,
} from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { parseFrameRef } from "../snapshot.ts";
import { pause } from "../waiting.ts";
import type { Box, Point } from "./hand.ts";
import { ACTIONS } from "./page-actions.ts";

const RETRY_MS = 20;
const COVERED_RETRY_MS = 40;
const STILL_MS = 32;
const MAX_NAMED = 5;

/** A document that page code runs in, and where it begins in the tab's window. */
export class Place {
  constructor(
    readonly control: QuietBrowserControl,
    readonly frameIndex?: number,
    readonly offset: Point = { x: 0, y: 0 },
  ) {}

  call<T>(op: string, args?: object): Promise<T> {
    return this.control.call<T>(ACTIONS, op, args ?? {}, this.frameIndex);
  }

  /** Scrolls a frame into view, so that input can reach it. */
  static async inFrame(control: QuietBrowserControl, index: number): Promise<Place> {
    const offset = await control.targets.frameOrigin(index).catch((error: Error) => {
      throw new ActionRefusalError("node_detached", `cross-origin frame ${index} is gone: ${error.message}`);
    });
    return new Place(control, index, offset);
  }
}

export interface Aim {
  readonly place: Place;
  /** A ref or a selector. */
  readonly target?: string;
  readonly point?: Point;
  readonly snapshotId?: number;
}

const isPoint = (target: ActionTarget): target is Point =>
  typeof target === "object" && "x" in target && target.ref === undefined;
/** The ref or selector a target names itself. */
export const refOf = (target: ActionTarget): string | undefined =>
  typeof target === "string" ? target : target.ref;

function describeQuery({ role, name, exact }: ActionQueryTarget): string {
  const named = name === undefined ? "" : `name${exact ? "==" : "~="}${JSON.stringify(name)}`;
  return `query(${[role && `role=${role}`, named].filter(Boolean).join(" ")})`;
}

/** What receipts call the target of a step. */
export function describeTarget(step: ActionStep): string | undefined {
  if ("url" in step) return step.url;
  if ("selector" in step) return step.selector;
  const target = "target" in step ? step.target : undefined;
  if (target === undefined || typeof target === "string") return target;
  if (isPoint(target)) return `point(${target.x},${target.y})`;
  return target.ref ?? describeQuery(target);
}

/** Named by role and name, and so looked up in the last snapshot. */
export const isQuery = (target: ActionTarget): target is ActionQueryTarget =>
  typeof target === "object" && target.ref === undefined && !isPoint(target);

/** The one element of the last snapshot that fits a role and a name. Several, or none, are refused. */
export function findByName(
  query: ActionQueryTarget,
  page: Pick<PageSnapshot, "nodes" | "snapshotId"> | undefined,
): { ref: string; snapshotId: number } {
  const { role, name, exact } = query;
  if (role === undefined && name === undefined)
    throw new ActionRefusalError("target_not_found", "query target needs a role or a name");
  if (!page)
    throw new ActionRefusalError("target_not_found", "query target needs a snapshot; take one first");
  const { findAll } = attachSnapshotHelpers({ ...page });
  const fitting = findAll({ role, name, exact });
  // One that has exactly this name is meant, whatever else contains it.
  const named = fitting.length > 1 && name !== undefined ? findAll({ role, name, exact: true }) : [];
  const [found, ...others] = named.length === 1 ? named : fitting;
  const [where, what] = [`snapshot ${page.snapshotId}`, describeQuery(query)];
  if (!found) throw new ActionRefusalError("target_not_found", `no node in ${where} matches ${what}`);
  if (others.length) {
    const refs = [found, ...others].slice(0, MAX_NAMED).map(({ ref }) => ref);
    const detail = `${others.length + 1} nodes in ${where} match ${what}: ${refs.join(", ")}`;
    throw new ActionRefusalError("ambiguous_ref", detail);
  }
  return { ref: found.ref, snapshotId: page.snapshotId };
}

/** Finds out what a step means by its target. The element itself is looked for later, in the page. */
export async function aimAt(
  control: QuietBrowserControl,
  step: ActionStep,
  page: PageSnapshot | undefined,
  pinned: number | undefined,
): Promise<Aim> {
  const top = new Place(control);
  const wanted = "target" in step ? step.target : undefined;
  if (wanted === undefined) return { place: top, snapshotId: pinned };
  if (typeof wanted === "object" && isPoint(wanted)) {
    const { x, y } = wanted;
    if (!(x >= 0 && y >= 0 && Number.isFinite(x + y)))
      throw new ActionRefusalError(
        "target_not_found",
        `point target must be finite and non-negative: ${x},${y}`,
      );
    return { place: top, point: { x, y } };
  }
  const found = isQuery(wanted) ? findByName(wanted, page) : undefined;
  const snapshotId = pinned ?? found?.snapshotId;
  const target = found?.ref ?? refOf(wanted) ?? "";
  const inFrame = parseFrameRef(target);
  if (!inFrame) return { place: top, target, snapshotId };
  return { place: await Place.inFrame(control, inFrame.frameIndex), target: inFrame.ref, snapshotId };
}

/** The page and the target before the input, as the page code tells it. */
export interface Before {
  readonly url: string;
  readonly activeElementDesc: string;
  readonly targetValue: string;
  readonly targetChecked: boolean;
  readonly targetEditable: boolean;
  readonly targetIsCheckboxLike: boolean;
  readonly targetIsPassword: boolean;
  readonly targetHasInlineHandler?: boolean;
  readonly targetHasNativeAction?: boolean;
  readonly targetIsAnchorLink?: boolean;
  readonly targetIsFormSubmit?: boolean;
  readonly targetInSubframe?: boolean;
  /** What the page asked for while nobody acted. */
  readonly ambientResourcePaths?: readonly string[];
  readonly ambientNavSeen?: boolean;
  readonly domDigest: string;
}

type Found =
  | {
      ok: true;
      rerenderSurvived: boolean;
      cx: number;
      cy: number;
      width: number;
      height: number;
      pre: Before;
      done?: Field;
    }
  | { ok: false; reason: ActionRefusalReason; detail: string; immediateRefusal?: boolean };

/** A field that has the focus, with what was in it selected. */
export interface Field {
  readonly ok: boolean;
  readonly isTextControl: boolean;
  readonly hasValue: boolean;
}

export interface Ready {
  readonly before: Before;
  readonly rerenderSurvived: boolean;
  /** Where it is in the tab's window. */
  readonly box: Box;
  /** What came of `also`. */
  readonly done?: Field;
}

/** Waits until the element can take input: there, visible, enabled, holding still, and not covered. */
export async function makeReady(
  { place, target = "", snapshotId }: Aim,
  {
    timeoutMs,
    isEnabled = true,
    isUncovered = true,
    also,
    beforeTry,
  }: {
    timeoutMs: number;
    isEnabled?: boolean;
    isUncovered?: boolean;
    /** What to do with it at once, in the same call. `beforeTry` runs before each. */
    also?: "focus" | "prepare";
    beforeTry?: () => Promise<void>;
  },
): Promise<Ready> {
  const { control, offset, frameIndex } = place;
  const args = {
    target,
    expectedSnapshotId: snapshotId ?? null,
    stabilityMs: STILL_MS,
    requireEnabled: isEnabled,
    requireHitTest: isUncovered,
    also,
  };
  const deadline = Date.now() + timeoutMs;
  for (let wasCovered = false; ; ) {
    await beforeTry?.();
    let found = await place.call<Found>("target", args);
    if (found.ok) {
      const { rerenderSurvived, width, height, pre: before, done } = found;
      const box = { x: found.cx + offset.x, y: found.cy + offset.y, width, height };
      const isHit =
        frameIndex === undefined || !isUncovered || (await new Place(control).call("frameHit", { ...box }));
      if (isHit) return { before, rerenderSurvived, box, done };
      const detail = `Frame of ${target} is occluded in the top page`;
      found = { ok: false, reason: "target_occluded", detail };
    }
    const isCovered = found.reason === "target_occluded";
    const left = deadline - Date.now();
    if (found.immediateRefusal || (isCovered ? wasCovered : left <= 0))
      throw new ActionRefusalError(found.reason, found.detail);
    wasCovered ||= isCovered;
    await pause(isCovered ? COVERED_RETRY_MS : Math.min(RETRY_MS, left));
  }
}
