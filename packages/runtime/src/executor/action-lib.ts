// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { isolatedModuleCaller } from "../cdp-bridge.ts";
import {
  ACTION_PRELUDE,
  AIM_PRESS_OP,
  DISCONNECT_OBSERVER_OP,
  opExpression,
  POST_NAV_OP,
  PRE_OBSERVER_OP,
  SETTLE_OP,
  TARGET_OP,
  WAIT_PREDICATE_OP,
} from "./action-dom.ts";

/** A control whose isolated evals run inside one cross-origin frame; input still goes to the top page. */
export interface FrameScopedControl extends Contracts.BrowserControl {
  readonly frameIndex: number;
  /** The frame's content-box origin in top-level viewport coordinates. */
  readonly frameOffset: { readonly x: number; readonly y: number };
  /** Whether the top page hit-tests `(x, y)` onto a frame boundary rather than an overlay. */
  frameHitTest(x: number, y: number): Promise<boolean>;
}

export function isFrameScoped(control: Contracts.BrowserControl): control is FrameScopedControl {
  return typeof (control as Partial<FrameScopedControl>).frameIndex === "number";
}

const RESOLVE = `const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);`;

// Fill in three phases: focus and select, confirm what keyboard input wrote, or write through the setter.
const FILL_OP = `(a) => {
    ${RESOLVE}
    if (a.phase === "prepare") {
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
    }
    if (a.phase === "sync") {
      if (!res.ok) return { ok: false, rerenderSurvived: false };
      const el = res.entry.el;
      if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
      if (__pVal(el) === a.value) {
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        return { ok: true, rerenderSurvived: Boolean(res.rerenderSurvived) };
      }
      return { ok: false, rerenderSurvived: Boolean(res.rerenderSurvived) };
    }
    if (!res.ok) return { ok: false, rerenderSurvived: false, reason: res.reason, detail: res.detail };
    const el = res.entry.el;
    el.focus();
    const proto = __pTag(el) === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(el, a.value);
    } else {
      el.value = a.value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    let finalEl = el;
    let survived = Boolean(res.rerenderSurvived);
    if (!__pConnected(finalEl)) {
      const postRes = __belljarResolvePinned(a.target, a.snapshotId ?? null);
      if (postRes.ok) {
        finalEl = postRes.entry.el;
        survived = survived || Boolean(postRes.rerenderSurvived);
      } else {
        return { ok: false, rerenderSurvived: survived, reason: postRes.reason, detail: postRes.detail };
      }
    }
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = finalEl;
    return { ok: true, rerenderSurvived: survived };
  }`;

const SELECT_OP = `(a) => {
    const resolved = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!resolved.ok) return { ok: false, error: "target disappeared" };
    const el = resolved.entry.el;
    if (__pTag(el) !== "SELECT") return { ok: false, error: "target is not a <select>" };
    const wanted = a.value;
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
  }`;

// Read and write through the same pinned element. The wheel path samples without mutating.
const SCROLL_OP = `(a) => {
    const { target, y, deltaY, mode } = a;
    const resolved = target ? __belljarResolvePinned(target, a.snapshotId ?? null) : null;
    if (resolved && !resolved.ok) return { ok: false, reason: resolved.reason, detail: resolved.detail };
    const el = resolved ? resolved.entry.el : document.scrollingElement || document.documentElement;
    const before = Math.round(el.scrollTop);
    if (mode === "apply") {
      if (target) {
        if (y !== null || deltaY !== null) {
          if (y !== null) el.scrollTop = y;
          else el.scrollTop += deltaY;
          el.dispatchEvent(new Event("scroll", { bubbles: false }));
        } else el.scrollIntoView({ behavior: "instant", block: "center" });
      } else if (y !== null) window.scrollTo(0, y);
      else if (deltaY !== null) window.scrollBy(0, deltaY);
    }
    const after = Math.round(el.scrollTop);
    return {
      ok: true,
      scrollTop: after,
      scrollHeight: Math.round(el.scrollHeight),
      clientHeight: Math.round(el.clientHeight),
      rerenderSurvived: Boolean(resolved?.rerenderSurvived),
      scrollChanged: after !== before || Boolean(target && y === 0),
      ...(mode === "locate" && resolved ? { rect: __belljarViewportRect(resolved.entry) } : {}),
    };
  }`;

// Whether focus (through shadow roots and same-origin frames) still sits on the pinned target.
const IS_FOCUSED_OP = `(a) => {
    ${RESOLVE}
    if (!res.ok) return false;
    let active = document.activeElement;
    for (;;) {
      const inner = active?.shadowRoot?.activeElement ?? (active?.contentDocument?.activeElement || null);
      if (!inner || inner === active) break;
      active = inner;
    }
    return active === res.entry.el;
  }`;

const FOCUS_OP = `(a) => {
    ${RESOLVE}
    if (!res.ok) return false;
    const el = res.entry.el;
    el.focus();
    if (a.caretToEnd && typeof el.setSelectionRange === "function" && typeof __pVal(el) === "string") {
      try { const n = __pVal(el).length; el.setSelectionRange(n, n); } catch {}
    }
    return true;
  }`;

