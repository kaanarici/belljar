// SPDX-License-Identifier: Apache-2.0
// What a step acts on: an element or a point, in the page itself or in a frame of another origin.
import {
  type ActionQueryTarget,
  ActionRefusalError,
  type ActionRefusalReason,
  type ActionStep,
  type ActionTarget,
  attachSnapshotHelpers,
  type SnapshotNode,
} from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { lookUpControls, parseFrameRef } from "../snapshot.ts";
import { pause } from "../waiting.ts";
import type { Box, Point } from "./hand.ts";
import { ACTIONS } from "./page-actions.ts";

const RETRY_MS = 20;
const COVERED_RETRY_MS = 40;
const STILL_MS = 32;
const LOOK_AGAIN_MS = 50;
/** For the control whose whole name it is, before one that only has it in its name is taken. */
const WHOLE_NAME_MS = 1_200;
const MAX_NAMED = 5;
export const DEFAULT_TIMEOUT_MS = 3_000;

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
  /** What the caller calls it, when they did so by role and name. */
  readonly name?: string;
  /** What was found by it. */
  readonly node?: SnapshotNode;
  readonly point?: Point;
  readonly snapshotId?: number;
}
type Aimed = { readonly target?: ActionTarget; readonly timeoutMs?: number };

const isPoint = (target: ActionTarget): target is Point =>
  typeof target === "object" && "x" in target && target.ref === undefined;
/** The ref or selector a target names itself. */
export const refOf = (target: ActionTarget): string | undefined =>
  typeof target === "string" ? target : target.ref;

/** `button "Send"`. */
const describeQuery = ({ role, name }: ActionQueryTarget) =>
  [role, name !== undefined && JSON.stringify(name)].filter(Boolean).join(" ");

/** What receipts call the target of a step. */
export function describeTarget(step: ActionStep): string | undefined {
  // It may be a step that was refused for making no sense.
  const { url, selector, target, to } = Object(step) as {
    url?: string;
    selector?: string;
    target?: ActionTarget;
    to?: ActionTarget;
  };
  if (url !== undefined || selector !== undefined) return url ?? selector;
  const say = (target?: ActionTarget) => {
    if (!target || typeof target !== "object") return target;
    if (isPoint(target)) return `point(${target.x},${target.y})`;
    return target.ref ?? describeQuery(target);
  };
  return to === undefined ? say(target) : `${say(target)} -> ${say(to)}`;
}

/** Named by role and name, and so looked up on the page. */
export const isQuery = (target: ActionTarget): target is ActionQueryTarget =>
  typeof target === "object" && target.ref === undefined && !isPoint(target);

/** What is there instead: controls of the role that was asked for, or any. */
function others(nodes: readonly SnapshotNode[], role?: string): string {
  const alike = nodes.filter((node) => node.name && (!role || node.role === role.trim().toLowerCase()));
  if (!alike.length) return role ? `the page has no ${role}` : "the page has no controls with a name";
  const names = [...new Set(alike.map(({ role, name, label = name }) => `${role} ${JSON.stringify(label)}`))];
  return `there is ${names.slice(0, MAX_NAMED).join(", ")}${names.length > MAX_NAMED ? ", ..." : ""}`;
}

/** What the caller's own snapshot calls an element that was looked up. */
async function ownRefOf(control: QuietBrowserControl, ref: string): Promise<string | undefined> {
  const { frameIndex, ref: inner = ref } = parseFrameRef(ref) ?? {};
  const own = await new Place(control, frameIndex).call<string | null>("ownRef", { ref: inner });
  return (frameIndex === undefined ? own : own?.replace("@e", `@f${frameIndex}e`)) ?? undefined;
}

