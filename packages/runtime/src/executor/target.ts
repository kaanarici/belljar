import type {
  ActionPointTarget,
  ActionQueryTarget,
  ActionRefusalReason,
  ActionStep,
  ActionTarget,
  BrowserControl,
  HumanizeOptions,
  PageSnapshot,
  SecretResolver,
} from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { ISOLATED_PRISTINE_DOM_HELPERS, type RawSnapshotResult } from "@belljar/engine/internal";
import type { PointerState } from "./humanize.ts";
import type { IdempotencyLedger } from "./idempotency.ts";

export class ActionRefusalError extends BelljarError {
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
  /** The snapshot `{ role, name }` query targets resolve against (the session's latest). */
  getLatestSnapshot?: () => PageSnapshot | undefined;
  /** Directories `upload` may read files from; with none, every upload is refused. */
  uploadRoots?: readonly string[];
  /** Session-level humanized input physics default (overridable per act/run call). */
  humanize?: boolean | HumanizeOptions;
  /** Persistent per-session pointer coordinates for smooth cross-action cursor paths. */
  pointerState?: PointerState;
}

/** A control whose isolated evals run inside one cross-origin frame; input still goes to the top page. */
export interface FrameScopedControl extends BrowserControl {
  readonly frameIndex: number;
  /** The frame's content-box origin in top-level viewport coordinates. */
  readonly frameOffset: { readonly x: number; readonly y: number };
  /** Whether the top page hit-tests `(x, y)` onto a frame boundary rather than an overlay. */
  frameHitTest(x: number, y: number): Promise<boolean>;
}

export function isFrameScoped(control: BrowserControl): control is FrameScopedControl {
  return typeof (control as Partial<FrameScopedControl>).frameIndex === "number";
}

export function isPointTarget(target: ActionTarget | undefined): target is ActionPointTarget {
  return (
    typeof target === "object" &&
    target !== null &&
    typeof (target as ActionPointTarget).x === "number" &&
    typeof (target as ActionPointTarget).y === "number" &&
    typeof (target as { ref?: unknown }).ref !== "string"
  );
}

export function isQueryTarget(target: ActionTarget | undefined): target is ActionQueryTarget {
  return (
    typeof target === "object" &&
    target !== null &&
    !isPointTarget(target) &&
    typeof (target as { ref?: unknown }).ref !== "string" &&
    ("role" in target || "name" in target)
  );
}

/** Human-readable form of a non-ref target for receipts. */
export function describeTarget(target: ActionTarget): string | undefined {
  if (isPointTarget(target)) return `point(${target.x},${target.y})`;
  if (isQueryTarget(target)) {
    const parts = [
      target.role ? `role=${target.role}` : "",
      target.name !== undefined ? `name${target.exact ? "==" : "~="}${JSON.stringify(target.name)}` : "",
    ].filter(Boolean);
    return `query(${parts.join(" ")})`;
  }
  return normalizeTarget(target);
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
    if ("target" in step) return step.target === undefined ? undefined : describeTarget(step.target);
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

  const frame = isFrameScoped(control) ? control : null;
  while (Date.now() <= deadline) {
    last = await control.evaluateIsolated<PreparedTarget>(expr);
    if (last.ok && frame) {
      // In-frame coordinates move into the top page, where input is dispatched; the frame itself must be hit.
      last = { ...last, cx: last.cx + frame.frameOffset.x, cy: last.cy + frame.frameOffset.y };
      if (options.requireHitTest && !(await frame.frameHitTest(last.cx, last.cy))) {
        last = {
          ok: false,
          reason: "target_occluded",
          detail: `Frame of ${target} is occluded in the top page`,
        };
      }
    }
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

/** Resolves a `{ role, name }` target to exactly one node of the latest snapshot, or refuses (fail closed). */
export function resolveQueryTarget(
  query: ActionQueryTarget,
  snapshot: PageSnapshot | undefined,
): { ref: string; snapshotId: number } {
  if (query.role === undefined && query.name === undefined) {
    throw new ActionRefusalError("target_not_found", "query target needs a role or a name");
  }
  if (!snapshot) {
    throw new ActionRefusalError("target_not_found", "query target needs a snapshot; take one first");
  }
  const role = query.role?.trim().toLowerCase();
  const name = query.name?.trim().toLowerCase();
  const matches = Object.values(snapshot.nodes).filter((node) => {
    if (role !== undefined && node.role.toLowerCase() !== role) return false;
    if (name === undefined) return true;
    const label = (node.name ?? "").trim().toLowerCase();
    return query.exact ? label === name : label.includes(name);
  });
  // A substring query that also has exactly one exact match means that one.
  const exact =
    !query.exact && name !== undefined && matches.length > 1
      ? matches.filter((n) => (n.name ?? "").trim().toLowerCase() === name)
      : [];
  const chosen = exact.length === 1 ? exact : matches;
  const [only] = chosen;
  if (!only) {
    throw new ActionRefusalError(
      "target_not_found",
      `no node in snapshot ${snapshot.snapshotId} matches ${describeTarget(query)}`,
    );
  }
  if (chosen.length > 1) {
    throw new ActionRefusalError(
      "ambiguous_ref",
      `${chosen.length} nodes in snapshot ${snapshot.snapshotId} match ${describeTarget(query)}: ${chosen
        .slice(0, 5)
        .map((n) => n.ref)
        .join(", ")}`,
    );
  }
  return { ref: only.ref, snapshotId: snapshot.snapshotId };
}

/** Top-page hit test: the point must land on an `<iframe>` (through same-origin frames), not an overlay. */
const FRAME_HIT_EXPRESSION = (x: number, y: number) => `(() => {
  ${ISOLATED_PRISTINE_DOM_HELPERS}
  let doc = document;
  let px = ${JSON.stringify(x)};
  let py = ${JSON.stringify(y)};
  for (let depth = 0; depth < 8 && doc; depth++) {
    const hit = __belljarP.docElementFromPoint ? __belljarP.docElementFromPoint.call(doc, px, py) : doc.elementFromPoint(px, py);
    if (!hit || __pTag(hit) !== "IFRAME") return false;
    const inner = __pIframeDoc(hit);
    if (!inner) return true;
    const r = __pRect(hit);
    px -= r.left;
    py -= r.top;
    doc = inner;
  }
  return false;
})()`;

/**
 * A view of `control` whose isolated evals run inside cross-origin frame `frameIndex`. Scrolls the frame
 * into view first and records where its viewport sits in the top page.
 */
export async function frameScopedControl(
  control: BrowserControl,
  frameIndex: number,
): Promise<FrameScopedControl> {
  const evalInFrame = control.evaluateIsolatedInFrame?.bind(control);
  if (!evalInFrame || !control.frameViewportOrigin) {
    throw new ActionRefusalError(
      "target_not_found",
      `cross-origin frame refs are not supported by this control`,
    );
  }
  let frameOffset: { x: number; y: number };
  try {
    frameOffset = await control.frameViewportOrigin(frameIndex);
  } catch (error) {
    throw new ActionRefusalError(
      "node_detached",
      `cross-origin frame ${frameIndex} is gone: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const overrides: Record<PropertyKey, unknown> = {
    frameIndex,
    frameOffset,
    evaluateIsolated: (expression: string) => evalInFrame(frameIndex, expression),
    frameHitTest: (x: number, y: number) => control.evaluateIsolated<boolean>(FRAME_HIT_EXPRESSION(x, y)),
  };
  return new Proxy(control, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as FrameScopedControl;
}
