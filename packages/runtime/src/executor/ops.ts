import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import type { ActionRefusalReason, ActionStep, BrowserControl } from "@belljar/contracts";
import { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "@belljar/engine";
import {
  buildReadOnlyProbeExpression,
  ISOLATED_PRISTINE_DOM_HELPERS,
  type ReadOnlyDomProbe,
  type RefProbeResult,
  type RefScope,
} from "@belljar/engine/internal";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import type { NetworkCapture } from "../network-capture.ts";
import {
  createPointerState,
  humanizedClick,
  humanizedDispatchKey,
  humanizedHover,
  humanizedWheelScroll,
  type PointerState,
  type ResolvedHumanizeConfig,
  sleepHumanFlight,
} from "./humanize.ts";
import { disconnectActionObserver, startGlobalPreObserver } from "./settle.ts";
import {
  ActionRefusalError,
  assertHumanDidNotInterfere,
  type ExecutorContext,
  isFrameScoped,
  normalizeTarget,
  type PreActionState,
  prepareActionableTarget,
} from "./target.ts";

function pointerFor(ctx: ExecutorContext): PointerState {
  if (!ctx.pointerState) {
    ctx.pointerState = createPointerState();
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

export async function executeClick(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  target: string,
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const info = await prepareActionableTarget(control, target, {
    timeoutMs,
    requireEnabled: true,
    requireHitTest: true,
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  });
  if (!info.ok) {
    throw new ActionRefusalError(info.reason, info.detail);
  }

  const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }

  if (bridge && info.width > 0 && info.height > 0) {
    if (humanize?.pointer) {
      await humanizedClick(
        bridge,
        pointerFor(ctx),
        { cx: info.cx, cy: info.cy, width: info.width, height: info.height },
        humanize,
        checkInterference,
      );
      return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
    }
    const x = Math.max(1, Math.round(info.cx));
    const y = Math.max(1, Math.round(info.cy));
    await bridge.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      buttons: 0,
      pointerType: "mouse",
    });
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
    return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
  }

  const ok = await control.evaluateIsolated<boolean>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return false;
    res.entry.el.click();
    return true;
  })()`);
  if (!ok) {
    throw new ActionRefusalError("node_detached", `click target disappeared: ${target}`);
  }
  return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
}

export async function executeFill(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  target: string,
  value: string,
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const info = await prepareActionableTarget(control, target, {
    timeoutMs,
    requireEnabled: true,
    requireHitTest: true,
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  });
  if (!info.ok) {
    throw new ActionRefusalError(info.reason, info.detail);
  }

  const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }

  if (bridge) {
    if (humanize?.pointer && info.width > 0 && info.height > 0) {
      await humanizedClick(
        bridge,
        pointerFor(ctx),
        { cx: info.cx, cy: info.cy, width: info.width, height: info.height },
        humanize,
        checkInterference,
      );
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
          const clearTiming = await humanizedDispatchKey(bridge, "Backspace", humanize);
          if (value.length > 0) await sleepHumanFlight(clearTiming.flightMs);
        }
        const chars = [...value];
        for (let idx = 0; idx < chars.length; idx++) {
          const ch = chars[idx];
          if (ch === undefined) continue;
          checkInterference();
          const timing = await humanizedDispatchKey(
            bridge,
            ch,
            humanize,
            idx > 0 ? chars[idx - 1] : undefined,
          );
          if (idx + 1 < chars.length) await sleepHumanFlight(timing.flightMs);
        }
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
    readbackValue?: string;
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
    const readbackValue = __pVal(finalEl);
    return { ok: true, rerenderSurvived: survived, readbackValue };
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
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  target: string,
  text: string,
  delayMs: number,
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  const info = await prepareActionableTarget(control, target, {
    timeoutMs,
    requireEnabled: true,
    requireHitTest: true,
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  });
  if (!info.ok) {
    throw new ActionRefusalError(info.reason, info.detail);
  }

  const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }

  if (bridge && humanize?.pointer && info.width > 0 && info.height > 0) {
    await humanizedClick(
      bridge,
      pointerFor(ctx),
      { cx: info.cx, cy: info.cy, width: info.width, height: info.height },
      humanize,
      checkInterference,
    );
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
      const chars = [...text];
      for (let idx = 0; idx < chars.length; idx++) {
        const ch = chars[idx];
        if (ch === undefined) continue;
        checkInterference();
        const timing = await humanizedDispatchKey(bridge, ch, humanize, idx > 0 ? chars[idx - 1] : undefined);
        if (idx + 1 < chars.length) {
          const waitMs = delayMs > 0 ? Math.max(delayMs, timing.flightMs) : timing.flightMs;
          await sleepHumanFlight(waitMs);
        }
      }
      return { pre: info.pre, rerenderSurvived: info.rerenderSurvived };
    }
    if (delayMs > 0 || text.length <= 32) {
      for (const ch of text) {
        assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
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
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  key: string,
  target: string | undefined,
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  let pre: PreActionState;
  let rerenderSurvived = false;
  if (target) {
    const info = await prepareActionableTarget(control, target, {
      timeoutMs,
      requireEnabled: true,
      requireHitTest: false,
      ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
    });
    if (!info.ok) {
      throw new ActionRefusalError(info.reason, info.detail);
    }
    pre = info.pre;
    rerenderSurvived = info.rerenderSurvived;
    try {
      assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
    } catch (err) {
      await disconnectActionObserver(control);
      throw err;
    }
    await control.evaluateIsolated(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (res.ok) res.entry.el.focus();
    })()`);
  } else {
    pre = await startGlobalPreObserver(control);
    try {
      assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
    } catch (err) {
      await disconnectActionObserver(control);
      throw err;
    }
  }

  if (bridge) {
    if (humanize?.keyboard) {
      await humanizedDispatchKey(bridge, key, humanize);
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

export async function executeSelect(
  control: BrowserControl,
  target: string,
  value: string,
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
): Promise<{ selected: string; pre: PreActionState; rerenderSurvived: boolean }> {
  const info = await prepareActionableTarget(control, target, {
    timeoutMs,
    requireEnabled: true,
    requireHitTest: true,
    ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
  });
  if (!info.ok) {
    throw new ActionRefusalError(info.reason, info.detail);
  }

  try {
    assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }

  const res = await control.evaluateIsolated<{ ok: boolean; selected?: string; error?: string }>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const resolved = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!resolved.ok) return { ok: false, error: "target disappeared" };
    const el = resolved.entry.el;
    if (__pTag(el) !== "SELECT") return { ok: false, error: "target is not a <select>" };
    const wanted = ${JSON.stringify(value)};
    const options = __belljarP.selectOptions ? __belljarP.selectOptions.call(el) : el.options;
    let matched = null;
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      if (opt.value === wanted || (__pText(opt) || "").trim() === wanted) {
        matched = opt;
        break;
      }
    }
    if (!matched) return { ok: false, error: "option not found: " + wanted };
    el.value = matched.value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return { ok: true, selected: matched.value };
  })()`);

  if (!res.ok) throw new Error(res.error ?? `select failed for ${target}`);
  return {
    selected: res.selected ?? value,
    pre: info.pre,
    rerenderSurvived: info.rerenderSurvived,
  };
}

export async function executeScroll(
  control: BrowserControl,
  step: Extract<ActionStep, { op: "scroll" }>,
  expectedSnapshotId: number | undefined,
  bridge: CdpSessionBridge | null = null,
  ctx: ExecutorContext = {},
  startHumanSeq = 0,
  expectedHumanSeq?: number,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollChanged: boolean;
  rerenderSurvived: boolean;
  pre: PreActionState;
}> {
  const pre = await startGlobalPreObserver(control);
  const targetSelector = normalizeTarget(step.target);

  if (bridge && humanize?.scroll && (step.deltaY !== undefined || step.y !== undefined)) {
    const probe = await control.evaluateIsolated<{
      ok: boolean;
      reason?: ActionRefusalReason;
      detail?: string;
      rerenderSurvived?: boolean;
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      cx?: number;
      cy?: number;
      width?: number;
      height?: number;
    }>(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const target = ${JSON.stringify(targetSelector ?? null)};
      const expectedSnapshotId = ${JSON.stringify(expectedSnapshotId ?? null)};
      if (target) {
        const resolved = __belljarResolvePinned(target, expectedSnapshotId);
        if (!resolved.ok) {
          return { ok: false, reason: resolved.reason, detail: resolved.detail, scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
        }
        const el = resolved.entry.el;
        const rect = __belljarViewportRect(resolved.entry);
        return {
          ok: true,
          rerenderSurvived: Boolean(resolved.rerenderSurvived),
          scrollTop: Math.round(el.scrollTop),
          scrollHeight: Math.round(el.scrollHeight),
          clientHeight: Math.round(el.clientHeight),
          cx: rect.cx,
          cy: rect.cy,
          width: rect.width,
          height: rect.height,
        };
      }
      const doc = document.scrollingElement || document.documentElement;
      return {
        ok: true,
        rerenderSurvived: false,
        scrollTop: Math.round(doc.scrollTop),
        scrollHeight: Math.round(doc.scrollHeight),
        clientHeight: Math.round(doc.clientHeight),
      };
    })()`);
    if (!probe.ok) {
      throw new ActionRefusalError(
        probe.reason ?? "target_not_found",
        probe.detail ?? `scroll target not found: ${step.target}`,
      );
    }
    const desiredDeltaY =
      step.deltaY !== undefined ? step.deltaY : step.y !== undefined ? step.y - probe.scrollTop : 0;
    if (desiredDeltaY !== 0) {
      const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
      const box =
        probe.cx !== undefined && probe.cy !== undefined && (probe.width ?? 0) > 0 && (probe.height ?? 0) > 0
          ? { cx: probe.cx, cy: probe.cy, width: probe.width, height: probe.height }
          : undefined;
      await humanizedWheelScroll(bridge, pointerFor(ctx), desiredDeltaY, humanize, box, checkInterference);
      const readScrollPos = () =>
        control.evaluateIsolated<{
          ok: boolean;
          scrollTop: number;
          scrollHeight: number;
          clientHeight: number;
        }>(`(() => {
          ${ISOLATED_PRISTINE_DOM_HELPERS}
          const target = ${JSON.stringify(targetSelector ?? null)};
          const expectedSnapshotId = ${JSON.stringify(expectedSnapshotId ?? null)};
          if (target) {
            const resolved = __belljarResolvePinned(target, expectedSnapshotId);
            if (!resolved.ok) return { ok: false, scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
            const el = resolved.entry.el;
            return {
              ok: true,
              scrollTop: Math.round(el.scrollTop),
              scrollHeight: Math.round(el.scrollHeight),
              clientHeight: Math.round(el.clientHeight),
            };
          }
          const doc = document.scrollingElement || document.documentElement;
          return {
            ok: true,
            scrollTop: Math.round(doc.scrollTop),
            scrollHeight: Math.round(doc.scrollHeight),
            clientHeight: Math.round(doc.clientHeight),
          };
        })()`);
      let lastRead:
        | { ok: boolean; scrollTop: number; scrollHeight: number; clientHeight: number }
        | undefined;
      let prevScrollTop = probe.scrollTop;
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        const next = await readScrollPos();
        if (!next.ok) break;
        lastRead = next;
        if (next.scrollTop !== probe.scrollTop && next.scrollTop === prevScrollTop) break;
        prevScrollTop = next.scrollTop;
      }
      if (lastRead?.ok && lastRead.scrollTop !== probe.scrollTop) {
        return {
          scrollTop: lastRead.scrollTop,
          scrollHeight: lastRead.scrollHeight,
          clientHeight: lastRead.clientHeight,
          scrollChanged: true,
          rerenderSurvived: Boolean(probe.rerenderSurvived),
          pre,
        };
      }
    }
  }
  const res = await control.evaluateIsolated<{
    ok: boolean;
    reason?: ActionRefusalReason;
    detail?: string;
    rerenderSurvived?: boolean;
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    scrollChanged: boolean;
  }>(`(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const target = ${JSON.stringify(targetSelector ?? null)};
    const expectedSnapshotId = ${JSON.stringify(expectedSnapshotId ?? null)};
    const y = ${JSON.stringify(step.y ?? null)};
    const deltaY = ${JSON.stringify(step.deltaY ?? null)};
    if (target) {
      const resolved = __belljarResolvePinned(target, expectedSnapshotId);
      if (!resolved.ok) {
        return {
          ok: false,
          reason: resolved.reason,
          detail: resolved.detail,
          scrollTop: 0,
          scrollHeight: 0,
          clientHeight: 0,
          scrollChanged: false,
        };
      }
      const el = resolved.entry.el;
      const before = Math.round(el.scrollTop);
      if (y !== null) {
        el.scrollTop = y;
        el.dispatchEvent(new Event("scroll", { bubbles: false }));
      } else if (deltaY !== null) {
        el.scrollTop += deltaY;
        el.dispatchEvent(new Event("scroll", { bubbles: false }));
      } else {
        el.scrollIntoView({ behavior: "instant", block: "center" });
      }
      const after = Math.round(el.scrollTop);
      return {
        ok: true,
        rerenderSurvived: Boolean(resolved.rerenderSurvived),
        scrollTop: after,
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
        scrollChanged: after !== before || y === 0,
      };
    }
    const doc = document.scrollingElement || document.documentElement;
    const before = Math.round(doc.scrollTop);
    if (y !== null) window.scrollTo(0, y);
    else if (deltaY !== null) window.scrollBy(0, deltaY);
    const after = Math.round(doc.scrollTop);
    return {
      ok: true,
      rerenderSurvived: false,
      scrollTop: after,
      scrollHeight: Math.round(doc.scrollHeight),
      clientHeight: Math.round(doc.clientHeight),
      scrollChanged: after !== before,
    };
  })()`);

  if (!res.ok) {
    throw new ActionRefusalError(
      res.reason ?? "target_not_found",
      res.detail ?? `scroll target not found: ${step.target}`,
    );
  }
  return {
    scrollTop: res.scrollTop,
    scrollHeight: res.scrollHeight,
    clientHeight: res.clientHeight,
    scrollChanged: res.scrollChanged,
    rerenderSurvived: Boolean(res.rerenderSurvived),
    pre,
  };
}