const CLICK_OP = `(a) => {
    ${RESOLVE}
    if (!res.ok) return false;
    const obs = globalThis.__belljarActionObs;
    if (obs) {
      obs.urlBeforeInput = typeof location !== "undefined" ? location.href : obs.urlBeforeInput;
      obs.inInputTurn = true;
    }
    res.entry.el.click();
    if (obs) {
      if (typeof location !== "undefined" && location.href !== obs.urlBeforeInput) {
        obs.urlChangedInInputTurn = true;
      }
      const endTurn = () => { obs.inInputTurn = false; };
      if (typeof queueMicrotask === "function") queueMicrotask(() => queueMicrotask(endTurn));
      else Promise.resolve().then(() => Promise.resolve().then(endTurn));
    }
    return true;
  }`;

// File inputs are routinely hidden behind a styled label, so only resolution and type are checked.
const UPLOAD_CHECK_OP = `(a) => {
    ${RESOLVE}
    if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail, retry: res.reason === "target_not_found" };
    const el = res.entry.el;
    if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") {
      return { ok: false, reason: "target_not_found", detail: "upload target is not an <input type=file>: " + a.target };
    }
    if (__pDisabled(el)) return { ok: false, reason: "target_disabled", detail: "upload target is disabled", retry: true };
    return { ok: true };
  }`;

// Top-page hit test: the point must land on an <iframe> (through same-origin frames), not an overlay.
const FRAME_HIT_OP = `(a) => {
    let doc = document;
    let px = a.x;
    let py = a.y;
    for (let depth = 0; depth < 8 && doc; depth++) {
      const hit = __belljarP.docElementFromPoint ? __belljarP.docElementFromPoint.call(doc, px, py) : doc.elementFromPoint(px, py);
      const hitTag = hit ? __pTag(hit) : "";
      if (!hit || (hitTag !== "IFRAME" && hitTag !== "FRAME")) return false;
      const inner = __pIframeDoc(hit);
      if (!inner) return true;
      const r = __pRect(hit);
      px -= r.left;
      py -= r.top;
      doc = inner;
    }
    return false;
  }`;

const ACTION_OPS = {
  target: TARGET_OP,
  aimPress: AIM_PRESS_OP,
  settle: SETTLE_OP,
  waitPredicate: WAIT_PREDICATE_OP,
  preObserver: PRE_OBSERVER_OP,
  postNav: POST_NAV_OP,
  disconnectObserver: DISCONNECT_OBSERVER_OP,
  isFocused: IS_FOCUSED_OP,
  fill: FILL_OP,
  select: SELECT_OP,
  scroll: SCROLL_OP,
  focus: FOCUS_OP,
  click: CLICK_OP,
  uploadCheck: UPLOAD_CHECK_OP,
  frameHit: FRAME_HIT_OP,
} as const;

export type ActionOp = keyof typeof ACTION_OPS;

/** Pristine helpers the ops read from the engine's installed `dom` module instead of re-declaring them. */
const DOM_IMPORTS = [
  "__belljarP",
  "__pTag",
  "__pId",
  "__pAttr",
  "__pConnected",
  "__pText",
  "__pShadow",
  "__pOwnerDoc",
  "__pRootNode",
  "__pRect",
  "__pIframeDoc",
  "__pVal",
  "__pChecked",
  "__pDisabled",
  "__pStrictlyVisible",
  "__pInferRole",
  "__pIsInteractive",
  "__pLabelFor",
  "__pNodeValue",
  "__pRowTextNodes",
  "__pRowContainer",
  "__pFrameInset",
  "__belljarViewportRect",
  "__belljarResolvePinned",
];

export const ACTION_MODULE_KEY = "action";

/** Isolated-world module installer: reads `dom` helpers once at install and returns frozen action ops. */
export const ACTION_LIB_SOURCE = `(() => {
  const D = globalThis[Symbol.for("belljar.isolated.dom")];
  const { ${DOM_IMPORTS.join(", ")} } = D;
  ${ACTION_PRELUDE}
  return Object.freeze({
    ${Object.entries(ACTION_OPS)
      .map(([name, source]) => `${name}: ${source}`)
      .join(",\n    ")}
  });
})()`;

/**
 * Runs action op `op` through the installed action library when the engine offers one, else as a one-shot
 * isolated eval. Cross-origin frame controls always take the eval path, which runs inside their frame.
 */
export function callAction<T>(control: Contracts.BrowserControl, op: ActionOp, args?: unknown): Promise<T> {
  const call = isFrameScoped(control) ? null : isolatedModuleCaller(control);
  return call
    ? call<T>(ACTION_MODULE_KEY, ACTION_LIB_SOURCE, op, args ?? {})
    : control.evaluateIsolated<T>(opExpression(ACTION_OPS[op], args));
}
