// SPDX-License-Identifier: Apache-2.0
// Mouse and keyboard, sent to Chrome as real input. With `humanize` they move and type the way a person does.

import type { HumanizeOptions, KeyModifier } from "@belljar/contracts";
import { ActionRefusalError, ignored } from "@belljar/contracts";
import {
  CDP_MODIFIER_SHIFT,
  type HeldKey,
  heldKeys,
  KEY_NAMES,
  readChord,
  resolveKeyDescriptor,
} from "@belljar/engine";
import { BUTTONS } from "@belljar/engine/internal";

import { pause } from "../waiting.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Box extends Point {
  readonly width?: number;
  readonly height?: number;
}
export interface Pace {
  readonly speed: number;
  readonly pointer: boolean;
  readonly keyboard: boolean;
  readonly scroll: boolean;
  readonly rng: () => number;
}
/** Where the session's mouse is. Unset until it first moves. */
export interface Pointer {
  at?: Point;
}
export type Send = (method: string, params: object) => Promise<unknown>;

/** Longer texts are pasted in one go unless a person is to be seen typing. */
const MAX_TYPED = 32;
const SHIFT = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 };
/** Some libraries take a press for a drag only when it has lasted this long, and none minds that it did. */
const GRAB_MS = 260;
/** Far enough for every library to see that it is no click. */
const LIFT_PX = [3, 7, 12];
const DRAG_STEP_PX = 40;
const ARRIVE_TIMES = 4;
const ARRIVE_MS = 60;
const LEFT = { button: "left", buttons: BUTTONS.left, force: 0.5 } as const;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const tenth = (value: number) => Math.round(value * 10) / 10;
const between = (rng: () => number, min: number, max: number) => min + rng() * (max - min);
/** Roughly normal in [-1, 1]. */
const bell = (rng: () => number) => (rng() + rng() + rng() + rng() - 2) / 2;

