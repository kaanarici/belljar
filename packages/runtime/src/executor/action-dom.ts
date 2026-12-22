// SPDX-License-Identifier: Apache-2.0
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";
import { INSTALL_OBSERVER, LAYOUT_STATE_HELPER, WAIT_PREDICATE_OP } from "./action-dom-observers.ts";

export { INSTALL_OBSERVER, WAIT_PREDICATE_OP };

// These expressions run together in the target document's isolated world.
export const ACTIVE_ELEMENT_HELPER = `
const __belljarActiveDesc = () => {
  try {
    let active = __belljarP.docActiveElement ? __belljarP.docActiveElement.call(document) : document.activeElement;
    let depth = 0;
    while (active && depth < 10) {
      depth++;
      const sr = __pShadow(active);
      if (sr) {
        const inner = __belljarP.shadowActiveElement ? __belljarP.shadowActiveElement.call(sr) : sr.activeElement;
        if (inner && inner !== active) { active = inner; continue; }
      }
      if (__pTag(active) === "IFRAME" || __pTag(active) === "FRAME") {
        const doc = __pIframeDoc(active);
        const inner = doc ? (__belljarP.docActiveElement ? __belljarP.docActiveElement.call(doc) : doc.activeElement) : null;
        if (inner && inner !== active) { active = inner; continue; }
      }
      break;
    }
    if (!active) return "";
    const tag = __pTag(active);
    const id = __pId(active);
    const name = __pAttr(active, "name") || "";
    const sym = active[__belljarP.refSymbol]?.ref || "";
    return tag + "#" + id + "@" + name + ":" + sym;
  } catch {
    return "";
  }
};

const __belljarDomDigest = (extraRoot) => {
  try {
    const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
    const baseText = body ? __pText(body) : "";
    const baseCount = document.querySelectorAll ? document.querySelectorAll("*").length : 0;
    let extra = "";
    if (extraRoot && extraRoot !== document) {
      const eText = extraRoot.body ? __pText(extraRoot.body) : __pText(extraRoot);
      const eCount = extraRoot.querySelectorAll ? extraRoot.querySelectorAll("*").length : 0;
      extra = "|" + eCount + ":" + eText.length + ":" + eText.slice(0, 120) + ":" + eText.slice(-120);
    }
    return baseCount + ":" + baseText.length + ":" + baseText.slice(0, 120) + ":" + baseText.slice(-120) + extra;
  } catch {
    return "";
  }
};
`;

// Check the hit in the element's own document and every containing frame.
const HIT_TEST = `
    const checkHit = (entry, r2) => {
      const el = entry.el;
      const describeEl = (node) => {
        if (!node) return "none";
        const t = __pTag(node).toLowerCase() || "node";
        const id = __pId(node);
        const cls = __pAttr(node, "class") || "";
        return t + (id ? "#" + id : "") + (cls ? "." + cls.trim().split(/\\s+/).slice(0, 2).join(".") : "");
      };

      const isSameOrDescendant = (ancestor, node) => {
        let cur = node;
        let guard = 0;
        while (cur && guard < 64) {
          guard++;
          if (cur === ancestor) return true;
          const parent = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
          if (parent) {
            cur = parent;
          } else if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) {
            cur = __belljarP.shadowHost ? __belljarP.shadowHost.call(cur) : cur.host;
          } else {
            break;
          }
        }
        return false;
      };

      const drillHit = (doc, x, y) => {
        if (!doc) return null;
        let hit = null;
        try {
          hit = __belljarP.docElementFromPoint ? __belljarP.docElementFromPoint.call(doc, x, y) : doc.elementFromPoint(x, y);
        } catch {
          return null;
        }
        let depth = 0;
        while (hit && depth < 12) {
          depth++;
          const sr = __pShadow(hit);
          if (!sr) break;
          let inner = null;
          try {
            inner = __belljarP.shadowElementFromPoint
              ? __belljarP.shadowElementFromPoint.call(sr, x, y)
              : (typeof sr.elementFromPoint === "function" ? sr.elementFromPoint(x, y) : null);
          } catch {
            break;
          }
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      };

      let px = r2.localCx;
      let py = r2.localCy;
      for (let fi = entry.frameChain.length - 1; fi >= 0; fi--) {
        const frameEl = entry.frameChain[fi];
        const fr = __pRect(frameEl);
        const inner = __pFrameInset(frameEl);
        px += fr.left + inner.x;
        py += fr.top + inner.y;
        const frameDoc = __pOwnerDoc(frameEl) || document;
        const frameHit = drillHit(frameDoc, px, py);
        if (frameHit && !isSameOrDescendant(frameEl, frameHit)) {
          return { ok: false, reason: "target_occluded", detail: "Target iframe occluded by " + describeEl(frameHit) };
        }
      }

      const ownerDoc = __pOwnerDoc(el) || document;
      const hit = drillHit(ownerDoc, r2.localCx, r2.localCy);
      const hitLabelForTarget = hit && __pTag(hit) === "LABEL" && hit.control === el;
      if (!hit || (!isSameOrDescendant(el, hit) && !hitLabelForTarget)) {
        return { ok: false, reason: "target_occluded", detail: "Target occluded by " + describeEl(hit) };
      }
    };

    const hasRunningAnimation = (el) => {
      let cur = el;
      let depth = 0;
      while (cur && depth < 12) {
        depth++;
        if (typeof cur.getAnimations === "function") {
          try {
            const anims = cur.getAnimations();
            for (let i = 0; i < anims.length; i++) {
              if (anims[i] && anims[i].playState === "running") return true;
            }
          } catch {}
        }
        cur = cur.parentElement;
      }
      return false;
    };

    const recentlyMutated = (layout, el, windowMs) => {
      const now = performance.now();
      let cur = el;
      let depth = 0;
      while (cur && depth < 12) {
        depth++;
        const t = layout.layoutMut.get(cur);
        if (t !== undefined && now - t <= windowMs) return true;
        cur = cur.parentElement;
      }
      return false;
    };
`;

