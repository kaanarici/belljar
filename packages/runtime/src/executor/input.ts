// SPDX-License-Identifier: Apache-2.0
// The steps that touch the page. Each makes sure of its target first, and sends nothing if anybody else took over.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, ignored, SecretVaultError } from "@belljar/contracts";
import { heldKeys, type QuietBrowserControl, readChord } from "@belljar/engine";

import { pause } from "../waiting.ts";
import { type Box, Hand, type Pace, type Pointer, type Send } from "./hand.ts";
import { isHeard } from "./listeners.ts";
import {
  type Aim,
  type Before,
  DEFAULT_TIMEOUT_MS,
  type Field,
  makeReady,
  type Needs,
  observe,
  Place,
  type Ready,
} from "./place.ts";
import type { Sent } from "./settlement.ts";

const MAX_UPLOAD_FILES = 20;
const SCROLL_CHECK_MS = 35;
const FILE_CHECK_MS = 20;
const FRAME_RETRY_MS = 20;
const FRAME_DRAWN_MS = 1_000;
const REACH_TIMES = 3;
/** What a drag needs of what it takes hold of. */
const GRIP: Needs = { stays: true, presses: 1 };

export type InputStep = Extract<
  Contracts.ActionStep,
  { op: "click" | "drag" | "hover" | "upload" | "fill" | "type" | "press" | "select" | "scroll" }
>;
type Refusable = { ok: boolean; reason?: Contracts.ActionRefusalReason; detail?: string };

export interface InputContext {
  readonly control: QuietBrowserControl;
  readonly aim: Aim;
  /** Where a drag is to end. */
  readonly drop?: Drop;
  readonly pace: Pace | null;
  readonly pointer: Pointer;
  readonly vault?: Contracts.SecretResolver;
  readonly principalId?: string;
  readonly uploadRoots?: readonly string[];
  /** Throws when somebody else took over. */
  readonly check: () => void;
  /** Lets the caller write the step down before it happens. `recheck` finds the target again. */
  readonly guard: (recheck?: () => Promise<void>) => Promise<void>;
  /** Set if the caller has to know before the page may notice anything. */
  readonly beforeEffect?: unknown;
  /** From here on the page may notice. */
  readonly begin: () => Promise<void>;
}