/** Mulberry32: the same seed moves the same way. */
function seeded(seed: number): () => number {
  let state = Math.floor(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How to move for one step: as the call says, else as the session does. Null is as fast as Chrome takes it. */
export function paceOf(
  session: boolean | HumanizeOptions | undefined,
  call: boolean | HumanizeOptions | undefined = session,
): Pace | null {
  if (!call) return null;
  const { speed = 1, seed, pointer = true, keyboard = true, scroll = true } = call === true ? {} : call;
  return {
    speed: Number.isFinite(speed) ? clamp(speed, 0.25, 4) : 1,
    pointer,
    keyboard,
    scroll,
    rng: seed === undefined ? Math.random : seeded(seed),
  };
}

/** Somewhere in the inner half of a target, since nobody hits the exact middle every time. */
export function landingIn({ x, y, width = 0, height = 0 }: Box, rng: () => number): Point {
  const off = (size: number, most: number) => (size > 10 ? bell(rng) * Math.min(size * 0.27, most) : 0);
  return { x: Math.max(1, tenth(x + off(width, 26))), y: Math.max(1, tenth(y + off(height, 16))) };
}

/**
 * The way to a target: a Bezier curve with a bow, as long as Fitts's law says, starting and ending slowly, with a
 * tremble on the way and sometimes a little too far at the end. The last point is where it lands.
 */
export function planMousePath(
  from: Point,
  target: Box,
  { rng, speed }: Pace,
): (Point & { delayMs: number })[] {
  const landing = landingIn(target, rng);
  const [dx, dy] = [landing.x - from.x, landing.y - from.y];
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return [{ ...landing, delayMs: Math.max(6, Math.round(between(rng, 8, 18) / speed)) }];

  const size = Math.max(12, Math.min(target.width ?? 28, target.height ?? 28));
  const wantedMs =
    distance < 18 ? between(rng, 45, 105) : 105 + 125 * Math.log2(distance / size + 1) + bell(rng) * 55;
  const totalMs = clamp(wantedMs, 40, 920) / speed;
  const steps = clamp(Math.round(totalMs / 14), 8, 48);

  const bow = Math.min(distance * 0.26, 95);
  const side = rng() < 0.5 ? -1 : 1;
  const early = side * between(rng, Math.max(6, bow * 0.35), Math.max(12, bow));
  const late = side * between(rng, bow * 0.15, Math.max(8, bow * 0.72));
  const beyond = distance > 180 && rng() < 0.35 ? between(rng, 3, 9) : 0;
  const [t1, t2] = [between(rng, 0.24, 0.4), between(rng, 0.65, 0.86)];
  /** One axis of the curve. `across` and `along` say how far the axis leans to the side and ahead. */
  const curve = (start: number, delta: number, across: number, along: number) => {
    const [c1, c2] = [
      start + delta * t1 + across * early,
      start + delta * t2 + across * late + along * beyond,
    ];
    return (s: number) =>
      (1 - s) ** 3 * start + 3 * (1 - s) ** 2 * s * c1 + 3 * (1 - s) * s ** 2 * c2 + s ** 3 * (start + delta);
  };
  const xAt = curve(from.x, dx, -dy / distance, dx / distance);
  const yAt = curve(from.y, dy, dx / distance, dy / distance);
  return Array.from({ length: steps }, (_, i) => {
    const u = (i + 1) / steps;
    // Minimum jerk: 10u^3 - 15u^4 + 6u^5.
    const s = u ** 3 * (10 + u * (6 * u - 15));
    const tremble = i + 1 < steps ? Math.sin(Math.PI * u) * Math.min(1.6, 0.45 + distance * 0.002) : 0;
    const at = (axis: (s: number) => number) => Math.max(0, tenth(axis(s) + bell(rng) * tremble));
    const delayMs = Math.max(4, Math.round((totalMs / steps) * between(rng, 0.72, 1.32)));
    return { x: at(xAt), y: at(yAt), delayMs };
  });
}

/** A flick of the wheel that runs out. The ticks add up to exactly the distance asked for. */
export function planScrollTicks(deltaY: number, { rng, speed }: Pace): { deltaY: number; delayMs: number }[] {
  const total = Math.abs(Math.round(deltaY));
  const count = clamp(Math.round(total / 55) + 4, 5, 16);
  const weights = Array.from({ length: count }, (_, i) =>
    Math.max(0.15, Math.sin(Math.PI * ((i + 0.5) / count) ** 0.72) * between(rng, 0.82, 1.18)),
  );
  const sum = weights.reduce((a, b) => a + b, 0);
  let [weighed, done] = [0, 0];
  return weights.flatMap((weight, i) => {
    weighed += weight;
    const step = Math.round((total * weighed) / sum) - done;
    done += step;
    const slack = i / (count - 1);
    const delayMs = Math.max(6, Math.round(between(rng, 14 + slack * 10, 28 + slack * 18) / speed));
    return step ? [{ deltaY: Math.sign(deltaY) * step, delayMs }] : [];
  });
}

/** How long a key is held, the way to the next one, and how much earlier and later Shift is down. */
export function planKeystroke(char: string, before: string | undefined, { rng, speed }: Pace) {
  const paced = (ms: number, min: number) => Math.max(min, Math.round(ms / speed));
  let far = 1;
  if (before?.toLowerCase() === char.toLowerCase()) far = 0.76;
  else if (/[ .,!?;:@/\-_()[\]{}]/.test(char)) far = between(rng, 1.18, 1.52);
  else if (/\d/.test(char)) far = between(rng, 1.1, 1.38);
  const hesitation = rng() < 0.08 ? between(rng, 55, 145) : 0;
  return {
    holdMs: paced(clamp(68 + bell(rng) * 38, 32, 125), 14),
    flightMs: paced(clamp((78 + bell(rng) * 52) * far + hesitation, 28, 260), 12),
    shiftLeadMs: paced(between(rng, 16, 42), 6),
    shiftTrailMs: paced(between(rng, 14, 38), 6),
  };
}

/** What the browser itself carries, once a page has let it: files, links, `draggable` elements. */
interface Cargo {
  readonly data: object;
}
export interface Drag {
  /** The browser stops there and says so instead of carrying it with the mouse of the machine. */
  readonly onCarried: (listener: (cargo: Cargo) => void) => () => void;
  /** It is held for a moment first, unless it is drawn on. */
  readonly isHeld: boolean;
  /** Where to, asked once it has been lifted: pages make room then. */
  readonly to: () => Promise<Box>;
}

export class Hand {
  /** Of the keys that are down. */
  #modifiers = 0;

  constructor(
    private readonly send: Send,
    private readonly pointer: Pointer,
    private readonly pace: Pace | null,
    /** Throws when somebody else took over. Asked before everything a page could notice. */
    private readonly check: () => void,
    /** Each key is looked at before it goes, so it waits for the one before it. */
    private readonly isCareful = false,
  ) {}

  get isHumanTyping(): boolean {
    return this.pace?.keyboard === true;
  }
  get isHumanPointing(): boolean {
    return this.pace?.pointer === true;
  }

  #mouse(type: string, more: object = {}): Promise<unknown> {
    const { x = 0, y = 0 } = this.pointer.at ?? {};
    const held = this.#modifiers ? { modifiers: this.#modifiers } : undefined;
    const params = { type, x, y, buttons: 0, pointerType: "mouse", ...held, ...more };
    return this.send("Input.dispatchMouseEvent", params);
  }
  #moveTo = async ({ x, y }: Point): Promise<void> => {
    this.check();
    this.pointer.at = { x, y };
    await this.#mouse("mouseMoved");
  };

  async point(target: Box, move = this.#moveTo): Promise<void> {
    const { pace } = this;
    if (!pace?.pointer)
      return move({ x: Math.max(0, Math.round(target.x)), y: Math.max(0, Math.round(target.y)) });
    if (!this.pointer.at) {
      // A plausible resting place, away from the corner and from the target.
      const x = target.x > 480 ? between(pace.rng, 160, 420) : between(pace.rng, 480, 860);
      const y = target.y > 320 ? between(pace.rng, 110, 260) : between(pace.rng, 280, 460);
      await move({ x: Math.round(x), y: Math.round(y) });
    }
    for (const { delayMs, ...at } of planMousePath(this.pointer.at ?? target, target, pace)) {
      await pause(delayMs);
      await move(at);
    }
  }

  /** Stays on the target for a moment, as somebody does who reads a tooltip or is about to click. */
  async dwell(minMs = 45, maxMs = 135): Promise<void> {
    const { pace } = this;
    if (pace?.pointer) await pause(Math.max(10, between(pace.rng, minMs, maxMs) / pace.speed));
  }

  /** Clicks where the pointer is. */
  async click(button: keyof typeof BUTTONS = "left", count = 1): Promise<void> {
    const { x, y } = this.pointer.at ?? { x: 0, y: 0 };
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      this.check();
      const at = { x: Math.round(x), y: Math.round(y), button, clickCount };
      const pressed = this.#mouse("mousePressed", { ...at, buttons: BUTTONS[button], force: 0.5 });
      if (this.isHumanPointing) {
        await pressed;
        await this.dwell(44, 118);
      }
      // Chrome takes input in the order it was sent.
      await Promise.all([pressed, this.#mouse("mouseReleased", { ...at, force: 0 })]);
      if (clickCount < count) await this.dwell(50, 110);
    }
  }

  /** Holds keys down while `act` runs. They come up again whatever happens. */
  async holding<T>(names: readonly KeyModifier[] | readonly HeldKey[], act: () => Promise<T>): Promise<T> {
    const keys = names.flatMap((one) => (typeof one === "string" ? heldKeys([one]) : [one]));
    const down: HeldKey[] = [];
    const send = (type: string, { name }: HeldKey) => {
      const { key, code, keyCode } = resolveKeyDescriptor(name);
      const params = { type, key, code, windowsVirtualKeyCode: keyCode, modifiers: this.#modifiers };
      return this.send("Input.dispatchKeyEvent", params);
    };
    try {
      for (const key of keys) {
        this.check();
        this.#modifiers |= key.bit;
        down.unshift(key);
        await send("rawKeyDown", key);
      }
      return await act();
    } finally {
      for (const key of down) {
        this.#modifiers &= ~key.bit;
        await send("keyUp", key).catch(ignored("hand: held key"));
      }
    }
  }

  /** Drags what is under the pointer. If that is cut short it is put back, so that nothing stays in the hand. */
  async drag({ onCarried, isHeld, to }: Drag): Promise<void> {
    const start = this.pointer.at ?? { x: 0, y: 0 };
    let cargo: Cargo | undefined;
    let isOver = false;
    const carry = (type: string) => {
      const { x, y } = this.pointer.at ?? start;
      return this.send("Input.dispatchDragEvent", { type, x, y, data: cargo?.data });
    };
    const move = async (at: Point) => {
      this.check();
      this.pointer.at = at;
      if (!cargo) return void (await this.#mouse("mouseMoved", LEFT));
      if (!isOver) await carry("dragEnter");
      isOver = true;
      await carry("dragOver");
    };
    const offCarried = onCarried((carried) => {
      cargo = carried;
    });
    this.check();
    try {
      await this.send("Input.setInterceptDrags", { enabled: true });
      await this.#mouse("mousePressed", { ...LEFT, clickCount: 1 });
      let isDone = false;
      try {
        if (isHeld) await pause(GRAB_MS);
        const target = await to();
        const [dx, dy] = [target.x - start.x, target.y - start.y];
        const distance = Math.hypot(dx, dy) || 1;
        const along = (px: number) => ({
          x: start.x + (dx / distance) * px,
          y: start.y + (dy / distance) * px,
        });
        for (const px of LIFT_PX) if (px < distance) await move(along(px));
        const box = isHeld ? await to() : target;
        if (this.isHumanPointing) await this.point(box, move);
        else {
          const from = this.pointer.at ?? start;
          const count = clamp(Math.ceil(Math.hypot(box.x - from.x, box.y - from.y) / DRAG_STEP_PX), 5, 25);
          for (let i = 1; i <= count; i++) {
            const part = i / count;
            await move({
              x: tenth(from.x + (box.x - from.x) * part),
              y: tenth(from.y + (box.y - from.y) * part),
            });
          }
        }
        // A list that is still making room does not look, and Chrome tells it again and again where the mouse is.
        for (let i = 0; i < (isHeld ? ARRIVE_TIMES : 1); i++) {
          await move(this.pointer.at ?? box);
          if (isHeld) await pause(ARRIVE_MS);
        }
        this.check();
        isDone = true;
      } finally {
        if (cargo) await carry(isDone ? "drop" : "dragCancel");
        else {
          if (!isDone) this.pointer.at = start;
          if (!isDone) await this.#mouse("mouseMoved", LEFT);
          await this.#mouse("mouseReleased", { button: "left", clickCount: 1, force: 0 });
        }
      }
    } finally {
      offCarried();
      await this.send("Input.setInterceptDrags", { enabled: false }).catch(ignored("hand: drags"));
    }
  }

  /** Turns the wheel once, where the pointer is. */
  async turn(deltaX: number, deltaY: number): Promise<void> {
    this.check();
    await this.#mouse("mouseWheel", { deltaX, deltaY });
  }

  /** Turns the wheel over a box, or wherever the pointer is. */
  async wheel(deltaY: number, pace: Pace, over?: Box): Promise<void> {
    if (over || !this.pointer.at) await this.point(over ?? { x: 520, y: 310 });
    for (const tick of planScrollTicks(deltaY, pace)) {
      this.check();
      await this.#mouse("mouseWheel", { deltaX: 0, deltaY: tick.deltaY });
      await pause(tick.delayMs);
    }
  }

  /** Presses a key, or several together such as `Control+a`. */
  async chord(chord: string): Promise<void> {
    const read = readChord(chord);
    if (!read)
      throw new ActionRefusalError(
        "unknown_key",
        `There is no key ${JSON.stringify(chord)}. There are single characters, ${KEY_NAMES.join(", ")}, and Alt, Control, ControlOrMeta, Meta or Shift held with one, as in Control+a`,
      );
    await this.holding(read.held, () => this.press(read.key, undefined, read.command));
  }

  /** Presses one key, with Shift when it takes one. Returns how long a person takes to the next. */
  async press(rawKey: string, before?: string, command?: string): Promise<number> {
    const plan = this.pace?.keyboard ? planKeystroke(rawKey, before, this.pace) : undefined;
    const wait = async (ms: number | undefined) => (ms === undefined ? undefined : pause(ms));
    const {
      key,
      code,
      keyCode,
      shift,
      text: ownText,
      unmodifiedText = ownText,
      insertTextOnly,
    } = resolveKeyDescriptor(rawKey);
    const isShifted = (this.#modifiers & CDP_MODIFIER_SHIFT) !== 0;
    // With any other key held it is a shortcut and writes nothing.
    const text = this.#modifiers & ~CDP_MODIFIER_SHIFT ? undefined : ownText;
    const send = (type: string, params: object) => this.send("Input.dispatchKeyEvent", { type, ...params });
    this.check();
    if (insertTextOnly && text) {
      await wait(plan?.holdMs);
      await this.send("Input.insertText", { text });
      return plan?.flightMs ?? 0;
    }
    const modifiers = this.#modifiers | (shift ? CDP_MODIFIER_SHIFT : 0);
    const pressed = { key, code, windowsVirtualKeyCode: keyCode, modifiers };
    const takesShift = shift && key !== "Shift" && !isShifted;
    if (takesShift) {
      await send("rawKeyDown", { ...SHIFT, modifiers });
      await wait(plan?.shiftLeadMs);
    }
    try {
      const down = send(text ? "keyDown" : "rawKeyDown", {
        ...pressed,
        ...(text ? { text, unmodifiedText } : {}),
        ...(command ? { commands: [command] } : {}),
      });
      if (plan || this.isCareful) {
        await down;
        await wait(plan?.holdMs);
      }
      await Promise.all([down, send("keyUp", pressed)]);
    } finally {
      if (takesShift) {
        await wait(plan?.shiftTrailMs);
        await send("keyUp", { ...SHIFT, modifiers: this.#modifiers }).catch(ignored("hand: Shift"));
      }
    }
    return plan?.flightMs ?? 0;
  }

  async paste(text: string): Promise<void> {
    this.check();
    await this.send("Input.insertText", { text });
  }

  /** Types key by key if a person is to be seen, the text is short or it is to go slowly. Otherwise pastes it. */
  async type(text: string, delayMs = 0): Promise<void> {
    if (!this.isHumanTyping && !delayMs && text.length > MAX_TYPED) return this.paste(text);
    let before: string | undefined;
    let gapMs = 0;
    for (const char of text) {
      if (gapMs) await pause(gapMs);
      gapMs = Math.max(delayMs, await this.press(char, before));
      before = char;
    }
  }
}
