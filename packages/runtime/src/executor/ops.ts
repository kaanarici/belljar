import type { ActionRefusalReason, BrowserControl } from "@belljar/contracts";
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { TargetOptions } from "./action-dom.ts";
import { callAction } from "./action-lib.ts";

import * as Humanize from "./humanize.ts";
import { probeTargetActivationListeners } from "./listener-probe.ts";
import { disconnectActionObserver, startGlobalPreObserver } from "./settle.ts";
import {
  ActionRefusalError,
  type ExecutorContext,
  isFrameScoped,
  type PreActionState,
  prepareActionableTarget,
} from "./target.ts";

export function pointerFor(ctx: ExecutorContext): Humanize.PointerState {
  if (!ctx.pointerState) {
    ctx.pointerState = Humanize.createPointerState();
  }
  return ctx.pointerState;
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
  hasExpectation?: boolean;
  mainFrameId?: string;
  /** Runs immediately before the mutating input event is dispatched to Chrome. */
  onBeforeInputDispatch?: () => void;
}

export async function guardInterference(
  { control, checkInterference, ctx }: InputContext,
  recheckTarget?: () => Promise<void>,
) {
  try {
    checkInterference();
    await ctx.beforeEffect?.({ checkInterference, ...(recheckTarget ? { recheckTarget } : {}) });
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }
  return checkInterference;
}

export async function prepareGuardedTarget(
  input: InputContext,
  target: string,
  { requireEnabled = true, requireHitTest = true, press }: Partial<TargetOptions> = {},
) {
  const { control, timeoutMs, expectedSnapshotId } = input;
  const opts = {
    requireEnabled,
    requireHitTest,
    ...(press ? { press } : {}),
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  };
  const first = await prepareActionableTarget(control, target, { ...opts, timeoutMs });
  if (!first.ok) throw new ActionRefusalError(first.reason, first.detail);
  let info = first;
  const checkInterference = await guardInterference(input, async () => {
    const again = await prepareActionableTarget(control, target, { ...opts, timeoutMs: 0 });
    if (!again.ok) throw new ActionRefusalError(again.reason, again.detail);
    info = again;
  });
  return { info, checkInterference };
}

/** Tells the page guard where a human-like press will land, since that point is only picked on the way. */
function aimPress(control: BrowserControl) {
  const offset = isFrameScoped(control) ? control.frameOffset : { x: 0, y: 0 };
  return (x: number, y: number) =>
    callAction<void>(control, "aimPress", { x: x - offset.x, y: y - offset.y });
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

export interface ClickDispatchResult {
  pre: PreActionState;
  rerenderSurvived: boolean;
  hasPossibleHandler?: boolean;
  hasJsListener?: boolean;
  targetFrameId?: string;
  dispatchPoint?: { x: number; y: number };
  dispatchEndedAtMs?: number;
}

export async function executeClick(input: InputContext, target: string): Promise<ClickDispatchResult> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  const { info, checkInterference } = await prepareGuardedTarget(input, target, { press: "report" });

  if (bridge && info.width > 0 && info.height > 0) {
    const x = Math.max(1, Math.round(info.cx));
    const y = Math.max(1, Math.round(info.cy));
    const needListenerProbe =
      !input.hasExpectation &&
      !info.pre.targetHasInlineHandler &&
      !info.pre.targetHasNativeAction &&
      !isFrameScoped(control);
    let hasPossibleHandler = true;
    let hasJsListener: boolean | undefined = info.pre.targetHasInlineHandler ? true : undefined;
    let targetFrameId = input.mainFrameId;

    if (humanize?.pointer) {
      if (needListenerProbe) {
        const probe = await probeTargetActivationListeners(bridge, "click", { x, y }, input.mainFrameId);
        hasJsListener = probe.known ? probe.hasListener : true;
        hasPossibleHandler = hasJsListener;
        if (probe.frameId) targetFrameId = probe.frameId;
      }
      input.onBeforeInputDispatch?.();
      await Humanize.humanizedClick(
        bridge,
        pointerFor(ctx),
        info,
        humanize,
        checkInterference,
        aimPress(control),
      );
    } else {
      await bridge.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        buttons: 0,
        pointerType: "mouse",
      });
      if (needListenerProbe) {
        const probe = await probeTargetActivationListeners(bridge, "click", { x, y }, input.mainFrameId);
        hasJsListener = probe.known ? probe.hasListener : true;
        hasPossibleHandler = hasJsListener;
        if (probe.frameId) targetFrameId = probe.frameId;
      }
      input.onBeforeInputDispatch?.();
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
    }
    return {
      pre: info.pre,
      rerenderSurvived: info.rerenderSurvived,
      hasPossibleHandler,
      ...(hasJsListener !== undefined ? { hasJsListener } : {}),
      ...(targetFrameId ? { targetFrameId } : {}),
      dispatchPoint: { x, y },
      dispatchEndedAtMs: Date.now(),
    };
  }

  input.onBeforeInputDispatch?.();
  const ok = await callAction<boolean>(control, "click", { target, snapshotId: expectedSnapshotId });
  if (!ok) throw new ActionRefusalError("node_detached", `click target disappeared: ${target}`);
  return {
    pre: info.pre,
    rerenderSurvived: info.rerenderSurvived,
    hasPossibleHandler: true,
    dispatchEndedAtMs: Date.now(),
  };
}

