// SPDX-License-Identifier: Apache-2.0
import type { HumanizeOptions } from "@belljar/contracts";
import { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "@belljar/engine";
import type { CdpSessionBridge } from "../cdp-bridge.ts";

export interface PointerState {
  x: number;
  y: number;
  initialized: boolean;
}

export interface ResolvedHumanizeConfig {
  readonly speed: number;
  readonly pointer: boolean;
  readonly keyboard: boolean;
  readonly scroll: boolean;
  readonly rng: () => number;
}

export interface MouseTargetBox {
  readonly cx: number;
  readonly cy: number;
  readonly width?: number;
  readonly height?: number;
}

export interface MousePathPoint {
  readonly x: number;
  readonly y: number;
  readonly delayMs: number;
}

export interface ScrollTick {
  readonly deltaY: number;
  readonly delayMs: number;
}

export interface KeystrokeTiming {
  readonly holdMs: number;
  readonly flightMs: number;
  readonly shiftLeadMs: number;
  readonly shiftTrailMs: number;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createPointerState(): PointerState {
  return { x: 0, y: 0, initialized: false };
}

export function resolveHumanizeConfig(
  sessionDefault: boolean | HumanizeOptions | undefined,
  stepOverride?: boolean | HumanizeOptions,
): ResolvedHumanizeConfig | null {
  const effective = stepOverride !== undefined ? stepOverride : sessionDefault;
  if (!effective) return null;
  const opts: HumanizeOptions = effective === true ? {} : effective;
  const rawSpeed = opts.speed ?? 1;
  const speed = Number.isFinite(rawSpeed) ? Math.max(0.25, Math.min(4, rawSpeed)) : 1;
  const rng = opts.seed !== undefined ? createMulberry32(Math.floor(opts.seed)) : Math.random;
  return {
    speed,
    pointer: opts.pointer ?? true,
    keyboard: opts.keyboard ?? true,
    scroll: opts.scroll ?? true,
    rng,
  };
}

/** Approximate normal distribution in [-1, 1] using Irwin-Hall sum of 4 uniforms. */
function bellSample(rng: () => number): number {
  return (rng() + rng() + rng() + rng() - 2) * 0.5;
}

function randRange(rng: () => number, min: number, max: number): number {
  return min + rng() * (max - min);
}

function sleep(ms: number): Promise<void> {
  const rounded = Math.max(1, Math.round(ms));
  return new Promise((resolve) => setTimeout(resolve, rounded));
}

function initialPointerOrigin(rng: () => number, target: MouseTargetBox): { x: number; y: number } {
  // Start from a plausible resting spot away from (0, 0) and away from the exact target.
  const baseX = target.cx > 480 ? randRange(rng, 160, 420) : randRange(rng, 480, 860);
  const baseY = target.cy > 320 ? randRange(rng, 110, 260) : randRange(rng, 280, 460);
  return { x: Math.round(baseX), y: Math.round(baseY) };
}

/** Samples a landing point inside the inner 55% of the target box so clicks avoid dead-center pixel signatures. */
export function sampleTargetPoint(target: MouseTargetBox, rng: () => number): { x: number; y: number } {
  const w = target.width ?? 0;
  const h = target.height ?? 0;
  const offsetX = w > 10 ? bellSample(rng) * Math.min(w * 0.27, 26) : 0;
  const offsetY = h > 10 ? bellSample(rng) * Math.min(h * 0.27, 16) : 0;
  return {
    x: Math.max(1, Math.round((target.cx + offsetX) * 10) / 10),
    y: Math.max(1, Math.round((target.cy + offsetY) * 10) / 10),
  };
}

/**
 * Generates a curved cubic Bezier pointer trajectory with Fitts's Law duration, minimum-jerk
 * bell-shaped velocity (accelerate -> cruise -> decelerate), optional slight overshoot on long
 * distances, and tapered physiological micro-jitter.
 */
export function planMousePath(
  from: { readonly x: number; readonly y: number },
  target: MouseTargetBox,
  config: ResolvedHumanizeConfig,
): {
  readonly points: readonly MousePathPoint[];
  readonly landing: { readonly x: number; readonly y: number };
} {
  const { rng, speed } = config;
  const landing = sampleTargetPoint(target, rng);
  const dx = landing.x - from.x;
  const dy = landing.y - from.y;
  const distance = Math.hypot(dx, dy);

  if (distance < 2) {
    return {
      points: [
        { x: landing.x, y: landing.y, delayMs: Math.max(6, Math.round(randRange(rng, 8, 18) / speed)) },
      ],
      landing,
    };
  }

  const targetSize = Math.max(12, Math.min(target.width ?? 28, target.height ?? 28));
  const indexOfDifficulty = Math.log2(distance / targetSize + 1);
  const rawDurationMs =
    distance < 18 ? randRange(rng, 45, 105) : 105 + 125 * indexOfDifficulty + bellSample(rng) * 55;
  const totalDurationMs = Math.max(40, Math.min(920, rawDurationMs)) / speed;
  const stepCount = Math.max(8, Math.min(48, Math.round(totalDurationMs / 14)));

  // Unit perpendicular vector for natural wrist/arm arc curvature.
  const nx = -dy / distance;
  const ny = dx / distance;
  const arcSign = rng() < 0.5 ? -1 : 1;
  const maxBow = Math.min(distance * 0.26, 95);
  const bow1 = arcSign * randRange(rng, Math.max(6, maxBow * 0.35), Math.max(12, maxBow));
  const bow2 = arcSign * randRange(rng, maxBow * 0.15, Math.max(8, maxBow * 0.72));

  // Optional slight overshoot on longer sweeps that settles back onto the target.
  const overshoot = distance > 180 && rng() < 0.35 ? randRange(rng, 3, 9) : 0;
  const ux = dx / distance;
  const uy = dy / distance;

  const t1 = randRange(rng, 0.24, 0.4);
  const t2 = randRange(rng, 0.65, 0.86);
  const p0x = from.x;
  const p0y = from.y;
  const p1x = from.x + dx * t1 + nx * bow1;
  const p1y = from.y + dy * t1 + ny * bow1;
  const p2x = from.x + dx * t2 + nx * bow2 + ux * overshoot;
  const p2y = from.y + dy * t2 + ny * bow2 + uy * overshoot;
  const p3x = landing.x;
  const p3y = landing.y;

  const baseStepDelay = totalDurationMs / stepCount;
  const points: MousePathPoint[] = [];

  for (let i = 1; i <= stepCount; i++) {
    const u = i / stepCount;
    // Minimum-jerk progress s(u) = 10u^3 - 15u^4 + 6u^5 produces smooth human acceleration & deceleration.
    const u2 = u * u;
    const u3 = u2 * u;
    const s = u3 * (10 + u * (-15 + 6 * u));
    const inv = 1 - s;
    const inv2 = inv * inv;
    const inv3 = inv2 * inv;
    const s2 = s * s;
    const s3 = s2 * s;

    let x = inv3 * p0x + 3 * inv2 * s * p1x + 3 * inv * s2 * p2x + s3 * p3x;
    let y = inv3 * p0y + 3 * inv2 * s * p1y + 3 * inv * s2 * p2y + s3 * p3y;

    if (i < stepCount) {
      const jitterScale = Math.sin(Math.PI * u) * Math.min(1.6, 0.45 + distance * 0.002);
      x += bellSample(rng) * jitterScale;
      y += bellSample(rng) * jitterScale;
    } else {
      x = landing.x;
      y = landing.y;
    }

    const jitteredDelay = Math.max(4, Math.round(baseStepDelay * randRange(rng, 0.72, 1.32)));
    points.push({
      x: Math.max(0, Math.round(x * 10) / 10),
      y: Math.max(0, Math.round(y * 10) / 10),
      delayMs: jitteredDelay,
    });
  }

  return { points, landing };
}

/**
 * Generates a realistic wheel-scroll momentum sequence (ramp-up -> cruise -> decay) whose ticks
 * sum to `totalDeltaY`.
 */
export function planScrollTicks(totalDeltaY: number, config: ResolvedHumanizeConfig): readonly ScrollTick[] {
  const { rng, speed } = config;
  const roundedTotal = Math.round(totalDeltaY);
  if (roundedTotal === 0) return [];
  const absTotal = Math.abs(roundedTotal);
  const sign = roundedTotal < 0 ? -1 : 1;
  const tickCount = Math.max(5, Math.min(16, Math.round(absTotal / 55) + 4));

  const weights: number[] = [];
  let weightSum = 0;
  for (let i = 0; i < tickCount; i++) {
    const phase = (i + 0.5) / tickCount;
    // Skewed impulse-and-decay curve: quick initial flick followed by inertial coasting.
    const envelope = Math.sin(Math.PI * phase ** 0.72);
    const w = Math.max(0.15, envelope * randRange(rng, 0.82, 1.18));
    weights.push(w);
    weightSum += w;
  }

  const ticks: ScrollTick[] = [];
  let accumulated = 0;
  for (let i = 0; i < tickCount; i++) {
    const isLast = i === tickCount - 1;
    const rawStep = isLast
      ? absTotal - accumulated
      : Math.max(1, Math.round((absTotal * (weights[i] ?? 1)) / weightSum));
    const clamped = isLast ? absTotal - accumulated : Math.min(rawStep, Math.max(0, absTotal - accumulated));
    accumulated += clamped;
    const phase = i / Math.max(1, tickCount - 1);
    // Slightly wider gaps as wheel momentum decays.
    const delayMs = Math.max(6, Math.round(randRange(rng, 14 + phase * 10, 28 + phase * 18) / speed));
    if (clamped !== 0) {
      ticks.push({ deltaY: sign * clamped, delayMs });
    }
  }
  return ticks;
}

/** Plans realistic keystroke hold (keydown->keyup), inter-key flight, and Shift overlap timing. */
export function planKeystrokeTiming(
  char: string,
  prevChar: string | undefined,
  config: ResolvedHumanizeConfig,
): KeystrokeTiming {
  const { rng, speed } = config;
  const holdBase = 68 + bellSample(rng) * 38;
  const holdMs = Math.max(14, Math.round(Math.max(32, Math.min(125, holdBase)) / speed));

  let flightMultiplier = 1;
  if (prevChar !== undefined && prevChar.toLowerCase() === char.toLowerCase()) {
    flightMultiplier = 0.76;
  } else if (char === " " || /[.,!?;:@/\-_()[\]{}]/.test(char)) {
    flightMultiplier = randRange(rng, 1.18, 1.52);
  } else if (/[0-9]/.test(char)) {
    flightMultiplier = randRange(rng, 1.1, 1.38);
  }
  let flightBase = (78 + bellSample(rng) * 52) * flightMultiplier;
  if (rng() < 0.08) {
    flightBase += randRange(rng, 55, 145);
  }
  const flightMs = Math.max(12, Math.round(Math.max(28, Math.min(260, flightBase)) / speed));
  const shiftLeadMs = Math.max(6, Math.round(randRange(rng, 16, 42) / speed));
  const shiftTrailMs = Math.max(6, Math.round(randRange(rng, 14, 38) / speed));
  return { holdMs, flightMs, shiftLeadMs, shiftTrailMs };
}

export async function humanizedMoveMouse(
  bridge: CdpSessionBridge,
  pointer: PointerState,
  target: MouseTargetBox,
  config: ResolvedHumanizeConfig,
  checkInterference?: () => void,
): Promise<{ readonly x: number; readonly y: number }> {
  const moveTo = async ({ x, y }: { x: number; y: number }) => {
    await bridge.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      buttons: 0,
      pointerType: "mouse",
    });
    pointer.x = x;
    pointer.y = y;
  };
  if (!pointer.initialized) {
    pointer.initialized = true;
    await moveTo(initialPointerOrigin(config.rng, target));
  }

  const { points, landing } = planMousePath({ x: pointer.x, y: pointer.y }, target, config);
  for (const pt of points) {
    checkInterference?.();
    await sleep(pt.delayMs);
    await moveTo(pt);
  }
  return landing;
}

