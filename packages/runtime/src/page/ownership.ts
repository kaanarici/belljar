// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Tells the input of the step from that of anybody else: a person with a mouse of their own, or in a
// live view. Chrome has one mouse and one keyboard, so the page itself cannot.
import { frameOriginOf } from "@belljar/engine/page";
import { nameHit } from "./hits.ts";

/** What the step is about to send. */
export interface Expected {
  /** Presses of the mouse at the point it aims at. */
  readonly presses?: number;
  /** The keys it may press. */
  readonly keys?: readonly string[];
  /** What was pressed goes somewhere else before the button comes up. */
  readonly isDrag?: boolean;
}
export interface Other {
  /** Never which key it was. */
  readonly what: string;
  /** As times of day. */
  readonly span: readonly [from: number, to: number];
  /** It went to the target of the step, or into it. */
  readonly isOnTarget: boolean;
  readonly isPress: boolean;
}

const SAME_POINT_PX = 2;
/** One from a frame is made by another window, so `instanceof` does not know it. */
const isOfMouse = (event: Event): event is MouseEvent => "clientX" in event;
const CLICKS = new Set(["click", "auxclick", "contextmenu", "dblclick"]);

/** Where in the window of this page an event was, from inside a frame of this site too. */
function pointOf({ clientX: x, clientY: y, view }: MouseEvent): readonly [number, number] {
  let [px, py] = [x, y];
  for (let at = view; at && at !== window; at = at.parent as Window & typeof globalThis) {
    const frame = at.frameElement;
    if (!frame) break;
    const origin = frameOriginOf(frame);
    px += origin.x;
    py += origin.y;
  }
  return [px, py];
}

export class Ownership {
  /** Our press has come to the page. */
  isPressed = false;
  #left: number;
  #clicks = 0;
  #isLastOwn = true;
  #hasMenu = false;

  constructor(
    private readonly expected: Expected,
    private aimedAt: readonly [number, number] | undefined,
  ) {
    this.#left = expected.presses ?? 0;
  }
  /** Chrome made a click of our press. */
  get hasClicked(): boolean {
    return this.#clicks > 0 || this.#hasMenu;
  }
  /** All clicks of the step have come. */
  get isDone(): boolean {
    return this.#clicks >= (this.expected.presses ?? 0);
  }
  aim(x: number, y: number): void {
    this.aimedAt = [x, y];
  }
  #isAimed(event: MouseEvent): boolean {
    if (!this.aimedAt) return false;
    const [x, y] = pointOf(event);
    return Math.abs(x - this.aimedAt[0]) < SAME_POINT_PX && Math.abs(y - this.aimedAt[1]) < SAME_POINT_PX;
  }

  /** `isInTurn`: right after another input, so that this comes of it. */
  isOwn(event: Event, isInTurn: boolean): boolean {
    const { type } = event;
    if (type === "keydown" || type === "keyup") {
      this.#isLastOwn = this.expected.keys?.includes((event as KeyboardEvent).key) ?? false;
      return this.#isLastOwn;
    }
    // Text can come without a key.
    if (!isOfMouse(event)) return isInTurn ? this.#isLastOwn : this.expected.keys !== undefined;
    if (type === "pointerdown") {
      const isOwn = this.#isAimed(event) && this.#left-- > 0;
      this.isPressed ||= isOwn;
      this.#isLastOwn = isOwn;
      return isOwn;
    }
    if (type === "mousedown") return this.#isLastOwn;
    // The click that a key makes is at no point.
    if (CLICKS.has(type) && event.detail === 0 && isInTurn) return this.#isLastOwn;
    this.#isLastOwn = this.isPressed && (this.expected.isDrag === true || this.#isAimed(event));
    // Of a press with the right button the menu comes first, and the click when it is up again.
    if (this.#isLastOwn && (type === "click" || type === "auxclick")) this.#clicks += 1;
    if (this.#isLastOwn && type === "contextmenu") this.#hasMenu = true;
    return this.#isLastOwn;
  }
}

export const describeOther = (event: Event): string =>
  isOfMouse(event)
    ? `somebody else pressed the mouse on ${nameHit(event.composedPath()[0] as Element)}`
    : "somebody else pressed a key";