/** Helpers every action op may use; installed once per isolated world by the action library. */
export const ACTION_PRELUDE = `${ACTIVE_ELEMENT_HELPER}${LAYOUT_STATE_HELPER}${INSTALL_OBSERVER}${HIT_TEST}`;

/** A one-shot isolated eval of `fnSource(args)` for controls without the installed action library. */
export function opExpression(fnSource: string, args: unknown, tail = ""): string {
  return `(async () => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    ${ACTION_PRELUDE}
    const __result = await (${fnSource})(${JSON.stringify(args ?? {})});
    ${tail}
    return __result;
  })()`;
}

export interface TargetOptions {
  timeoutMs: number;
  requireEnabled: boolean;
  requireHitTest: boolean;
  expectedSnapshotId?: number;
  stabilityMs?: number;
  /** A mouse press on the target follows; keep it from the page if the target is gone by then. "quiet" does not report it. */
  press?: "report" | "quiet";
}

export function targetArgs(target: string, options: TargetOptions) {
  return {
    target,
    expectedSnapshotId: options.expectedSnapshotId ?? null,
    requireEnabled: options.requireEnabled,
    requireHitTest: options.requireHitTest,
    stabilityMs: options.stabilityMs ?? 32,
    press: options.press ?? null,
  };
}

