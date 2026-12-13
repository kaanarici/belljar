import type { ActionRefusalReason, BrowserControl } from "@belljar/contracts";
import { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "@belljar/engine";
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";

import * as Humanize from "./humanize.ts";
import { disconnectActionObserver, startGlobalPreObserver } from "./settle.ts";
import {
  ActionRefusalError,
  type ExecutorContext,
  type PreActionState,
  prepareActionableTarget,
} from "./target.ts";

export function pointerFor(ctx: ExecutorContext): Humanize.PointerState {
  if (!ctx.pointerState) {
    ctx.pointerState = Humanize.createPointerState();
  }
  return ctx.pointerState;
}

async function dispatchKey(bridge: CdpSessionBridge, rawKey: string): Promise<void> {
  const desc = resolveKeyDescriptor(rawKey);
  if (desc.insertTextOnly && desc.text) {
    await bridge.send("Input.insertText", { text: desc.text });
    return;
  }
  const modifiers = desc.shift ? CDP_MODIFIER_SHIFT : 0;
  const wrapShift = desc.shift && desc.key !== "Shift";
  if (wrapShift) {
    await bridge.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
      modifiers: CDP_MODIFIER_SHIFT,
    });
  }
  let innerErr: unknown;
  try {
    await bridge.send("Input.dispatchKeyEvent", {
      type: desc.text ? "keyDown" : "rawKeyDown",
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode,
      modifiers,
      ...(desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {}),
    });
    await bridge.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode,
      modifiers,
    });
  } catch (err) {
    innerErr = err;
    throw err;
  } finally {
    if (wrapShift) {
      const release = bridge.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Shift",
        code: "ShiftLeft",
        windowsVirtualKeyCode: 16,
        modifiers: 0,
      });
      if (innerErr !== undefined) {
        await release.catch(() => {});
      } else {
        await release;
      }
    }
  }
}

/** Per-input bindings. The caller pins the frame and human sequence once, before dispatch. */
export interface InputContext {
  control: BrowserControl;
  bridge: CdpSessionBridge | null;
  ctx: ExecutorContext;
  expectedSnapshotId: number | undefined;
  timeoutMs: number;
  humanize: Humanize.ResolvedHumanizeConfig | null;
  checkInterference: () => void;
}

export async function guardInterference({ control, checkInterference }: InputContext) {
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }
  return checkInterference;
}

export async function prepareGuardedTarget(
  input: InputContext,
  target: string,
  { requireEnabled = true, requireHitTest = true } = {},
) {
  const { control, timeoutMs, expectedSnapshotId } = input;
  const info = await prepareActionableTarget(control, target, {
    timeoutMs,
    requireEnabled,
    requireHitTest,
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  });
  if (!info.ok) throw new ActionRefusalError(info.reason, info.detail);
  const checkInterference = await guardInterference(input);
  return { info, checkInterference };
}

async function typeHumanizedChars(
  bridge: CdpSessionBridge,
  text: string,
  humanize: Humanize.ResolvedHumanizeConfig,
  checkInterference: () => void,
  minDelayMs = 0,
): Promise<void> {
  const chars = [...text];
  for (let idx = 0; idx < chars.length; idx++) {
    const ch = chars[idx];
    if (ch === undefined) continue;
    checkInterference();
    const timing = await Humanize.humanizedDispatchKey(
      bridge,
      ch,
      humanize,
      idx > 0 ? chars[idx - 1] : undefined,
    );
    if (idx + 1 < chars.length) {
      await Humanize.sleepHumanFlight(
        minDelayMs > 0 ? Math.max(minDelayMs, timing.flightMs) : timing.flightMs,
      );
    }
  }
}

async function dispatchClickAt(
  bridge: CdpSessionBridge,
  rawX: number,
  rawY: number,
  opts: { minCoord?: number; withForce?: boolean; pointerType?: "mouse" } = {},
): Promise<void> {
  const min = opts.minCoord ?? 0;
  const x = Math.max(min, Math.round(rawX));
  const y = Math.max(min, Math.round(rawY));
  const pointer = opts.pointerType ? { pointerType: opts.pointerType } : {};
  await bridge.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0, ...pointer });
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
    ...(opts.withForce ? { force: 0.5 } : {}),
    ...pointer,
  });
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
    ...(opts.withForce ? { force: 0 } : {}),
    ...pointer,
  });
}