/** Sends one step's input, and returns what is needed to find out what it did. */
export async function sendInput(step: InputStep, on: InputContext): Promise<Sent> {
  const { control, aim, pace } = on;
  const { place, target, snapshotId } = aim;
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = step;
  const call = <T>(op: string, args: object = {}) => place.call<T>(op, { target, snapshotId, ...args });
  const secret = "secret" in step ? step.secret : undefined;
  const hand = new Hand(
    secret === undefined ? sender(control) : secretSender(on, secret),
    on.pointer,
    pace,
    on.check,
    secret !== undefined,
  );

  /** For a step that names no element. */
  const watch = async (more?: { isFocus?: boolean; isPressed?: boolean }): Promise<Ready> => {
    const before = await observe(aim, more);
    await on.guard();
    return { before, rerenderSurvived: false, box: aim.point ?? { x: 0, y: 0 } };
  };
  /** With nobody to tell and nothing to look at first, what comes next happens in the same call. */
  const isDirect =
    on.beforeEffect === undefined &&
    secret === undefined &&
    place.frameIndex === undefined &&
    !hand.isHumanPointing;
  const ready = async (needs: Needs = {}): Promise<Ready> => {
    if (aim.point) return watch({ isPressed: needs.isEnabled !== false });
    if (target === undefined)
      throw new ActionRefusalError("target_not_found", `${step.op} step missing valid target`);
    if (needs.also && isDirect) {
      const beforeTry = async () => {
        on.check();
        await on.begin();
      };
      return makeReady(aim, { ...needs, timeoutMs, beforeTry });
    }
    const { also: _, ...rest } = needs;
    let found = await makeReady(aim, { ...rest, timeoutMs });
    await on.guard(async () => {
      found = await makeReady(aim, { ...rest, timeoutMs: 0 });
    });
    return found;
  };
  /** Without `humanize` the press lands in the middle, where the page expects it. */
  const click = async (...how: Parameters<Hand["click"]>) => {
    const { x, y } = on.pointer.at ?? { x: 0, y: 0 };
    if (hand.isHumanPointing) await place.call("aimPress", { x: x - place.offset.x, y: y - place.offset.y });
    await hand.click(...how);
  };
  const gone = () => new ActionRefusalError("node_detached", `${step.op} target disappeared: ${target}`);

  switch (step.op) {
    case "hover": {
      const { box, ...found } = await ready({ isEnabled: false });
      await on.begin();
      await hand.point(box);
      await hand.dwell();
      return found;
    }
    case "click": {
      const { button, count = 1, modifiers = [] } = step;
      const { box, before, rerenderSurvived } = await ready({ presses: count });
      await hand.point(box);
      // Until Chrome has drawn a frame of another site for the first time, what is meant for it lands on the page around it.
      const isLate = async () => place.frameIndex !== undefined && !(await call<boolean>("isPointedAt"));
      for (const deadline = Date.now() + FRAME_DRAWN_MS; Date.now() < deadline && (await isLate()); ) {
        await pause(FRAME_RETRY_MS);
        await hand.point(box);
      }
      const isNative = before.targetHasNativeAction && button !== "right";
      // Someone who expects something waits for that anyway.
      const mayAct = before.targetHasInlineHandler || isNative || step.expect;
      const isAsked = !mayAct && place.frameIndex === undefined;
      const kind = button === "right" ? "right_click" : "click";
      const { isHeard: heard, frameId } = isAsked ? await isHeard(control, kind, box) : {};
      await hand.dwell(26, 88);
      await on.begin();
      await hand.holding(modifiers, () => click(button, count));
      const [{ name: apart } = {}] = heldKeys(["ControlOrMeta"]);
      const isApart =
        button === "middle" || heldKeys(modifiers).some(({ name }) => name === apart || name === "Shift");
      const opensTab = before.targetIsAnchorLink && isApart;
      const sent = { before, rerenderSurvived, isUnheard: heard === false, opensTab, frameId, point: box };
      return { ...sent, endedAtMs: Date.now() };
    }
    case "drag":
      return drag(on, hand, await ready(GRIP));
    case "press": {
      // Refused before the page notices anything.
      const { held, key, command } = readChord(step.key);
      const { before, rerenderSurvived, done } =
        target === undefined
          ? await watch({ isFocus: true })
          : await ready({ isUncovered: false, also: "focus" });
      if (target !== undefined && !done) await call("focus");
      if (!done) await on.begin();
      await hand.holding(held, () => hand.press(key, undefined, command));
      return { before, rerenderSurvived, endedAtMs: Date.now() };
    }
    case "fill":
    case "type": {
      const text =
        secret === undefined
          ? ((step.op === "fill" ? step.value : step.text) ?? "")
          : await reveal(on, secret);
      const isFocus = step.op === "type" && target === undefined;
      const notAField =
        step.op === "fill" && target !== undefined ? await call<string | undefined>("notAField") : undefined;
      if (notAField) throw new ActionRefusalError("not_a_text_field", notAField);
      // Chrome gives keys to whatever has the focus, and the page around a frame can take that away from it. So
      // there a secret is written by our own code in the frame and never travels as keys.
      const isTyped = secret === undefined || place.frameIndex === undefined;
      const isClicked = isTyped && hand.isHumanPointing && !isFocus;
      const { box, before, rerenderSurvived, done } = isFocus
        ? await watch({ isFocus })
        : await ready({ presses: Number(isClicked), also: step.op === "fill" ? "prepare" : undefined });
      const sent = { before, rerenderSurvived, text };
      if (!done) await on.begin();
      if (isClicked) {
        await hand.point(box);
        await hand.dwell(26, 88);
        await click();
      }
      if (step.op === "type") {
        if (!isFocus) await call("focus", { caretToEnd: true });
        if (isTyped) await hand.type(text, step.delayMs);
        else await call("fill", { phase: "set", append: true, value: text });
        return sent;
      }
      const field = isTyped ? (done ?? (await call<Field>("fill", { phase: "prepare" }))) : undefined;
      if (field && !field.ok) throw gone();
      if (field?.isTextControl) {
        // What was there is selected, so the first key replaces it.
        if (!text || (hand.isHumanTyping && field.hasValue)) await pause(await hand.press("Backspace"));
        if (hand.isHumanTyping) await hand.type(text);
        else if (text) await hand.paste(text);
        const synced = await call<Refusable & Pick<Sent, "after"> & { rerenderSurvived: boolean }>("fill", {
          phase: "sync",
          value: text,
          isLooking: secret === undefined,
        });
        const { ok, after } = synced;
        if (ok) return { ...sent, after, rerenderSurvived: rerenderSurvived || synced.rerenderSurvived };
      }
      const set = await call<Refusable & { rerenderSurvived: boolean }>("fill", {
        phase: "set",
        value: text,
      });
      if (!set.ok) throw new ActionRefusalError(set.reason ?? "node_detached", set.detail ?? "fill failed");
      return { ...sent, rerenderSurvived: rerenderSurvived || set.rerenderSurvived };
    }
    case "select": {
      const { box: _, ...found } = await ready();
      await on.begin();
      type Selected = { ok: boolean; selected?: string | string[]; text?: string; error?: string };
      const { ok, error, selected, text } = await call<Selected>("select", { value: step.value });
      if (!ok) throw new ActionRefusalError("not_selected", error ?? `select failed for ${target}`);
      return { ...found, value: selected, text };
    }
    case "scroll":
      return scroll(step, on, hand, call);
    case "upload":
      return upload(step, on, call, timeoutMs);
  }
}