export const TARGET_OP = `async (a) => {
    const { target, expectedSnapshotId, requireEnabled, requireHitTest, stabilityMs } = a;
    const layout = ensureLayoutState();
    const resolved = __belljarResolvePinned(target, expectedSnapshotId);
    if (!resolved.ok) {
      const immediateRefusal =
        resolved.reason === "stale_snapshot" ||
        resolved.reason === "ambiguous_ref" ||
        resolved.reason === "node_detached";
      return { ok: false, reason: resolved.reason, detail: resolved.detail, immediateRefusal };
    }

    const entry = resolved.entry;
    const el = entry.el;
    const tag = __pTag(el).toLowerCase();

    if (!__pConnected(el)) {
      return { ok: false, reason: "node_detached", detail: "Target node is detached: " + target, immediateRefusal: target.startsWith("@e") };
    }
    if (requireEnabled && __pDisabled(el)) {
      return { ok: false, reason: "target_disabled", detail: "Target is disabled: " + target };
    }
    if (!__pStrictlyVisible(el)) {
      return { ok: false, reason: "target_invisible", detail: "Target is not visible: " + target };
    }

    try {
      if (__belljarP.scrollIntoView) {
        __belljarP.scrollIntoView.call(el, { behavior: "instant", block: "center", inline: "center" });
      } else {
        el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      }
    } catch {}

    const r1 = __belljarViewportRect(entry);
    if (r1.width <= 0 || r1.height <= 0) {
      return { ok: false, reason: "target_invisible", detail: "Target has zero bounding box: " + target };
    }

    // Evidence-gated stability (P19 Arm B2): skip the 32 ms two-sample wait when the node matches
    // its verified stationary rect within 1 px, has no running animations, was not recently mutated,
    // and was not just rebound across a rerender.
    const prevRect = layout.rects.get(el) || entry.pinnedRect || null;
    const rectMatchesPrev =
      prevRect !== null &&
      Math.abs(r1.x - prevRect.x) <= 1 &&
      Math.abs(r1.y - prevRect.y) <= 1 &&
      Math.abs(r1.width - prevRect.width) <= 1 &&
      Math.abs(r1.height - prevRect.height) <= 1;
    const needStabilityWait =
      stabilityMs > 0 &&
      !(rectMatchesPrev && !hasRunningAnimation(el) && !recentlyMutated(layout, el, 50) && !resolved.rerenderSurvived);

    let r2 = r1;
    if (needStabilityWait) {
      await new Promise((r) => setTimeout(r, stabilityMs));
      if (!__pConnected(el)) {
        return { ok: false, reason: "node_detached", detail: "Target detached during stability check: " + target };
      }
      if (requireEnabled && __pDisabled(el)) {
        return { ok: false, reason: "target_disabled", detail: "Target became disabled: " + target };
      }
      if (!__pStrictlyVisible(el)) {
        return { ok: false, reason: "target_invisible", detail: "Target became invisible: " + target };
      }
      r2 = __belljarViewportRect(entry);
      const stable =
        r2.width > 0 &&
        r2.height > 0 &&
        Math.abs(r1.x - r2.x) <= 1 &&
        Math.abs(r1.y - r2.y) <= 1 &&
        Math.abs(r1.width - r2.width) <= 1 &&
        Math.abs(r1.height - r2.height) <= 1;
      if (!stable) {
        return { ok: false, reason: "target_unstable", detail: "Target bounding rect moved across 32ms sample: " + target };
      }
    }
    if (requireHitTest) {
      const refusal = checkHit(entry, r2);
      if (refusal) return refusal;
    }

    layout.rects.set(el, { x: r2.x, y: r2.y, width: r2.width, height: r2.height });

    const ambientResourcePaths = collectAmbientResources(layout);
    const ambientNavSeen = layout.ambientNavCount > 0;
    const { targetRoot, targetDoc } = observeAction(el, target, expectedSnapshotId, a.press ? { entry, rect: r2, report: a.press === "report" } : null);
    const targetRole = __pInferRole(el);
    const targetType = tag === "input" ? (__pAttr(el, "type") || "text").toLowerCase() : "";
    const targetIsCheckboxLike =
      targetRole === "checkbox" ||
      targetRole === "radio" ||
      targetRole === "switch" ||
      (tag === "input" && (targetType === "checkbox" || targetType === "radio"));
    const targetEditable =
      tag === "textarea" ||
      tag === "select" ||
      __pAttr(el, "contenteditable") === "true" ||
      (tag === "input" &&
        targetType !== "button" &&
        targetType !== "submit" &&
        targetType !== "reset" &&
        targetType !== "checkbox" &&
        targetType !== "radio");

    const { targetHasInlineHandler, targetHasNativeAction, targetIsAnchorLink, targetIsFormSubmit } =
      inspectTargetActivation(el);

    const pre = {
      url: location.href,
      activeElementDesc: __belljarActiveDesc(),
      targetTag: tag,
      targetType,
      targetRole,
      targetValue: __pVal(el),
      targetChecked: __pChecked(el),
      targetEditable,
      targetIsCheckboxLike,
      targetIsPassword: tag === "input" && targetType === "password",
      targetHasInlineHandler,
      targetHasNativeAction,
      targetIsAnchorLink,
      targetIsFormSubmit,
      targetInSubframe: Boolean(targetDoc && targetDoc !== document),
      ambientResourcePaths,
      ambientNavSeen,
      domDigest: __belljarDomDigest(targetRoot !== document ? targetRoot : targetDoc),
    };
    return {
      ok: true,
      rerenderSurvived: Boolean(resolved.rerenderSurvived),
      cx: r2.cx,
      cy: r2.cy,
      width: r2.width,
      height: r2.height,
      tag,
      pre,
    };
  }`;

export interface SettleArgs {
  /** Disconnect and clear the action observer after readback (default true). */
  disconnect?: boolean;
  /** When `disconnect` is false, still disconnect if checkbox/value/focus already changed. */
  disconnectIfDirectChange?: {
    preChecked: boolean;
    preValue: string;
    preActive: string;
    checkFocus: boolean;
    isCheckboxLike: boolean;
  };
}

