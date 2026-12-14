// SPDX-License-Identifier: Apache-2.0
import { ISOLATED_PRISTINE_DOM_HELPERS } from "@belljar/engine/internal";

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
      if (__pTag(active) === "IFRAME") {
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

// Capture changes from before dispatch until settledPageExpression reads the result.
export const INSTALL_OBSERVER = `
  const observeAction = (el, target, expectedSnapshotId) => {
    try {
      if (globalThis.__belljarActionObs?.observer) {
        globalThis.__belljarActionObs.observer.disconnect();
      }
    } catch {}

    const targetRoot = el ? __pRootNode(el) : document;
    const targetDoc = el ? __pOwnerDoc(el) || document : document;
    const obsState = {
      observer: null,
      totalMutations: 0,
      lastMutMs: 0,
      onMut: null,
      targetEl: el,
      target,
      expectedSnapshotId,
      targetRoot,
      targetDoc,
    };
    if (typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver((records) => {
        const delta = records.length || 1;
        obsState.totalMutations += delta;
        obsState.lastMutMs = Date.now();
        if (obsState.onMut) obsState.onMut(delta);
      });
      const cfg = { childList: true, subtree: true, attributes: true, characterData: true };
      try {
        const topRoot = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
        if (topRoot) obs.observe(topRoot, cfg);
      } catch {}
      if (targetRoot && targetRoot !== document) {
        try { obs.observe(targetRoot, cfg); } catch {}
      }
      if (targetDoc && targetDoc !== document) {
        try {
          const tdRoot = __belljarP.docElement ? __belljarP.docElement.call(targetDoc) : targetDoc.documentElement;
          if (tdRoot) obs.observe(tdRoot, cfg);
        } catch {}
      }
      obsState.observer = obs;
    }
    globalThis.__belljarActionObs = obsState;

    return obsState;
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

      // Verify ancestor iframes are not occluded in their parent documents.
      let px = r2.localCx;
      let py = r2.localCy;
      for (let fi = entry.frameChain.length - 1; fi >= 0; fi--) {
        const frameEl = entry.frameChain[fi];
        const fr = __pRect(frameEl);
        px += fr.left;
        py += fr.top;
        const frameDoc = __pOwnerDoc(frameEl) || document;
        const frameHit = drillHit(frameDoc, px, py);
        if (frameHit && !isSameOrDescendant(frameEl, frameHit)) {
          return {
            ok: false,
            reason: "target_occluded",
            detail: "Target iframe occluded by " + describeEl(frameHit),
          };
        }
      }

      const ownerDoc = __pOwnerDoc(el) || document;
      const hit = drillHit(ownerDoc, r2.localCx, r2.localCy);
      const hitLabelForTarget = hit && __pTag(hit) === "LABEL" && hit.control === el;
      if (!hit || (!isSameOrDescendant(el, hit) && !hitLabelForTarget)) {
        return {
          ok: false,
          reason: "target_occluded",
          detail: "Target occluded by " + describeEl(hit),
        };
      }
    };
`;

// Resolves once no significant mutation burst arrived for `quietMs`, or at `maxMs`. A burst is significant
// when the mutations of the trailing `windowMs` exceed 1% of the page's nodes, so live tickers on big pages
// never starve settlement while any change on a small page restarts the quiet timer.
const WAIT_QUIET = `
  const __belljarWaitQuiet = (obsState, windowMs, quietMs, maxMs) => new Promise((resolve) => {
    const start = Date.now();
    const countNodes = () => Math.max(1, document.querySelectorAll ? document.querySelectorAll("*").length : 1);
    let totalNodes = countNodes();
    let countedAt = start;
    const recent = [];
    let done = false;
    let quietTimer = null;
    let localObs = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      if (obsState && obsState.onMut === onMut) obsState.onMut = null;
      if (localObs) localObs.disconnect();
      resolve(Date.now() - start);
    };
    const arm = () => {
      clearTimeout(quietTimer);
      const left = maxMs - (Date.now() - start);
      if (left <= 0) finish();
      else quietTimer = setTimeout(finish, Math.min(quietMs, left));
    };
    const onMut = (delta) => {
      if (done) return;
      const now = Date.now();
      recent.push([now, delta]);
      while (recent.length > 0 && now - recent[0][0] >= windowMs) recent.shift();
      if (now - countedAt >= windowMs) {
        totalNodes = countNodes();
        countedAt = now;
      }
      let burst = 0;
      for (const entry of recent) burst += entry[1];
      if (burst > totalNodes * 0.01) arm();
    };
    const hardTimer = setTimeout(finish, maxMs);
    if (obsState) {
      obsState.onMut = onMut;
    } else {
      localObs = new MutationObserver((records) => onMut(records.length || 1));
      try {
        const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
        if (root) localObs.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
      } catch {}
    }
    arm();
  });
`;

/** Helpers every action op may use; installed once per isolated world by the action library. */
export const ACTION_PRELUDE = `${ACTIVE_ELEMENT_HELPER}${INSTALL_OBSERVER}${HIT_TEST}${WAIT_QUIET}`;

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
}

