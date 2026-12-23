// SPDX-License-Identifier: Apache-2.0

import {
  type ActionRefusalReason,
  SNAPSHOT_NODES,
  type SnapshotNode,
  type WebMcpToolDescriptor,
  WHOLE_PAGE_NODES,
} from "@belljar/contracts";
import { DOM_PRIMITIVES } from "./dom-primitives.ts";
import { DOM_TARGETS } from "./dom-targets.ts";
import * as SnapshotLines from "./snapshot-lines.ts";
import * as SnapshotTraversal from "./snapshot-traversal.ts";

/**
 * Which `@eN` ref table a snapshot writes and a resolver reads. Owner, observer and handoff share
 * one isolated world, so read-only snapshots keep their own table, counter and element symbol and
 * can never rebind the owner's refs. An owner `snapshotId` stamps a snapshot or pins a resolution. Steps that name
 * their target look it up in a table of their own, `named`, whose refs are written `@n1`.
 */
export type RefScope = { refs: "owner"; snapshotId?: number } | { refs: "read_only" | "named" };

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
  lines: SnapshotLines.PageLine[];
  /** The walk stopped at the node limit, and `cut` lines say where. */
  truncated?: boolean;
  /** The same for every walk of one document, and for no other document. */
  documentId: number;
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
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
export const SNAPSHOT_SOURCE = `const __belljarRead = ({ options, scope }, isLongPage, wholeNodes) => {
  const opts = options || {};
  const SLOT = __belljarSnapshotSlot(scope.refs);
  // Read-only snapshots number themselves in-page; owner snapshots carry the session tracker's id.
  const SNAPSHOT_ID = scope.refs === "owner" ? (scope.snapshotId ?? 1) : (globalThis[SLOT.key]?.snapshotId ?? 0) + 1;
  const MAX_NODES = wholeNodes ?? opts.maxNodes ?? ${SNAPSHOT_NODES};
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
  let lines = [];
  const webMcpTools = [];
  const crossOriginFrames = [];
  const seenToolNames = new Set();
  let nextRefId = typeof globalThis[SLOT.nextRefKey] === "number" && Number.isFinite(globalThis[SLOT.nextRefKey])
    ? globalThis[SLOT.nextRefKey]
    : 0;
  let interactiveCount = 0;
  let visited = 0;

${SnapshotTraversal.ELEMENT_GEOMETRY}
${SnapshotTraversal.FORM_TOOL_DISCOVERY}
${SnapshotLines.LINES}
  const rawTitle = __belljarP.docTitle ? __belljarP.docTitle.call(document) : (document.title || "");
  const title = __pClean(rawTitle, MAX_TEXT);
  lines.push({ depth: 0, head: "page", name: title, url: location.href });

${SnapshotLines.READING_ORDER}
${SnapshotLines.OPEN_POPUPS}
  /** Above 0, blocks do not end the line: headings, code samples and short table rows are read as one piece. */
  let solid = 0;
  const ROLE_TAGS = new Set([...__BELLJAR_INTERACTIVE_TAGS, ...__P_LABEL_CONTROLS]);
  let isCode = false;
  let isGridRow = false;
  /** Above 0, the text is that of a label that its field says. */
  let silent = 0;
  const inOnePiece = (el, depth, place, hidden, style, tag) => {
    endLine();
    solid++;
    isCode = tag === "PRE";
    isGridRow = style?.display === "table-row" && el.closest("[role=grid]") !== null;
    walk(el, depth, place, hidden, style, tag);
    isCode = false;
    solid--;
    endLine();
    isGridRow = false;
  };
  const addGap = (depth) => {
    if (!isCode) add(" ", depth);
    else if (run.length && !String(run.at(-1)).endsWith(NEW_LINE)) add(NEW_LINE, depth);
  };

  // hiddenAbove: an ancestor in this document (through shadow hosts) is hidden or aria-hidden.
  const walk = (root, depth, place, hiddenAbove, style, tag = __pTag(root)) => {
    const shadow = __pShadow(root);
    // The popups in it could not be found from outside.
    if (shadow) readPopups(shadow, place);
    const nodesInside = shadow ? __pChildNodes(shadow) : inside(root, tag);
    let breaks = 0;
    for (let i = 0; i < nodesInside.length; i++) {
      const node = nodesInside[i];
      const type = __belljarP.nodeType.call(node);
      if (truncated) {
        if (type === 1 || type === 3) leaveOut(node);
      } else if (type === 1) {
        const nodeTag = __pTag(node);
        if (nodeTag !== "BR") {
          breaks = 0;
          visit(node, depth, place, hiddenAbove, nodeTag);
        } else if (++breaks > 1 && !solid) endLine();
        else addGap(depth);
      } else if (type === 3 && INCLUDE_TEXT && !silent) {
        const text = __belljarP.nodeValue.call(node);
        // An empty line ends a paragraph, whether it is written with tags or not.
        const isPre = !solid && /\\n[^\\S\\n]*\\n/.test(text) && text.trim() && /^(?:pre|break-spaces)/.test(style?.whiteSpace);
        const [first, ...rest] = isPre ? text.split(/\\n[^\\S\\n]*\\n/) : [text];
        if (breaks && first.trim()) breaks = 0;
        add(first, depth, isCode);
        for (const paragraph of rest) {
          endLine();
          add(paragraph, depth);
        }
      }
    }
  };

  const visit = (el, depth, place, hiddenAbove, tagUpper = __pTag(el)) => {
    if (__BELLJAR_SKIP_TAGS.has(tagUpper) || popups.get(el) === "") return;
    const style = __pStyle(el);
    const { display, visibility } = style ?? {};
    if (display === "none" || visibility === "hidden" || visibility === "collapse") return;
    const isInLine = IN_LINE.test(display);
    const isBare = __belljarP.hasAttributes ? !__belljarP.hasAttributes.call(el) : false;
    const hidden = hiddenAbove || (!isBare && (__pHasAttr(el, "hidden") || __pAttr(el, "aria-hidden") === "true"));
    if (isScreenFirst && !solid && !isInLine && display !== "table-cell" && isOffScreen(el, place)) {
      endLine();
      return void lines.push({ later: [el, depth, place, hiddenAbove] });
    }
    const { framePath, frameChain, offsetX, offsetY } = place;
    if (tagUpper === "FORM" && __pHasAttr(el, "toolname")) extractFormWebMcpTool(el);

    // Most elements without attributes only hold others.
    const role = isBare && !ROLE_TAGS.has(tagUpper) ? "" : __pInferRole(el, tagUpper);
    const interactive = role !== "" && __pIsInteractive(el, role, tagUpper);

${SnapshotTraversal.FRAME_TRAVERSAL}

${SnapshotTraversal.INTERACTIVE_REF}

    const label =
      LANDMARK_TAGS.has(tagUpper) && !solid && !isInLine
        ? __pClean(__pAttr(el, "aria-label") || (tagUpper === "FORM" && (__pId(el) || __pAttr(el, "name"))) || "", MAX_TEXT)
        : "";
    if (tagUpper === "LABEL" && INCLUDE_TEXT && isSaidByField(el)) {
      if (!isInLine && !solid) endLine();
      silent++;
      walk(el, depth, place, hidden, style, tagUpper);
      silent--;
      if (!isInLine && !solid) endLine();
    } else if (label) {
      endLine();
      if (!take()) return leaveOut(el);
      around({ depth, head: role, name: label }, () => walk(el, depth + 1, place, hidden, style, tagUpper));
    } else if (SHOW_HEADINGS && !solid && !isInLine && __BELLJAR_HEADING_TAGS.has(tagUpper)) {
      endLine();
      head = tagUpper.toLowerCase();
      inOnePiece(el, depth, place, hidden, style, tagUpper);
      head = "text";
    } else if (isInLine) {
      // The heading that a line starts with is what the line is.
      const isFirst = !run.some((part) => typeof part !== "string" || part.trim());
      if (SHOW_HEADINGS && !solid && isFirst && __BELLJAR_HEADING_TAGS.has(tagUpper)) head = tagUpper.toLowerCase();
      walk(el, depth, place, hidden, style, tagUpper);
    } else if (solid) {
      if (display === "table-cell") add(CELL, depth);
      else addGap(depth);
      walk(el, depth, place, hidden, style, tagUpper);
      if (display !== "table-cell") addGap(depth);
    } else if (isOnePiece(el, tagUpper, display)) {
      inOnePiece(el, depth, place, hidden, style, tagUpper);
    } else if (display === "table-cell") {
      add(CELL, depth);
      walk(el, depth, place, hidden, style, tagUpper);
    } else {
      endLine();
      walk(el, depth, place, hidden, style, tagUpper);
      endLine();
    }
  };

  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  const start = body || docEl;
  const top = { framePath: [], frameChain: [], offsetX: 0, offsetY: 0 };
  if (start) {
    readPopups(document, top);
    if (isLongPage) for (const tree of shadowTrees(document)) readPopups(tree, top);
    isScreenFirst = isLongPage;
    walk(start, 1, top, __pHiddenFrom(start), __pStyle(start));
    endLine();
    readTheRest();
  }
  // Read again from the screen on: what a person sees now is not what gets cut.
  globalThis[SLOT.nextRefKey] = nextRefId;
  const isMissed = () =>
    lines.some((line) => line.left?.some((node) => isOnScreen(node, top))) ||
    shadowTrees(document).some((tree) => findPopups(tree).some((el) => !popups.has(el)));
  if (truncated && (wholeNodes || (!isLongPage && isMissed()))) return null;

  for (const rec of refs.values()) {
    rec.expectedCount = sigCounts.get(rec.baseSig) || 1;
    rec.expectedRowSigCount = rowSigCounts.get(rec.rowSig) || 1;
    if (rec.compatScopeKey) {
      rec.expectedCompatibleCount = compatScopeCounts.get(rec.compatScopeKey) || 1;
    }
  }

  globalThis[SLOT.key] = {
    snapshotId: SNAPSHOT_ID,
    url: location.href,
    refs,
    sigCounts,
  };

${SnapshotTraversal.MODEL_CONTEXT_TOOLS}

  const all = [...lines.slice(0, 1), ...onTop, ...lines.slice(1)];
  return {
    url: location.href,
    title,
    lines: all.map((line) => (line.left ? cutLine(line) : line)),
    documentId: __belljarP.documentId,
    nodes,
    nodeCount: visited,
    ...(truncated ? { truncated } : {}),
    interactiveCount,
    webMcpTools,
    ...(crossOriginFrames.length > 0 ? { crossOriginFrames: crossOriginFrames.map((frame) => ({ ...frame, line: all.indexOf(frame.line) })) } : {}),
  };
};
const __belljarSnapshot = (wanted) =>
  (wanted.options?.maxNodes === undefined ? __belljarRead(wanted, false, ${WHOLE_PAGE_NODES}) : null) ??
  __belljarRead(wanted, false) ??
  __belljarRead(wanted, true);
`;