const sender =
  (control: QuietBrowserControl): Send =>
  (method, params) =>
    control.send(method, params);

/** A secret, if the page or frame that is to get it is one it is for. */
async function reveal({ control, aim, vault, principalId }: InputContext, name: string): Promise<string> {
  if (!vault) throw new ActionRefusalError("secret_origin_refused", `no secret vault for ${name}`);
  const { frameIndex } = aim.place;
  const url =
    frameIndex === undefined
      ? (await control.location()).url
      : await control.evaluateIsolated<string>("location.href", frameIndex);
  try {
    return vault.resolveForOrigin(name, url, principalId);
  } catch (error) {
    if (!(error instanceof SecretVaultError)) throw error;
    throw new ActionRefusalError("secret_origin_refused", error.message);
  }
}

/** Looks before every key that the page is still one the secret is for, and that its field still has the focus. */
function secretSender(on: InputContext, secret: string): Send {
  const { control, aim } = on;
  const { target, snapshotId } = aim;
  return async (method, params) => {
    const isKeyUp = "type" in params && params.type === "keyUp";
    if (method === "Input.insertText" || (method === "Input.dispatchKeyEvent" && !isKeyUp)) {
      await reveal(on, secret);
      if (!(await aim.place.call<boolean>("isFocused", { target, snapshotId })))
        throw new ActionRefusalError("secret_origin_refused", `focus left the target while typing ${secret}`);
    }
    return control.send(method, params);
  };
}

type Call = <T>(op: string, args?: object) => Promise<T>;