export async function humanizedHover(
  bridge: CdpSessionBridge,
  pointer: PointerState,
  target: MouseTargetBox,
  config: ResolvedHumanizeConfig,
  checkInterference?: () => void,
): Promise<void> {
  await humanizedMoveMouse(bridge, pointer, target, config, checkInterference);
  const dwellMs = Math.max(12, Math.round(randRange(config.rng, 45, 135) / config.speed));
  await sleep(dwellMs);
}

export async function humanizedClick(
  bridge: CdpSessionBridge,
  pointer: PointerState,
  target: MouseTargetBox,
  config: ResolvedHumanizeConfig,
  checkInterference?: () => void,
  beforePress?: (x: number, y: number) => Promise<void>,
): Promise<void> {
  const pos = await humanizedMoveMouse(bridge, pointer, target, config, checkInterference);
  const preClickDwell = Math.max(10, Math.round(randRange(config.rng, 26, 88) / config.speed));
  await sleep(preClickDwell);

  const x = Math.round(pos.x);
  const y = Math.round(pos.y);
  await beforePress?.(x, y);
  checkInterference?.();
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
    force: 0.5,
    pointerType: "mouse",
  });
  const holdMs = Math.max(16, Math.round(randRange(config.rng, 44, 118) / config.speed));
  await sleep(holdMs);
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
    force: 0,
    pointerType: "mouse",
  });
  pointer.x = x;
  pointer.y = y;
}