export async function executeFill(
  input: InputContext,
  target: string,
  value: string,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const { control, bridge, expectedSnapshotId, ctx, humanize } = input;
  const { info, checkInterference } = await prepareGuardedTarget(
    input,
    target,
    humanize?.pointer ? { press: "quiet" } : {},
  );

  if (bridge) {
    if (humanize?.pointer && info.width > 0 && info.height > 0) {
      await Humanize.humanizedClick(
        bridge,
        pointerFor(ctx),
        info,
        humanize,
        checkInterference,
        aimPress(control),
      );
    }
    const prepared = await callAction<{ ok: boolean; isTextControl: boolean; hasValue: boolean }>(
      control,
      "fill",
      { phase: "prepare", target, snapshotId: expectedSnapshotId },
    );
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
        await Humanize.dispatchKey(bridge, "Backspace");
      } else {
        await bridge.send("Input.insertText", { text: value });
      }
      const synced = await callAction<{ ok: boolean; rerenderSurvived: boolean }>(control, "fill", {
        phase: "sync",
        target,
        snapshotId: expectedSnapshotId,
        value,
      });
      if (synced.ok) {
        return {
          pre: info.pre,
          rerenderSurvived: Boolean(info.rerenderSurvived || synced.rerenderSurvived),
        };
      }
    }
  }

  const fallbackRes = await callAction<{
    ok: boolean;
    rerenderSurvived: boolean;
    reason?: ActionRefusalReason;
    detail?: string;
  }>(control, "fill", { phase: "set", target, snapshotId: expectedSnapshotId, value });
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
  const { info, checkInterference } = await prepareGuardedTarget(
    input,
    target,
    humanize?.pointer ? { press: "quiet" } : {},
  );

  if (bridge && humanize?.pointer && info.width > 0 && info.height > 0) {
    await Humanize.humanizedClick(
      bridge,
      pointerFor(ctx),
      info,
      humanize,
      checkInterference,
      aimPress(control),
    );
  }

  await callAction(control, "focus", { target, snapshotId: expectedSnapshotId, caretToEnd: true });

  if (bridge) {
    if (humanize?.keyboard) {
      await typeHumanizedChars(bridge, text, humanize, checkInterference, delayMs);
    } else if (delayMs > 0 || text.length <= 32) {
      for (const ch of text) {
        checkInterference();
        await Humanize.dispatchKey(bridge, ch);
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
): Promise<ClickDispatchResult> {
  const { control, bridge, expectedSnapshotId, humanize } = input;
  let pre: PreActionState;
  let rerenderSurvived = false;
  if (target) {
    const { info } = await prepareGuardedTarget(input, target, { requireHitTest: false });
    ({ pre, rerenderSurvived } = info);
    await callAction(control, "focus", { target, snapshotId: expectedSnapshotId });
  } else {
    pre = await startGlobalPreObserver(control);
    await guardInterference(input);
  }

  input.onBeforeInputDispatch?.();
  if (bridge) {
    if (humanize?.keyboard) {
      await Humanize.humanizedDispatchKey(bridge, key, humanize);
    } else {
      await Humanize.dispatchKey(bridge, key);
    }
    return {
      pre,
      rerenderSurvived,
      hasPossibleHandler: true,
      ...(input.mainFrameId ? { targetFrameId: input.mainFrameId } : {}),
      dispatchEndedAtMs: Date.now(),
    };
  }
  await control.evaluateIsolated(`(() => {
    const el = document.activeElement || document.body;
    el.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, composed: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: ${JSON.stringify(key)}, bubbles: true, composed: true }));
  })()`);
  return { pre, rerenderSurvived, hasPossibleHandler: true, dispatchEndedAtMs: Date.now() };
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
): Promise<ClickDispatchResult> {
  const { control, bridge, ctx, humanize } = input;
  assertPoint(point);
  if (!bridge) throw new ActionRefusalError("unsupported_op", "point targets need a CDP-backed control");
  const pre = await startGlobalPreObserver(control);
  const checkInterference = await guardInterference(input);
  input.onBeforeInputDispatch?.();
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
  return {
    pre,
    rerenderSurvived: false,
    hasPossibleHandler: true,
    ...(input.mainFrameId ? { targetFrameId: input.mainFrameId } : {}),
    dispatchPoint: { x: Math.round(point.x), y: Math.round(point.y) },
    dispatchEndedAtMs: Date.now(),
  };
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
