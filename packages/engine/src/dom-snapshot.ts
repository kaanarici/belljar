// SPDX-License-Identifier: Apache-2.0

import type {
  ActionRefusalReason,
  SnapshotNode,
  SnapshotOptions,
  WebMcpToolDescriptor,
} from "@belljar/contracts";
import { DEFAULT_SNAPSHOT_NODES } from "@belljar/contracts";
import { DOM_PRIMITIVES } from "./dom-primitives.ts";
import { DOM_TARGETS } from "./dom-targets.ts";
import * as SnapshotTraversal from "./snapshot-traversal.ts";

/**
 * Which `@eN` ref table a snapshot writes and a resolver reads. Owner, observer and handoff share
 * one isolated world, so read-only snapshots keep their own table, counter and element symbol and
 * can never rebind the owner's refs. An owner `snapshotId` stamps a snapshot or pins a resolution.
 */
export type RefScope = { refs: "owner"; snapshotId?: number } | { refs: "read_only" };

export type RefRefusalReason = Extract<
  ActionRefusalReason,
  "stale_snapshot" | "ambiguous_ref" | "node_detached"
>;

/** Result of a read-only probe that may resolve `@eN` refs: stale or ambiguous refs fail closed. */
export type RefProbeResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: RefRefusalReason; detail: string };

/**
 * Isolated-world pristine DOM getter bootstrap + shared role/label/ref helpers.
 * Runs exclusively inside Page.createIsolatedWorld so main-world page scripts can neither
 * tamper with our DOM getters nor observe any Symbol/global state we store on wrappers.
 */
export const ISOLATED_PRISTINE_DOM_HELPERS = `${DOM_PRIMITIVES}${DOM_TARGETS}` as const;

export interface RawSnapshotResult {
  url: string;
  title: string;
  lines: string[];
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  /** The walk stopped at the node limit with more of the page left to read. */
  truncated?: boolean;
  interactiveCount: number;
  webMcpTools?: WebMcpToolDescriptor[];
  /** Cross-origin `<iframe>` placeholders (`[cross-origin]` lines) a caller may fill from the frame's own target. */
  crossOriginFrames?: CrossOriginFramePlaceholder[];
}

export interface CrossOriginFramePlaceholder {
  /** Index of the `[cross-origin]` line in `lines`. */
  line: number;
  /** Tree depth of the frame's content (one below the `iframe[...]` line). */
  depth: number;
  /** `<iframe>` border box in this document's viewport coordinates. */
  rect: { x: number; y: number; width: number; height: number };
  /** Origin of the frame's content box (where its viewport starts) in the same coordinates. */
  content: { x: number; y: number };
  framePath: string[];
}

/**
 * In-page `__belljarSnapshot({ options, scope })` over the pristine helpers. One walk computes each element's
 * style once, carries strict-hidden state down instead of re-walking ancestors, and memoizes row-card shapes and
 * form indices per walk.
 */