export function targetArgs(target: string, options: TargetOptions) {
  return {
    target,
    expectedSnapshotId: options.expectedSnapshotId ?? null,
    requireEnabled: options.requireEnabled,
    requireHitTest: options.requireHitTest,
    stabilityMs: options.stabilityMs ?? 32,
  };
}

export const TARGET_OP = `async (a) => {
    const { target, expectedSnapshotId, requireEnabled, requireHitTest, stabilityMs } = a;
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
    if (stabilityMs > 0) {
      await new Promise((r) => setTimeout(r, stabilityMs));
    }
    if (!__pConnected(el)) {
      return { ok: false, reason: "node_detached", detail: "Target detached during stability check: " + target };
    }
    if (requireEnabled && __pDisabled(el)) {
      return { ok: false, reason: "target_disabled", detail: "Target became disabled: " + target };
    }
    if (!__pStrictlyVisible(el)) {
      return { ok: false, reason: "target_invisible", detail: "Target became invisible: " + target };
    }

    const r2 = __belljarViewportRect(entry);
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
    if (requireHitTest) {
      const refusal = checkHit(entry, r2);
      if (refusal) return refusal;
    }

    const { targetRoot, targetDoc } = observeAction(el, target, expectedSnapshotId);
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
  settleEnabled: boolean;
  windowMs: number;
  effectiveMaxMs: number;
  /** One quiet window settles when nothing is in flight; otherwise two. */
  networkSilent: boolean;
}

export const SETTLE_OP = `async (a) => {
    const obsState = globalThis.__belljarActionObs || null;
    const maxMs = a.effectiveMaxMs;
    if (a.settleEnabled && maxMs > 0 && typeof MutationObserver !== "undefined") {
      await __belljarWaitQuiet(obsState, a.windowMs, a.windowMs * (a.networkSilent ? 1 : 2), maxMs);
    }

    let totalMutations = 0;
    let targetConnected = false;
    let targetValue;
    let targetChecked;
    let extraRoot = null;
    if (obsState) {
      totalMutations = obsState.totalMutations || 0;
      try { if (obsState.observer) obsState.observer.disconnect(); } catch {}
      let el = obsState.targetEl;
      if (el && !__pConnected(el) && obsState.target) {
        const postResolved = __belljarResolvePinned(obsState.target, obsState.expectedSnapshotId ?? null);
        if (postResolved.ok && postResolved.entry?.el) {
          el = postResolved.entry.el;
        }
      }
      if (el) {
        targetConnected = __pConnected(el);
        if (targetConnected) {
          const tag = __pTag(el).toLowerCase();
          if (tag === "input" || tag === "textarea" || tag === "select") {
            targetValue = __pVal(el);
          }
          const role = __pInferRole(el);
          if (role === "checkbox" || role === "radio" || role === "switch") {
            targetChecked = __pChecked(el);
          }
        }
      }
      extraRoot = obsState.targetRoot && obsState.targetRoot !== document ? obsState.targetRoot : obsState.targetDoc;
      globalThis.__belljarActionObs = null;
    }

    return {
      url: location.href,
      title: document.title || "",
      activeElementDesc: __belljarActiveDesc(),
      targetConnected,
      ...(targetValue !== undefined ? { targetValue } : {}),
      ...(targetChecked !== undefined ? { targetChecked } : {}),
      totalMutations,
      domDigest: __belljarDomDigest(extraRoot && extraRoot !== document ? extraRoot : null),
      observerPresent: Boolean(obsState),
    };
  }`;

/** The settle eval for controls without the action library, or when a fused snapshot rides along. */
export function settledPageExpression(args: SettleArgs, snapshotExpression?: string): string {
  const tail = snapshotExpression
    ? `const snapStart = performance.now();
    const snapRaw = ${snapshotExpression};
    __result.snapshot = { raw: snapRaw, ms: performance.now() - snapStart };`
    : "";
  return opExpression(SETTLE_OP, args, tail);
}

export const PRE_OBSERVER_OP = `() => {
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

export const DISCONNECT_OBSERVER_OP = `() => {
    try {
      if (globalThis.__belljarActionObs?.observer) {
        globalThis.__belljarActionObs.observer.disconnect();
      }
      globalThis.__belljarActionObs = null;
    } catch {}
  }`;