export function runReadOnlyProbe<T>(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  probe: ReadOnlyDomProbe,
): Promise<T> {
  return bridge
    ? bridge.runReadOnlyProbe<T>(probe)
    : control.evaluateIsolated<T>(buildReadOnlyProbeExpression(probe));
}

/** Ref table a probe resolves against: the same table this control's snapshots wrote. */
export function refScopeFor(control: BrowserControl, snapshotId: number | undefined): RefScope {
  if (control.role === "observer" || control.capability === "read") return { refs: "read_only" };
  return snapshotId === undefined ? { refs: "owner" } : { refs: "owner", snapshotId };
}

async function runRefProbe<T>(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  probe: Extract<ReadOnlyDomProbe, { kind: "selector_exists" | "extract" }>,
): Promise<T> {
  const res = await runReadOnlyProbe<RefProbeResult<T>>(control, bridge, probe);
  if (!res.ok) throw new ActionRefusalError(res.reason, res.detail);
  return res.value;
}

export async function executeWaitFor(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  step: Extract<ActionStep, { op: "waitFor" }>,
  scope: RefScope,
): Promise<boolean> {
  const timeoutMs = step.timeoutMs ?? 8_000;
  const deadline = Date.now() + timeoutMs;

  if (step.selector) {
    const probe: ReadOnlyDomProbe = { kind: "selector_exists", selector: step.selector, scope };
    while (Date.now() <= deadline) {
      if (await runRefProbe<boolean>(control, bridge, probe)) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (!(await runRefProbe<boolean>(control, bridge, probe))) {
      throw new Error(`waitFor selector timed out after ${timeoutMs}ms: ${step.selector}`);
    }
  }

  if (step.text) {
    const probe: ReadOnlyDomProbe = { kind: "text_includes", text: step.text };
    while (Date.now() <= deadline) {
      if (await runReadOnlyProbe<boolean>(control, bridge, probe)) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (!(await runReadOnlyProbe<boolean>(control, bridge, probe))) {
      throw new Error(`waitFor text timed out after ${timeoutMs}ms: ${step.text}`);
    }
  }

  if (step.networkIdle) {
    const remaining = Math.max(50, deadline - Date.now());
    const settled = await capture.waitForNetworkIdle(step.idleMs ?? 60, remaining);
    if (!settled) {
      throw new Error(`waitFor networkIdle timed out after ${timeoutMs}ms`);
    }
  }

  return true;
}

export function executeExtract(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  step: Extract<ActionStep, { op: "extract" }>,
  scope: RefScope,
): Promise<unknown> {
  return runRefProbe(control, bridge, {
    kind: "extract",
    scope,
    ...(step.schema ? { schema: step.schema } : {}),
    ...(step.selector ? { selector: step.selector } : {}),
    ...(step.all !== undefined ? { all: step.all } : {}),
  });
}

export async function executeEval(control: BrowserControl, fn: string): Promise<unknown> {
  const trimmed = fn.trim();
  const isFunction = trimmed.startsWith("(") || trimmed.startsWith("async") || trimmed.startsWith("function");
  const expr = isFunction
    ? `(() => { const __fn = (${trimmed}); return typeof __fn === "function" ? __fn() : __fn; })()`
    : trimmed;
  return control.evaluateIsolated(expr);
}

async function dispatchClickAt(bridge: CdpSessionBridge, rawX: number, rawY: number): Promise<void> {
  const x = Math.max(0, Math.round(rawX));
  const y = Math.max(0, Math.round(rawY));
  await bridge.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await bridge.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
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
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  point: { x: number; y: number },
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  assertPoint(point);
  if (!bridge) throw new ActionRefusalError("unsupported_op", "point targets need a CDP-backed control");
  const pre = await startGlobalPreObserver(control);
  const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }
  if (humanize?.pointer) {
    await humanizedClick(bridge, pointerFor(ctx), { cx: point.x, cy: point.y }, humanize, checkInterference);
  } else {
    await dispatchClickAt(bridge, point.x, point.y);
  }
  return { pre, rerenderSurvived: false };
}

/** Moves the pointer onto the target (or a point) so hover menus and tooltips open. */
export async function executeHover(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  target: string | { x: number; y: number },
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  humanize: ResolvedHumanizeConfig | null = null,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  let pre: PreActionState;
  let x: number;
  let y: number;
  let width: number | undefined;
  let height: number | undefined;
  let rerenderSurvived = false;
  if (typeof target === "string") {
    const info = await prepareActionableTarget(control, target, {
      timeoutMs,
      requireEnabled: false,
      requireHitTest: true,
      ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
    });
    if (!info.ok) throw new ActionRefusalError(info.reason, info.detail);
    ({ pre, rerenderSurvived } = info);
    x = info.cx;
    y = info.cy;
    width = info.width;
    height = info.height;
  } else {
    assertPoint(target);
    pre = await startGlobalPreObserver(control);
    ({ x, y } = target);
  }
  const checkInterference = () => assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  try {
    checkInterference();
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }
  if (bridge) {
    if (humanize?.pointer) {
      await humanizedHover(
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

/** Goes one entry back or forward in the active tab's history and waits until the page reports that URL. */
export async function executeHistory(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
  direction: "back" | "forward",
  timeoutMs: number,
): Promise<{ url: string; fromUrl: string }> {
  if (!bridge) throw new ActionRefusalError("unsupported_op", `${direction} needs a CDP-backed control`);
  const history = await bridge.send<{
    currentIndex?: number;
    entries?: Array<{ id?: number; url?: string }>;
  }>("Page.getNavigationHistory");
  const current = history.currentIndex ?? -1;
  const entries = history.entries ?? [];
  const entry = entries[direction === "back" ? current - 1 : current + 1];
  if (!entry || typeof entry.id !== "number") {
    throw new ActionRefusalError("target_not_found", `no ${direction} history entry`);
  }
  const fromUrl = entries[current]?.url ?? "";
  await bridge.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const loc = await runReadOnlyProbe<{ url: string }>(control, bridge, { kind: "page_location" }).catch(
      () => null,
    );
    if (loc && loc.url === entry.url) return { url: loc.url, fromUrl };
    if (Date.now() > deadline)
      throw new Error(`${direction} navigation to ${entry.url ?? ""} timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const MAX_UPLOAD_FILES = 20;

/**
 * Real paths of `files`, each an absolute path to a regular file inside one of `roots` (after symlinks
 * resolve). Any `..` segment, relative path, missing file, or path outside every root is refused.
 */
export function confineUploadPaths(files: unknown, roots: readonly string[] | undefined): string[] {
  const refuse = (detail: string): never => {
    throw new ActionRefusalError("upload_path_refused", detail);
  };
  if (!Array.isArray(files) || files.length === 0) refuse("upload needs at least one file");
  if ((files as unknown[]).length > MAX_UPLOAD_FILES)
    refuse(`upload accepts at most ${MAX_UPLOAD_FILES} files`);
  const realRoots = (roots ?? []).flatMap((root) => {
    try {
      return [realpathSync(root)];
    } catch {
      return [];
    }
  });
  if (realRoots.length === 0) refuse("no upload roots are configured for this session");
  return (files as unknown[]).map((file) => {
    if (typeof file !== "string" || file.length === 0 || file.includes("\0"))
      return refuse("upload paths must be strings");
    if (!isAbsolute(file)) return refuse(`upload path must be absolute: ${file}`);
    if (file.split(/[\\/]+/).includes("..")) return refuse(`upload path may not contain "..": ${file}`);
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return refuse(`upload file does not exist: ${file}`);
    }
    if (!realRoots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
      return refuse(`upload path is outside every allowed root: ${file}`);
    }
    if (!statSync(real).isFile()) return refuse(`upload path is not a regular file: ${file}`);
    return real;
  });
}

export async function executeUpload(
  control: BrowserControl,
  target: string,
  files: readonly string[],
  timeoutMs: number,
  expectedSnapshotId: number | undefined,
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq: number | undefined,
  mainControl: BrowserControl,
): Promise<{ pre: PreActionState; rerenderSurvived: boolean }> {
  // File inputs are routinely hidden behind a styled label, so only resolution and type are checked.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const check = await control.evaluateIsolated<{
      ok: boolean;
      reason?: ActionRefusalReason;
      detail?: string;
      retry?: boolean;
    }>(`(() => {
      ${ISOLATED_PRISTINE_DOM_HELPERS}
      const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
      if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail, retry: res.reason === "target_not_found" };
      const el = res.entry.el;
      if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") {
        return { ok: false, reason: "target_not_found", detail: "upload target is not an <input type=file>: " + ${JSON.stringify(target)} };
      }
      if (__pDisabled(el)) return { ok: false, reason: "target_disabled", detail: "upload target is disabled", retry: true };
      return { ok: true };
    })()`);
    if (check.ok) break;
    if (!check.retry || Date.now() > deadline) {
      throw new ActionRefusalError(
        check.reason ?? "target_not_found",
        check.detail ?? `upload target not found: ${target}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pre = await startGlobalPreObserver(control);
  try {
    assertHumanDidNotInterfere(ctx, startHumanSeq, expectedHumanSeq);
  } catch (err) {
    await disconnectActionObserver(control);
    throw err;
  }
  if (!mainControl.setFileInputFiles) {
    throw new ActionRefusalError("unsupported_op", "upload needs a CDP-backed control");
  }
  const element = `(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    const res = __belljarResolvePinned(${JSON.stringify(target)}, ${JSON.stringify(expectedSnapshotId ?? null)});
    if (!res.ok) return null;
    const el = res.entry.el;
    if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") return null;
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
    return el;
  })()`;
  const set = await mainControl.setFileInputFiles(
    element,
    files,
    isFrameScoped(control) ? control.frameIndex : undefined,
  );
  if (!set)
    throw new ActionRefusalError("target_not_found", `upload target is not an <input type=file>: ${target}`);
  return { pre, rerenderSurvived: false };
}