export const SNAPSHOT_SOURCE = `const __belljarSnapshot = ({ options, scope }) => {
  const opts = options || {};
  const SLOT = __belljarSnapshotSlot(scope.refs);
  // Read-only snapshots number themselves in-page; owner snapshots carry the session tracker's id.
  const SNAPSHOT_ID = scope.refs === "owner" ? (scope.snapshotId ?? 1) : (globalThis[SLOT.key]?.snapshotId ?? 0) + 1;
  const MAX_NODES = opts.maxNodes ?? ${DEFAULT_SNAPSHOT_NODES};
  const MAX_TEXT = opts.maxTextLength ?? 120;
  const MAX_PROSE = opts.maxTextLength ?? 500;
  const INCLUDE_TEXT = opts.includeText ?? !opts.interactive;
  const SHOW_HEADINGS = !opts.interactive;
  const LANDMARK_TAGS = new Set(["MAIN", "NAV", "FORM", "HEADER", "FOOTER", "SECTION", "ARTICLE", "ASIDE", "DIALOG", "TABLE", "UL", "OL"]);

  const __layoutState = (() => {
    const K = Symbol.for("belljar.isolated.layout");
    let s = globalThis[K];
    if (!s) {
      s = {
        rects: new WeakMap(),
        layoutMut: new WeakMap(),
        ambientMut: new WeakMap(),
        actionActive: false,
        obs: null,
      };
      globalThis[K] = s;
    }
    if (!s.obs && typeof MutationObserver !== "undefined") {
      const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
      if (root) {
        const obs = new MutationObserver((records) => {
          const now = performance.now();
          for (let i = 0; i < records.length; i++) {
            const rec = records[i];
            const t = rec.target;
            if (rec.type === "attributes" && (rec.attributeName === "style" || rec.attributeName === "class")) {
              s.layoutMut.set(t, now);
            } else if (rec.type === "childList") {
              s.layoutMut.set(t, now);
              for (let j = 0; j < rec.addedNodes.length; j++) {
                if (rec.addedNodes[j].nodeType === 1) s.layoutMut.set(rec.addedNodes[j], now);
              }
            }
            if (!s.actionActive && t) {
              const elNode = t.nodeType === 3 ? t.parentNode : t;
              if (elNode) s.ambientMut.set(elNode, (s.ambientMut.get(elNode) || 0) + 1);
            }
          }
        });
        try {
          obs.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
          s.obs = obs;
        } catch {}
      }
    }
    return s;
  })();

  const refs = new Map();
  const sigCounts = new Map();
  const compatScopeCounts = new Map();
  const rowSigCounts = new Map();
  const rowContexts = new Map();
  const shapeCache = new WeakMap();
  const formIndexCache = new WeakMap();
  const usedRefs = new Set();
  const nodes = {};
  const lines = [];
  const webMcpTools = [];
  const crossOriginFrames = [];
  const seenToolNames = new Set();
  let nextRefId = typeof globalThis[SLOT.nextRefKey] === "number" && Number.isFinite(globalThis[SLOT.nextRefKey])
    ? globalThis[SLOT.nextRefKey]
    : 0;
  let interactiveCount = 0;
  let visited = 0;
  let truncated = false;
  // Counts one node, or notes that the page goes on past the limit and ends the walk.
  const take = () => {
    if (visited < MAX_NODES) visited++;
    else truncated = true;
    return !truncated;
  };

${SnapshotTraversal.ELEMENT_GEOMETRY_AND_TEXT}
${SnapshotTraversal.FORM_TOOL_DISCOVERY}

  const rawTitle = __belljarP.docTitle ? __belljarP.docTitle.call(document) : (document.title || "");
  const title = __pClean(rawTitle, MAX_TEXT);
  lines.push('page "' + title + '" (' + location.href + ")");

  // hiddenAbove: an ancestor in this document (through shadow hosts) is hidden, aria-hidden or transparent.
  const walk = (root, depth, shadowDepth, framePath, frameChain, offsetX, offsetY, hiddenAbove) => {
    if (!root || truncated) return;
    const children = __pChildren(root);
    for (let i = 0; i < children.length && !truncated; i++) {
      const el = children[i];
      if (!el) continue;
      const tagUpper = String(__pTag(el) || "").toUpperCase();
      if (__BELLJAR_SKIP_TAGS.has(tagUpper)) continue;
      const style = __pStyle(el);
      if (!__pShown(style)) continue;
      const hidden = hiddenAbove || __pSelfHidden(el, style);

      if (tagUpper === "FORM" && __pHasAttr(el, "toolname")) {
        extractFormWebMcpTool(el);
      }

      const role = __pInferRole(el);
      const interactive = __pIsInteractive(el, role);
      const indent = "  ".repeat(Math.min(depth, 10));

${SnapshotTraversal.FRAME_TRAVERSAL}

${SnapshotTraversal.INTERACTIVE_REF}

      let childDepth = depth;
      const sr = __pShadow(el);
      if (SHOW_HEADINGS && __BELLJAR_HEADING_TAGS.has(tagUpper)) {
        const text = __pClean(__pText(el), MAX_TEXT);
        if (text) {
          if (!take()) return;
          lines.push(indent + tagUpper.toLowerCase() + ' "' + text + '"');
        }
      } else if (sr) {
        if (!take()) return;
        lines.push(indent + "shadow[" + tagUpper.toLowerCase() + "]");
        walk(sr, depth + 1, shadowDepth + 1, framePath, frameChain, offsetX, offsetY, hidden);
        childDepth = depth + 1;
      } else if (LANDMARK_TAGS.has(tagUpper)) {
        const label = __pClean(__pAttr(el, "aria-label") || __pId(el) || "", MAX_TEXT);
        const ownText = INCLUDE_TEXT ? directText(el) : "";
        if (label || ownText) {
          if (!take()) return;
          lines.push(indent + role + (label ? "[" + label + "]" : "") + (ownText ? ' "' + ownText + '"' : ""));
          childDepth = depth + 1;
        }
      } else if (INCLUDE_TEXT) {
        const ownText = directText(el);
        if (ownText) {
          if (!take()) return;
          lines.push(indent + 'text "' + ownText + '"');
        }
      }

      if (__pChildren(el).length > 0) {
        walk(el, childDepth, shadowDepth, framePath, frameChain, offsetX, offsetY, hidden);
      }
    }
  };

  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  const start = body || docEl;
  const startHidden = Boolean(start) && __pHiddenFrom(start);
  if (INCLUDE_TEXT && start && !startHidden) {
    const own = directText(start);
    if (own && take()) {
      lines.push('  text "' + own + '"');
    }
  }
  walk(start, 1, 0, [], [], 0, 0, startHidden);

  for (const rec of refs.values()) {
    rec.expectedCount = sigCounts.get(rec.baseSig) || 1;
    rec.expectedRowSigCount = rowSigCounts.get(rec.rowSig) || 1;
    if (rec.compatScopeKey) {
      rec.expectedCompatibleCount = compatScopeCounts.get(rec.compatScopeKey) || 1;
    }
  }

  globalThis[SLOT.nextRefKey] = nextRefId;
  globalThis[SLOT.key] = {
    snapshotId: SNAPSHOT_ID,
    url: location.href,
    refs,
    sigCounts,
  };

${SnapshotTraversal.MODEL_CONTEXT_TOOLS}

  return {
    url: location.href,
    title,
    lines,
    nodes,
    nodeCount: visited,
    ...(truncated ? { truncated } : {}),
    interactiveCount,
    webMcpTools,
    ...(crossOriginFrames.length > 0 ? { crossOriginFrames } : {}),
  };
};
`;

export function buildSnapshotExpression(options: SnapshotOptions, scope: RefScope): string {
  return `(() => {
  ${ISOLATED_PRISTINE_DOM_HELPERS}
  ${SNAPSHOT_SOURCE}
  return __belljarSnapshot(${JSON.stringify({ options, scope })});
})()`;
}