async function scroll(
  { y, deltaY, deltaX }: Extract<InputStep, { op: "scroll" }>,
  on: InputContext,
  hand: Hand,
  call: Call,
): Promise<Sent> {
  const { aim, pace } = on;
  type Position = { scrollTop: number; scrollHeight: number; clientHeight: number; scrollLeft?: number };
  type Reply = Refusable &
    Position & {
      rerenderSurvived: boolean;
      scrollChanged: boolean;
      rect?: { cx: number; cy: number } & Partial<Box>;
    };
  const ask = async (mode: "locate" | "read" | "apply") => {
    const reply = await call<Reply>("scroll", {
      target: aim.target ?? null,
      y: y ?? null,
      deltaY: deltaY ?? null,
      deltaX: deltaX ?? null,
      at: aim.point,
      mode,
    });
    if (reply.ok) return reply;
    throw new ActionRefusalError(
      reply.reason ?? "target_not_found",
      reply.detail ?? "scroll target not found",
    );
  };
  const before = await observe(aim);
  const answer = ({ rerenderSurvived, scrollChanged, ok: _, rect: __, ...value }: Reply): Sent => ({
    before,
    rerenderSurvived,
    scrollChanged,
    value,
  });
  await on.begin();
  // At a point there may be a map as well, which takes the wheel and scrolls nothing.
  if (aim.point && y === undefined) {
    const { scrollTop, scrollLeft } = await ask("locate");
    await hand.point(aim.point);
    await hand.turn(deltaX ?? 0, deltaY ?? 0);
    for (let i = 0; ; i++) {
      await pause(SCROLL_CHECK_MS);
      const now = await ask("read");
      const isMoved = now.scrollTop !== scrollTop || now.scrollLeft !== scrollLeft;
      if (isMoved || i === 3) return answer({ ...now, scrollChanged: isMoved });
    }
  }
  if (pace?.scroll && deltaX === undefined && (deltaY !== undefined || y !== undefined)) {
    const start = await ask("locate");
    const { rect } = start;
    const over = rect?.width && rect.height ? { ...rect, x: rect.cx, y: rect.cy } : undefined;
    const distance = deltaY ?? (y ?? start.scrollTop) - start.scrollTop;
    if (distance) await hand.wheel(distance, pace, over);
    // The page follows the wheel a little later, and is there once it has stopped.
    let last = start;
    for (let i = 0; distance && i < 4; i++) {
      await pause(SCROLL_CHECK_MS);
      const next = await ask("read").catch(ignored("input: scroll"));
      if (!next) break;
      const isStill = next.scrollTop === last.scrollTop;
      last = next;
      if (isStill && next.scrollTop !== start.scrollTop) break;
    }
    if (last.scrollTop !== start.scrollTop) return answer({ ...last, scrollChanged: true });
  }
  return answer(await ask("apply"));
}

/** Where a drag is to end: found, and known to be free, before it begins. */
export interface Drop {
  readonly aim: Aim;
  readonly node?: Contracts.SnapshotNode;
  /** What was at the point. */
  readonly hit?: string;
  readonly isOpaque?: boolean;
}