export async function executeClick(
  input: InputContext,
  target: string,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  const { info, checkInterference } = await prepareGuardedTarget(input, target);

  if (bridge && info.width > 0 && info.height > 0) {
    if (humanize?.pointer) {
      await Humanize.humanizedClick(bridge, pointerFor(ctx), info, humanize, checkInterference);
    } else {
      await dispatchClickAt(bridge, info.cx, info.cy, { minCoord: 1, withForce: true, pointerType: "mouse" });
    }
    return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
  }

  const ok = await control.evaluateIsolated<boolean>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return false;
    res.entry.el.click();
    return true;
  })()`);
  if (!ok) throw new ActionRefusalError("node_detached", `click target disappeared: ${target}`);
  return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
}

export async function executeFill(
  input: InputContext,
  target: string,
  value: string,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  const { info, checkInterference } = await prepareGuardedTarget(input, target);

  if (bridge) {
    if (humanize?.pointer && info.width > 0 && info.height > 0) {
      await Humanize.humanizedClick(bridge, pointerFor(ctx), info, humanize, checkInterference);
    }
    const prepared = await control.evaluateIsolated<{
      ok: boolean;
      isTextControl: boolean;
      hasValue: boolean;
    }>(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (!res.ok) return { ok: false, isTextControl: false, hasValue: false };
      const el = res.entry.el;
      el.focus();
      const tag = __pTag(el);
      const isTextControl = tag === "INPUT" || tag === "TEXTAREA";
      const hasValue = (__pVal(el) || "").length > 0;
      if (isTextControl && typeof el.select === "function") {
        try { el.select(); } catch {}
      }
      return { ok: true, isTextControl, hasValue };
    })()`);
    if (!prepared.ok) {
      throw new ActionRefusalError("node_detached", `fill target disappeared: ${target}`);
    }

    if (prepared.isTextControl) {
      if (humanize?.keyboard) {
        if (value.length === 0 || prepared.hasValue) {
          checkInterference();
          const clearTiming = await Humanize.humanizedDispatchKey(bridge, "Backspace", humanize);
          if (value.length > 0) await Humanize.sleepHumanFlight(clearTiming.flightMs);
        }
        await typeHumanizedChars(bridge, value, humanize, checkInterference);
      } else if (value.length === 0) {
        await dispatchKey(bridge, "Backspace");
      } else {
        await bridge.send("Input.insertText", { text: value });
      }
      const synced = await control.evaluateIsolated<{ ok: boolean; rerenderSurvived: boolean }>(`(() => {
        ${ISOLATED_PRISTINE_DOM_HELPERS}
        const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
        if (!res.ok) return { ok: false, rerenderSurvived: false };
        const el = res.entry.el;
        if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
        if (__pVal(el) === ${JSON.stringify(value)}) {
          el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          return { ok: true, rerenderSurvived: Boolean(res.rerenderSurvived) };
        }
        return { ok: false, rerenderSurvived: Boolean(res.rerenderSurvived) };
      })()`);
      if (synced.ok) {
        return {
          pre: info.pre,
          rerenderSurvived: Boolean(info.rerenderSurvived || synced.rerenderSurvived),
        };
      }
    }
  }

  const fallbackRes = await control.evaluateIsolated<{
    ok: boolean;
    rerenderSurvived: boolean;
    reason?: ActionRefusalReason;
    detail?: string;
  }>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return { ok: false, rerenderSurvived: false, reason: res.reason, detail: res.detail };
    const el = res.entry.el;
    el.focus();
    const proto = __pTag(el) === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(el, ${JSON.stringify(value)});
    } else {
      el.value = ${JSON.stringify(value)};
    }
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    let finalEl = el;
    let survived = Boolean(res.rerenderSurvived);
    if (!__pConnected(finalEl)) {
      const postRes = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (postRes.ok) {
        finalEl = postRes.entry.el;
        survived = survived || Boolean(postRes.rerenderSurvived);
      } else {
        return { ok: false, rerenderSurvived: survived, reason: postRes.reason, detail: postRes.detail };
      }
    }
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = finalEl;
    return { ok: true, rerenderSurvived: survived };
  })()`);
  if (!fallbackRes.ok) {
    throw new ActionRefusalError(
      fallbackRes.reason ?? "node_detached",
      fallbackRes.detail ?? `fill failed for target: ${target}`,
    );
  }
  return {
    pre: info.pre,
    rerenderSurvived: Boolean(info.rerenderSurvived || fallbackRes.rerenderSurvived),
  };
}

export async function executeType(
  input: InputContext,
  target: string,
  text: string,
  delayMs: number,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  const { info, checkInterference } = await prepareGuardedTarget(input, target);

  if (bridge && humanize?.pointer && info.width > 0 && info.height > 0) {
    await Humanize.humanizedClick(bridge, pointerFor(ctx), info, humanize, checkInterference);
  }

  await control.evaluateIsolated(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return false;
    const el = res.entry.el;
    el.focus();
    if (typeof el.setSelectionRange === "function" && typeof __pVal(el) === "string") {
      try { const n = __pVal(el).length; el.setSelectionRange(n, n); } catch {}
    }
    return true;
  })()`);

  if (bridge) {
    if (humanize?.keyboard) {
      await typeHumanizedChars(bridge, text, humanize, checkInterference, delayMs);
    } else if (delayMs > 0 || text.length <= 32) {
      for (const ch of text) {
        checkInterference();
        await dispatchKey(bridge, ch);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    } else {
      await bridge.send("Input.insertText", { text });
    }
    return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
  }

  await control.evaluateIsolated(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return false;
    const el = res.entry.el;
    el.value = (__pVal(el) || "") + ${JSON.stringify(text)};
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    return true;
  })()`);
  return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
}

export async function executePress(
  input: InputContext,
  key: string,
  target: string | undefined,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, humanize } = input;
  let pre: PreActionState;
  let rerenderSurvived = false;
  if (target) {
    const { info } = await prepareGuardedTarget(input, target, { requireHitTest: false });
    ({ pre, rerenderSurvived } = info);
    await control.evaluateIsolated(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (res.ok) res.entry.el.focus();
    })()`);
  } else {
    pre = await startGlobalPreObserver(control);
    await guardInterference(input);
  }

  if (bridge) {
    if (humanize?.keyboard) {
      await Humanize.humanizedDispatchKey(bridge, key, humanize);
    } else {
      await dispatchKey(bridge, key);
    }
    return { pre, rerenderSurvived };
  }
  await control.evaluateIsolated(`(() => {
    const el = document.activeElement || document.body;
    el.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, composed: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: ${JSON.stringify(key)}, bubbles: true, composed: true }));
  })()`);
  return { pre, rerenderSurvived };
}