export async function humanizedWheelScroll(
  bridge: CdpSessionBridge,
  pointer: PointerState,
  totalDeltaY: number,
  config: ResolvedHumanizeConfig,
  target?: MouseTargetBox,
  checkInterference?: () => void,
): Promise<void> {
  if (target) {
    await humanizedMoveMouse(bridge, pointer, target, config, checkInterference);
  } else if (!pointer.initialized) {
    pointer.x = Math.round(randRange(config.rng, 320, 720));
    pointer.y = Math.round(randRange(config.rng, 200, 420));
    pointer.initialized = true;
    await bridge.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: pointer.x,
      y: pointer.y,
      buttons: 0,
      pointerType: "mouse",
    });
  }

  const ticks = planScrollTicks(totalDeltaY, config);
  const x = Math.round(pointer.x);
  const y = Math.round(pointer.y);
  for (const tick of ticks) {
    checkInterference?.();
    await bridge.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: 0,
      deltaY: tick.deltaY,
      pointerType: "mouse",
    });
    await sleep(tick.delayMs);
  }
}

export async function humanizedDispatchKey(
  bridge: CdpSessionBridge,
  rawKey: string,
  config: ResolvedHumanizeConfig,
  prevChar?: string,
): Promise<KeystrokeTiming> {
  const timing = planKeystrokeTiming(rawKey, prevChar, config);
  await dispatchKey(bridge, rawKey, timing);
  return timing;
}

