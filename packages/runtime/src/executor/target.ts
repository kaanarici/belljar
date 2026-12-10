import type {
  ActionRefusalReason,
  ActionStep,
  ActionTarget,
  BrowserControl,
  SecretResolver,
} from "@belljar/contracts";
import { ISOLATED_PRISTINE_DOM_HELPERS, type RawSnapshotResult } from "@belljar/engine/internal";
import type { IdempotencyLedger } from "./idempotency.ts";

export class ActionRefusalError extends Error {
  readonly code = "ACTION_REFUSED";
  readonly reason: ActionRefusalReason;

  constructor(reason: ActionRefusalReason, detail: string) {
    super(detail);
    this.name = "ActionRefusalError";
    this.reason = reason;
  }
}

export interface ExecutorContext {
  getLatestSnapshotId?: () => number;
  getHumanInteractionSeq?: () => number;
  isHumanYieldRequired?: () => boolean;
  onNavigation?: () => void;
  idempotencyLedger?: IdempotencyLedger;
  /** Resolves `secret` fill/type steps for the page origin and scrubs secrets from receipts. */
  secretVault?: SecretResolver;
  /** Session principal; a principal-scoped secret resolves only for its own principal. */
  principalId?: string;
  /** Asks the last step's settle eval to also walk the returned snapshot, saving a separate eval. */
  fusedSnapshot?: FusedSnapshotSlot;
}

export interface FusedSnapshotSlot {
  /** Owner snapshot expression stamped with the id the session will assign next. */
  readonly expression: string;
  readonly snapshotId: number;
  /** Set once the expression was sent: the page's ref table may now carry `snapshotId`. */
  attempted?: boolean;
  result?: { raw: RawSnapshotResult; ms: number };
}

export interface PreActionState {
  url: string;
  activeElementDesc: string;
  targetTag: string;
  targetType: string;
  targetRole: string;
  targetValue: string;
  targetChecked: boolean;
  targetEditable: boolean;
  targetIsCheckboxLike: boolean;
  targetIsPassword: boolean;
  domDigest: string;
}

export type PreparedTarget =
  | {
      ok: true;
      rerenderSurvived: boolean;
      cx: number;
      cy: number;
      width: number;
      height: number;
      tag: string;
      pre: PreActionState;
    }
  | {
      ok: false;
      reason: ActionRefusalReason;
      detail: string;
      immediateRefusal?: boolean;
    };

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

export function normalizeTarget(target: ActionTarget | undefined): string | undefined {
  if (target === undefined) return undefined;
  if (typeof target === "string") return target;
  if (target && typeof target === "object" && typeof target.ref === "string") {
    return target.ref;
  }
  return undefined;
}

export function getStepTarget(step: ActionStep): string | undefined {
  if (step && typeof step === "object") {
    if ("target" in step) return normalizeTarget(step.target);
    if ("url" in step) return step.url;
    if ("selector" in step) return step.selector;
  }
  return undefined;
}

export function getStepSnapshotId(step: ActionStep, fallback?: number): number | undefined {
  if (step && typeof step === "object" && "snapshotId" in step && step.snapshotId !== undefined) {
    return step.snapshotId;
  }
  return fallback;
}

export function assertHumanDidNotInterfere(
  ctx: ExecutorContext,
  startHumanSeq: number,
  expectedHumanSeq?: number,
): void {
  const currentSeq = ctx.getHumanInteractionSeq?.() ?? 0;
  if (expectedHumanSeq !== undefined && currentSeq !== expectedHumanSeq) {
    throw new ActionRefusalError(
      "human_activity_yield",
      `Human interaction seq advanced (${expectedHumanSeq} -> ${currentSeq}); yielding control`,
    );
  }
  if (currentSeq !== startHumanSeq) {
    throw new ActionRefusalError(
      "human_activity_yield",
      `Human interacted during action (${startHumanSeq} -> ${currentSeq}); yielding control`,
    );
  }
  if (ctx.isHumanYieldRequired?.()) {
    throw new ActionRefusalError(
      "human_activity_yield",
      "Active human handoff has recent input; yielding agent action",
    );
  }
}

export async function prepareActionableTarget(
  control: BrowserControl,
  target: string,
  options: {
    timeoutMs: number;
    requireEnabled: boolean;
    requireHitTest: boolean;
    expectedSnapshotId?: number;
    stabilityMs?: number;
  },
): Promise<PreparedTarget> {
  const deadline = Date.now() + options.timeoutMs;
  const stabilityMs = options.stabilityMs ?? 32;
  const expr = `(async () => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    ${ACTIVE_ELEMENT_HELPER}
    const target = ${JSON.stringify(target)};
    const expectedSnapshotId = ${JSON.stringify(options.expectedSnapshotId ?? null)};
    const requireEnabled = ${options.requireEnabled ? "true" : "false"};
    const requireHitTest = ${options.requireHitTest ? "true" : "false"};
    const stabilityMs = ${JSON.stringify(stabilityMs)};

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
    }

    // Install lightweight isolated-world MutationObserver right BEFORE dispatch so synchronous
    // and asynchronous mutations (including inside shadow roots and iframes) are captured accurately.
    try {
      if (globalThis.__belljarActionObs?.observer) {
        globalThis.__belljarActionObs.observer.disconnect();
      }
    } catch {}

    const targetRoot = __pRootNode(el);
    const targetDoc = __pOwnerDoc(el) || document;
    const obsState = {
      observer: null,
      totalMutations: 0,
      windowMutations: 0,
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
        obsState.windowMutations += delta;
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
  })()`;

  let last: PreparedTarget = { ok: false, reason: "target_not_found", detail: `Target not found: ${target}` };
  let occludedAttempts = 0;

  while (Date.now() <= deadline) {
    last = await control.evaluateIsolated<PreparedTarget>(expr);
    if (last.ok) return last;
    if (last.immediateRefusal) return last;
    if (last.reason === "target_occluded") {
      occludedAttempts += 1;
      if (occludedAttempts >= 2) return last;
      await new Promise((resolve) => setTimeout(resolve, 40));
      continue;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
  }

  return last;
}