export async function findDrop(
  control: QuietBrowserControl,
  aim: Aim,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Drop> {
  const { place, point, node, name, target = "" } = aim;
  if (!point) {
    await makeReady(aim, { timeoutMs, isEnabled: false, isDrop: true, stays: true }).catch((error) => {
      if (name === undefined || !(error instanceof ActionRefusalError)) throw error;
      throw new ActionRefusalError(
        error.reason,
        error.detail.replaceAll(target.replace("@n", "@e"), name).replaceAll(target, name),
      );
    });
    return { aim, node };
  }
  const found = await place.call<{ hit: string; isOpaque: boolean } | null>("dropAt", point);
  if (found) return { aim, ...found };
  const { cssLayoutViewport: window } = await control.send<{
    cssLayoutViewport: { clientWidth: number; clientHeight: number };
  }>("Page.getLayoutMetrics");
  throw new ActionRefusalError(
    "target_not_found",
    `There is nothing at ${point.x},${point.y}: the window is ${window.clientWidth}x${window.clientHeight}`,
  );
}

async function drag(on: InputContext, hand: Hand, { before, rerenderSurvived }: Ready): Promise<Sent> {
  const { control, aim, drop } = on;
  const { place, point, frameIndex } = { ...drop?.aim, frameIndex: drop?.aim.place.frameIndex };
  const whereTo = async (): Promise<Box> => {
    if (point) return point;
    const { offset } =
      frameIndex === undefined ? new Place(control) : await Place.inFrame(control, frameIndex);
    const found = await place?.call<{ cx: number; cy: number; width: number; height: number } | null>(
      "dropBox",
    );
    if (!found)
      throw new ActionRefusalError("node_detached", "what it was to be dropped on is gone; it was put back");
    return { x: found.cx + offset.x, y: found.cy + offset.y, width: found.width, height: found.height };
  };
  const to = await whereTo();
  /** Scrolling to one can have moved the other, and a page that still loads moves both. */
  const reach = async (): Promise<boolean> => {
    for (let i = 0; i < REACH_TIMES; i++) {
      const start = aim.point ?? (await makeReady(aim, { ...GRIP, timeoutMs: DEFAULT_TIMEOUT_MS })).box;
      await hand.point(start);
      const { x, y } = on.pointer.at ?? start;
      const { offset } = aim.place;
      const look = { distance: Math.hypot(to.x - x, to.y - y), at: { x: x - offset.x, y: y - offset.y } };
      const seen = await aim.place.call<{ isCanvas: boolean } | null>("beforeDrag", look);
      if (seen) return seen.isCanvas;
    }
    throw new ActionRefusalError("target_unstable", `Target moved away from under the mouse: ${aim.target}`);
  };
  const isCanvas = await reach();
  await on.begin();
  await hand.drag({
    onCarried: (listener) =>
      control.on("Input.dragIntercepted", (params) => listener(params as { data: object })),
    isHeld: !isCanvas,
    to: whereTo,
  });
  const ends = [before.hit ?? aim.name ?? aim.target, drop?.hit ?? drop?.aim.name ?? drop?.aim.target];
  const hit = before.hit || drop?.hit ? ends.join(" -> ") : undefined;
  const isOpaque = before.isOpaque || drop?.isOpaque || frameIndex !== aim.place.frameIndex;
  return { before: { ...before, hit, isOpaque }, rerenderSurvived, endedAtMs: Date.now() };
}

async function upload(
  { files }: Extract<InputStep, { op: "upload" }>,
  on: InputContext,
  call: Call,
  timeoutMs: number,
): Promise<Sent> {
  const { control, aim, uploadRoots } = on;
  const { place, target, snapshotId } = aim;
  if (target === undefined)
    throw new ActionRefusalError("target_not_found", "upload step missing valid target");
  const paths = confineUploadPaths(files, uploadRoots);
  for (const deadline = Date.now() + timeoutMs; ; await pause(FILE_CHECK_MS)) {
    const { ok, retry, reason, detail } = await call<Refusable & { retry?: boolean }>("uploadCheck");
    if (ok) break;
    if (!retry || Date.now() > deadline)
      throw new ActionRefusalError(
        reason ?? "target_not_found",
        detail ?? `upload target not found: ${target}`,
      );
  }
  const before = await place.call<Before>("observe");
  await on.guard();
  await on.begin();
  const input = `globalThis[Symbol.for("belljar.isolated.action")].fileInput(${JSON.stringify({ target, snapshotId })})`;
  if (await control.setFiles(input, paths, place.frameIndex)) return { before };
  throw new ActionRefusalError("target_not_found", `upload target is not an <input type=file>: ${target}`);
}

/** The real paths of `files`: absolute, without `..`, and inside a folder uploads may come from, links resolved. */
export function confineUploadPaths(files: unknown, roots: readonly string[] = []): string[] {
  const refuse = (detail: string) => new ActionRefusalError("upload_path_refused", detail);
  if (!Array.isArray(files) || files.length === 0) throw refuse("upload needs at least one file");
  if (files.length > MAX_UPLOAD_FILES) throw refuse(`upload accepts at most ${MAX_UPLOAD_FILES} files`);
  const realPath = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  const allowed = roots.flatMap((root) => realPath(root) ?? []);
  if (!allowed.length) throw refuse("no upload roots are configured for this session");
  return files.map((file) => {
    if (typeof file !== "string" || !file || file.includes("\0"))
      throw refuse("upload paths must be strings");
    if (!isAbsolute(file)) throw refuse(`upload path must be absolute: ${file}`);
    if (file.split(/[\\/]+/).includes("..")) throw refuse(`upload path may not contain "..": ${file}`);
    const real = realPath(file);
    if (!real) throw refuse(`upload file does not exist: ${file}`);
    if (!allowed.some((root) => real.startsWith(root.endsWith(sep) ? root : root + sep)))
      throw refuse(`upload path is outside every allowed root: ${file}`);
    if (!statSync(real).isFile()) throw refuse(`upload path is not a regular file: ${file}`);
    return real;
  });
}