function assertPoint(point: { x: number; y: number }): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) {
    throw new ActionRefusalError(
      "target_not_found",
      `point target must be finite and non-negative: ${point.x},${point.y}`,
    );
  }
}

/** Clicks top-level viewport coordinates as-is: no element resolution, actionability, or hit test. */
export async function executePointClick(
  input: InputContext,
  point: { x: number; y: number },
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, ctx, humanize } = input;
  assertPoint(point);
  if (!bridge) throw new ActionRefusalError("unsupported_op", "point targets need a CDP-backed control");
  const pre = await startGlobalPreObserver(control);
  const checkInterference = await guardInterference(input);
  if (humanize?.pointer) {
    await Humanize.humanizedClick(
      bridge,
      pointerFor(ctx),
      { cx: point.x, cy: point.y },
      humanize,
      checkInterference,
    );
  } else {
    await dispatchClickAt(bridge, point.x, point.y);
  }
  return { pre, rerenderSurvived: false };
}

/** Moves the pointer onto the target (or a point) so hover menus and tooltips open. */
export async function executeHover(
  input: InputContext,
  target: string | { x: number; y: number },
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  let pre: PreActionState;
  let x: number;
  let y: number;
  let width: number | undefined;
  let height: number | undefined;
  let rerenderSurvived = false;
  let checkInterference: () => void;
  if (typeof target === "string") {
    const guarded = await prepareGuardedTarget(input, target, { requireEnabled: false });
    ({ pre, rerenderSurvived, cx: x, cy: y, width, height } = guarded.info);
    checkInterference = guarded.checkInterference;
  } else {
    assertPoint(target);
    pre = await startGlobalPreObserver(control);
    checkInterference = await guardInterference(input);
    ({ x, y } = target);
  }
  if (bridge) {
    if (humanize?.pointer) {
      await Humanize.humanizedHover(
        bridge,
        pointerFor(ctx),
        {
          cx: x,
          cy: y,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        },
        humanize,
        checkInterference,
      );
      return { pre, rerenderSurvived };
    }
    await bridge.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      buttons: 0,
    });
    return { pre, rerenderSurvived };
  }
  if (typeof target !== "string")
    throw new ActionRefusalError("unsupported_op", "point targets need a CDP-backed control");
  await control.evaluateIsolated(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return false;
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
      res.entry.el.dispatchEvent(new Ctor(type, { bubbles: !type.endsWith("enter"), composed: true }));
    }
    return true;
  })()`);
  return { pre, rerenderSurvived };
}