const SHIFT = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 } as const;

/** One key press over CDP, Shift-wrapped when needed; `timing` adds human hold and Shift lead/trail pauses. */
export async function dispatchKey(
  bridge: CdpSessionBridge,
  rawKey: string,
  timing?: KeystrokeTiming,
): Promise<void> {
  const pause = (ms: number | undefined) => (timing ? sleep(ms ?? 0) : undefined);
  const desc = resolveKeyDescriptor(rawKey);
  if (desc.insertTextOnly && desc.text) {
    await pause(timing?.holdMs);
    await bridge.send("Input.insertText", { text: desc.text });
    return;
  }
  const modifiers = desc.shift ? CDP_MODIFIER_SHIFT : 0;
  const wrapShift = desc.shift && desc.key !== "Shift";
  const key = { key: desc.key, code: desc.code, windowsVirtualKeyCode: desc.keyCode, modifiers };
  if (wrapShift) {
    await bridge.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      ...SHIFT,
      modifiers: CDP_MODIFIER_SHIFT,
    });
    await pause(timing?.shiftLeadMs);
  }
  let pressed = false;
  try {
    await bridge.send("Input.dispatchKeyEvent", {
      type: desc.text ? "keyDown" : "rawKeyDown",
      ...key,
      ...(desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {}),
    });
    await pause(timing?.holdMs);
    await bridge.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    pressed = true;
  } finally {
    if (wrapShift) {
      const release = (async () => {
        await pause(timing?.shiftTrailMs);
        await bridge.send("Input.dispatchKeyEvent", { type: "keyUp", ...SHIFT, modifiers: 0 });
      })();
      // A failed key press is the error to surface; its Shift release is best effort.
      await (pressed ? release : release.catch(() => {}));
    }
  }
}

export const sleepHumanFlight = sleep;