/** The one control with this role and name. A page may still be making it, so it gets some time. */
async function lookUp(
  control: QuietBrowserControl,
  query: ActionQueryTarget,
  timeoutMs: number,
  number?: () => Promise<void>,
): Promise<SnapshotNode> {
  const wholeUntil = Date.now() + Math.min(timeoutMs, WHOLE_NAME_MS);
  for (const deadline = Date.now() + timeoutMs; ; ) {
    const from = performance.now();
    const nodes = await lookUpControls(control);
    let alike: readonly SnapshotNode[] = [];
    try {
      const page = attachSnapshotHelpers({ nodes }, (message, fitting) => {
        alike = fitting;
        return new Error(message);
      });
      const isPart =
        query.name !== undefined && !query.exact && !page.findAll({ ...query, exact: true }).length;
      // The one that is meant may still be on its way.
      const isEarly = isPart && Date.now() < wholeUntil;
      const found = isEarly ? undefined : page.find(query);
      if (found) return found;
    } catch (error) {
      if (!alike.length) throw error;
      // Without a snapshot of the caller nothing has a ref yet.
      const isNumbered = async ({ ref }: SnapshotNode) => (await ownRefOf(control, ref)) !== undefined;
      if (number && !(await Promise.all(alike.slice(0, MAX_NAMED).map(isNumbered))).every(Boolean)) {
        await number();
        return lookUp(control, query, 0);
      }
      const listed = alike
        .slice(0, MAX_NAMED)
        .map(async ({ ref, role, name: words = "", label: name = words }) => {
          const shown = await ownRefOf(control, ref);
          return [role, JSON.stringify(name), shown].filter(Boolean).join(" ");
        });
      const more = alike.length > MAX_NAMED ? ", ..." : "";
      throw new ActionRefusalError(
        "ambiguous_ref",
        `${alike.length} controls fit ${describeQuery(query)}: ${(await Promise.all(listed)).join(", ")}${more}`,
      );
    }
    if (Date.now() >= deadline)
      throw new ActionRefusalError(
        "target_not_found",
        `There is no ${query.role ? "" : "control named "}${describeQuery(query)} on the page; ${others(Object.values(nodes), query.role)}`,
      );
    // A large page takes a while to look through, and has to do its own work too.
    await pause(Math.min(Math.max(LOOK_AGAIN_MS, 2 * (performance.now() - from)), deadline - Date.now()));
  }
}

/** Finds out what a step means by its target. The element itself is looked for later, in the page. */
export async function aimAt(
  control: QuietBrowserControl,
  { target: wanted, timeoutMs = DEFAULT_TIMEOUT_MS }: Aimed,
  pinned: number | undefined,
  /** Gives what is on the page refs that the caller can use. */
  number?: () => Promise<void>,
): Promise<Aim> {
  const top = new Place(control);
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
  const node = isQuery(wanted) ? await lookUp(control, wanted, timeoutMs, number) : undefined;
  const found = node?.ref ?? refOf(wanted as ActionTarget) ?? "";
  const inFrame = parseFrameRef(found);
  const place = inFrame ? await Place.inFrame(control, inFrame.frameIndex) : top;
  const target = inFrame?.ref ?? found;
  // It has just been looked up, in a table that no snapshot of the caller changes.
  if (node)
    return {
      place,
      target: target.replace("@e", "@n"),
      name: describeQuery(wanted as ActionQueryTarget),
      node,
    };
  return { place, target, snapshotId: pinned };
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
  /** What was at the point. */
  readonly hit?: string;
  /** It went into a frame of another site, where nobody sees from here what it does. */
  readonly isOpaque?: boolean;
}
type Refusal = { readonly reason: ActionRefusalReason; readonly detail: string };

/** Starts watching at a point, where the focus is or anywhere, and says how things are. */
export async function observe(
  { place, point: at }: Aim,
  more: { isFocus?: boolean; isPressed?: boolean } = {},
): Promise<Before> {
  const { refusal, ...before } = await place.call<Before & { refusal?: Refusal }>("observe", { at, ...more });
  if (refusal) throw new ActionRefusalError(refusal.reason, refusal.detail);
  return before;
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

export interface Needs {
  readonly isEnabled?: boolean;
  readonly isUncovered?: boolean;
  /** So often is the mouse pressed on it next. The page gets no press once another row has taken its place. */
  readonly presses?: number;
  /** What to do with it at once, in the same call. */
  readonly also?: "focus" | "prepare";
  /** Something is to be dropped there. The page keeps it, and does not watch it. */
  readonly isDrop?: boolean;
  /** Does not scroll to what can be seen already. */
  readonly stays?: boolean;
}

/** Waits until the element can take input: there, visible, enabled, holding still, and not covered. */
export async function makeReady(
  { place, target = "", snapshotId }: Aim,
  {
    timeoutMs,
    isEnabled = true,
    isUncovered = true,
    beforeTry,
    ...more
  }: Needs & {
    timeoutMs: number;
    /** Runs before each try of `also`. */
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
    ...more,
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