/** Immediate post-action DOM readback with zero fixed timers. */
export const SETTLE_OP = `async (a) => {
    const obsState = globalThis.__belljarActionObs || null;
    let disconnect = !a || a.disconnect !== false;
    let totalMutations = 0;
    let causalMutations = 0;
    let persistentDomChanged = false;
    let urlChangedInInputTurn = false;
    let invalidEventFired = false;
    let submitEventFired = false;
    let inputWindows = [];
    let targetConnected = false;
    let targetValue;
    let targetChecked;
    let extraRoot = null;
    const activeElementDesc = __belljarActiveDesc();
    if (obsState) {
      totalMutations = obsState.totalMutations || 0;
      causalMutations = obsState.causalMutations || 0;
      persistentDomChanged = hasPersistentCausalDomChange(obsState);
      urlChangedInInputTurn = Boolean(obsState.urlChangedInInputTurn);
      invalidEventFired = Boolean(obsState.invalidEventFired);
      submitEventFired = Boolean(obsState.submitEventFired);
      inputWindows = obsState.inputWindows;
      let el = obsState.targetEl;
      if (el && !__pConnected(el) && obsState.target) {
        const postResolved = __belljarResolvePinned(obsState.target, obsState.expectedSnapshotId ?? null);
        if (postResolved.ok && postResolved.entry?.el) el = postResolved.entry.el;
      }
      if (el) {
        targetConnected = __pConnected(el);
        if (targetConnected) {
          const tag = __pTag(el).toLowerCase();
          if (tag === "input" || tag === "textarea" || tag === "select") targetValue = __pVal(el);
          const role = __pInferRole(el);
          if (role === "checkbox" || role === "radio" || role === "switch") targetChecked = __pChecked(el);
        }
      }
      extraRoot = obsState.targetRoot && obsState.targetRoot !== document ? obsState.targetRoot : obsState.targetDoc;
      if (!disconnect && a?.disconnectIfDirectChange) {
        const d = a.disconnectIfDirectChange;
        const cFlip = d.isCheckboxLike && targetChecked !== undefined && targetChecked !== d.preChecked;
        const vFlip = targetValue !== undefined && targetValue !== d.preValue;
        const fFlip = d.checkFocus && Boolean(activeElementDesc && activeElementDesc !== d.preActive);
        if (cFlip || vFlip || fFlip) disconnect = true;
      }
      if (disconnect) {
        cleanupActionObs(obsState);
        globalThis.__belljarActionObs = null;
        const layout = ensureLayoutState();
        layout.actionActive = false;
        layout.idleSinceTime = typeof performance !== "undefined" ? performance.now() : 0;
      }
    } else if (disconnect) {
      const layout = ensureLayoutState();
      layout.actionActive = false;
      layout.idleSinceTime = typeof performance !== "undefined" ? performance.now() : 0;
    }

    return {
      url: location.href,
      title: document.title || "",
      activeElementDesc,
      targetConnected,
      ...(targetValue !== undefined ? { targetValue } : {}),
      ...(targetChecked !== undefined ? { targetChecked } : {}),
      totalMutations,
      causalMutations,
      persistentDomChanged,
      urlChangedInInputTurn,
      invalidEventFired,
      submitEventFired,
      ...obsState?.press?.verdict(),
      inputWindows,
      domDigest: __belljarDomDigest(extraRoot && extraRoot !== document ? extraRoot : null),
      observerPresent: Boolean(obsState),
    };
  }`;

/** The post-state readback eval for controls without the action library, or when a fused snapshot rides along. */
export function settledPageExpression(args: SettleArgs, snapshotExpression?: string): string {
  const tail = snapshotExpression
    ? `const snapStart = performance.now();
    const snapRaw = ${snapshotExpression};
    __result.snapshot = { raw: snapRaw, ms: performance.now() - snapStart };`
    : "";
  return opExpression(SETTLE_OP, args, tail);
}

export const PRE_OBSERVER_OP = `() => {
    const layout = ensureLayoutState();
    const ambientResourcePaths = collectAmbientResources(layout);
    const ambientNavSeen = layout.ambientNavCount > 0;
    observeAction(null);
    return {
      url: location.href,
      activeElementDesc: __belljarActiveDesc(),
      targetTag: "",
      targetType: "",
      targetRole: "",
      targetValue: "",
      targetChecked: false,
      targetEditable: false,
      targetIsCheckboxLike: false,
      targetIsPassword: false,
      ambientResourcePaths,
      ambientNavSeen,
      domDigest: __belljarDomDigest(null),
    };
  }`;

export const POST_NAV_OP = `() => ({
    readyState: document.readyState || "",
    url: location.href,
    title: document.title || "",
    activeElementDesc: __belljarActiveDesc(),
    domDigest: __belljarDomDigest(null),
  })`;

/** Tells the guard where the press will land, in top-level viewport coordinates. */
export const AIM_PRESS_OP = `(a) => { globalThis.__belljarActionObs?.press?.aim(a.x, a.y); }`;

export const DISCONNECT_OBSERVER_OP = `() => {
    const verdict = globalThis.__belljarActionObs?.press?.verdict() ?? {};
    try {
      cleanupActionObs(globalThis.__belljarActionObs);
      globalThis.__belljarActionObs = null;
      const layout = ensureLayoutState();
      layout.actionActive = false;
      layout.idleSinceTime = typeof performance !== "undefined" ? performance.now() : 0;
    } catch {}
    return verdict;
  }`;
