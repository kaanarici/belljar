// SPDX-License-Identifier: Apache-2.0
// Runs in the page. From a ref or a selector to the element it means, or why there is none.
import type { ActionRefusalReason } from "@belljar/contracts";
import type { RefRefusalReason, RefScope } from "../snapshot-result.ts";
import { type FormScope, formScopeOf, matchesFormScope } from "./forms.ts";
import { isInteractive, nameOf, roleOf, SKIP_TAGS } from "./names.ts";
import {
  allMatches,
  attr,
  bodyOf,
  childrenOf,
  elementWalker,
  firstMatch,
  frameDocOf,
  frameOriginOf,
  isConnected,
  isStrictlyVisible,
  isVisible,
  nodeTypeOf,
  rectOf,
  rootElementOf,
  shadowOf,
  shownTextOf,
  tagOf,
  textOf,
} from "./pristine.ts";
import {
  mark,
  markOf,
  type RefRecord,
  type RefState,
  refStateOf,
  refTableOf,
  type SnapshotRect,
} from "./refs.ts";
import { rowContextOf } from "./rows.ts";

export interface Entry {
  readonly el: Element;
  /** The frames of this site that it is in, from the outside. */
  readonly frameChain: readonly Element[];
  readonly formScope?: FormScope;
  /** Where it was in the snapshot. */
  readonly pinnedRect?: SnapshotRect | null;
}
export type Resolved =
  | { readonly ok: true; readonly entry: Entry; readonly rerenderSurvived: boolean }
  | {
      readonly ok: false;
      readonly reason: ActionRefusalReason;
      readonly detail: string;
      /** Waiting does not help. */
      readonly isFinal?: boolean;
    };
type Refused = Extract<Resolved, { ok: false }>;
const refuse = (reason: ActionRefusalReason, detail: string): Refused => ({ ok: false, reason, detail });

const isFrame = (tag: string) => tag === "IFRAME" || tag === "FRAME";

/** Visits every visible element (open shadow roots, same-origin iframes) in document order. On `false` it stays out of one. */
export function walkVisible(visit: (el: Element, frameChain: readonly Element[]) => unknown): void {
  const walk = (root: Node, frameChain: readonly Element[]) => {
    const children = childrenOf(root);
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const tag = tagOf(el);
      if (SKIP_TAGS.has(tag) || !isVisible(el)) continue;
      if (isFrame(tag)) {
        const doc = frameDocOf(el);
        const body = doc && bodyOf(doc);
        if (body) walk(body, frameChain.concat(el));
        continue;
      }
      const descend = visit(el, frameChain) !== false;
      const shadow = shadowOf(el);
      if (shadow) walk(shadow, frameChain);
      if (descend && childrenOf(el).length > 0) walk(el, frameChain);
    }
  };
  const root = bodyOf(document) || rootElementOf(document);
  if (root) walk(root, []);
}

function collectByBaseSig(baseSig: string): Entry[] {
  const matches: Entry[] = [];
  walkVisible((el, frameChain) => {
    const role = roleOf(el);
    if (!isInteractive(el, role)) return true;
    if (`${role}::${nameOf(el)}` === baseSig) matches.push({ el, frameChain });
    return false;
  });
  return matches;
}

export interface ViewportRect extends SnapshotRect {
  readonly cx: number;
  readonly cy: number;
  /** The middle as its own frame has it. */
  readonly localCx: number;
  readonly localCy: number;
}
export function viewportRectOf({ el, frameChain }: Pick<Entry, "el" | "frameChain">): ViewportRect {
  const { left, top, width, height } = rectOf(el);
  let [x, y] = [0, 0];
  for (const frame of frameChain) {
    const inside = frameOriginOf(frame);
    x += inside.x;
    y += inside.y;
  }
  return {
    x: Math.round(left + x),
    y: Math.round(top + y),
    width: Math.round(width),
    height: Math.round(height),
    cx: left + x + width / 2,
    cy: top + y + height / 2,
    localCx: left + width / 2,
    localCy: top + height / 2,
  };
}

export const COMPATIBLE_INPUT_ROLES: ReadonlySet<string> = new Set(["searchbox", "textbox", "combobox"]);
const isSameChain = (a: readonly Element[], b: readonly Element[]) =>
  a.length === b.length && a.every((frame, i) => frame === b[i]);

/** Inputs called what this one was called: those in its place, and how many are elsewhere. */
function collectCompatibleInputs(
  { name: wanted, frameChain: chain, formScope }: RefRecord,
  { snapshotId }: RefState,
  target: string,
  refSymbol: symbol,
) {
  const scoped: Entry[] = [];
  let elsewhere = 0;
  walkVisible((el, frameChain) => {
    if (!COMPATIBLE_INPUT_ROLES.has(roleOf(el)) || !isStrictlyVisible(el) || nameOf(el) !== wanted) return;
    const candidate = formScopeOf(el);
    const isInPlace = isSameChain(frameChain, chain) && matchesFormScope(candidate, formScope);
    const known = markOf(el, refSymbol);
    const isOfAnother = known?.snapshotId === snapshotId && Boolean(known.ref) && known.ref !== target;
    if (isInPlace && !isOfAnother) scoped.push({ el, frameChain, formScope: candidate });
    else elsewhere += 1;
  });
  return { scoped, elsewhere };
}

// A pinned node relabelled or re-roled in place (e.g. "Confirm order" became "Cancel order") is no longer what
// the snapshot showed. Compatible input-role swaps keep their exact name; contenteditable text and names that
// were empty at snapshot time are allowed to change because typing or late labelling mutates them.
function relabelOf({ el, role, name, nameMax }: RefRecord): string | null {
  const liveRole = roleOf(el);
  const liveName = nameOf(el, nameMax || 120);
  const isSwap =
    COMPATIBLE_INPUT_ROLES.has(liveRole) && COMPATIBLE_INPUT_ROLES.has(role) && liveName === name;
  if (liveRole !== role && !isSwap) return `role ${role} became ${liveRole}`;
  if (!name || liveName === name || attr(el, "contenteditable") === "true") return null;
  return `name "${name}" became "${liveName}"`;
}

/** The element is gone, and one like it may have taken its place: only one that is provably the same. */
function findReplacement(
  record: RefRecord,
  state: RefState,
  target: string,
  refSymbol: symbol,
): Entry | Refused {
  const { baseSig, name, role, rowContext, signature } = record;
  const { expectedCount, expectedRowSigCount, expectedCompatibleCount } = record;
  const matches = collectByBaseSig(baseSig);
  if (matches.length === 0 && name && COMPATIBLE_INPUT_ROLES.has(role)) {
    // Progressive-enhancement input widgets (e.g. searchbox -> combobox on focus/fill)
    // swap the input element while keeping the exact accessible name. Restrict strictly
    // to the SAME frame chain AND SAME <form> scope, and refuse any ambiguity!
    if ((expectedCompatibleCount ?? 1) !== 1)
      return refuse(
        "ambiguous_ref",
        `Ambiguous compatible-role re-render for ${target} (${baseSig}): expected 1 scoped compatible input, originally had ${expectedCompatibleCount}`,
      );
    const { scoped, elsewhere } = collectCompatibleInputs(record, state, target, refSymbol);
    const [only, ...others] = scoped;
    if (only && !others.length) return only;
    if (only || elsewhere > 0)
      return refuse(
        "ambiguous_ref",
        `Refused cross-scope or ambiguous compatible-role rebind for ${target} (${baseSig}): scoped=${scoped.length}, outOfScope=${elsewhere}`,
      );
  }
  // Rebind only to a node that is provably the same one: never by DOM position among look-alikes.
  const inRow = rowContext ? matches.filter(({ el }) => rowContextOf(el) === rowContext) : [];
  if (expectedCount === 1 && matches.length === 1 && (!rowContext || inRow.length === 1) && matches[0])
    return matches[0];
  if (rowContext && expectedRowSigCount === 1 && inRow.length === 1 && inRow[0]) return inRow[0];
  return refuse(
    matches.length > 0 ? "ambiguous_ref" : "node_detached",
    `No unique replacement for ${target} (${signature}): ${matches.length} of ${expectedCount} look-alikes, ${inRow.length} in its row of ${expectedRowSigCount || 0}`,
  );
}

function resolveRef(
  target: string,
  expectedId: number | null | undefined,
  scope?: RefScope["refs"],
): Resolved {
  const table = refTableOf(scope);
  const { refSymbol } = table;
  const state = refStateOf(table);
  if (!state?.refs) return refuse("stale_snapshot", `No active snapshot for ref ${target}`);
  const { snapshotId } = state;
  if (typeof expectedId === "number" && snapshotId !== expectedId)
    return refuse("stale_snapshot", `Snapshot ${expectedId} is stale (current is ${snapshotId})`);
  const record = state.refs.get(target);
  if (!record)
    return refuse("stale_snapshot", `There is no ${target} in the current snapshot (${snapshotId})`);
  const { el, frameChain, rowContext, rect } = record;
  const known = markOf(el, refSymbol);
  if (
    isConnected(el) &&
    frameChain.every(isConnected) &&
    known?.snapshotId === snapshotId &&
    known.ref === target
  ) {
    const relabel = relabelOf(record);
    if (relabel) return refuse("stale_snapshot", `Node for ${target} changed in place: ${relabel}`);
    // Index-keyed or virtualized lists recycle the same node for another row: the row, not the node, is the target.
    if (rowContext && rowContextOf(el) !== rowContext)
      return refuse(
        "stale_snapshot",
        `Row for ${target} changed in place: "${rowContext}" became "${rowContextOf(el)}"`,
      );
    return { ok: true, entry: { el, frameChain, pinnedRect: rect }, rerenderSurvived: false };
  }
  const replacement = findReplacement(record, state, target, refSymbol);
  if ("ok" in replacement) return replacement;
  if (!isConnected(replacement.el))
    return refuse("node_detached", `Replacement node for ${target} is detached`);
  record.el = replacement.el;
  record.frameChain = replacement.frameChain;
  record.rect = null;
  if (replacement.formScope) record.formScope = replacement.formScope;
  mark(replacement.el, refSymbol, { snapshotId, ref: target, signature: record.signature });
  return { ok: true, entry: replacement, rerenderSurvived: true };
}

function findSelector(root: Node, selector: string, frameChain: readonly Element[]): Entry | null {
  try {
    const el = firstMatch(root, selector);
    if (el) return { el, frameChain };
  } catch {
    return null;
  }
  const walker = elementWalker(root);
  for (let node = walker.nextNode() as Element | null; node; node = walker.nextNode() as Element | null) {
    const shadow = shadowOf(node);
    const inShadow = shadow && findSelector(shadow, selector, frameChain);
    if (inShadow) return inShadow;
    const doc = isFrame(tagOf(node)) ? frameDocOf(node) : null;
    const inFrame = doc && findSelector(doc, selector, frameChain.concat(node));
    if (inFrame) return inFrame;
  }
  return null;
}

/** `@eN` of a snapshot, `@nN` of a lookup by name, or a CSS selector. */
export function resolvePinned(given: string, expectedId?: number | null, scope?: RefScope["refs"]): Resolved {
  const isNamed = /^@n\d+$/.test(given);
  const target = isNamed ? given.replace("@n", "@e") : given;
  if (target.startsWith("@e")) return resolveRef(target, expectedId, isNamed ? "named" : scope);
  // Non-ref selector target: still check explicit snapshotId if caller pinned one
  if (typeof expectedId === "number") {
    const current = refStateOf(refTableOf(scope))?.snapshotId;
    if (current !== expectedId)
      return refuse("stale_snapshot", `Snapshot ${expectedId} is stale (current is ${current ?? "none"})`);
  }
  try {
    document.createDocumentFragment().querySelector(target);
  } catch {
    return { ...refuse("target_not_found", `Not a CSS selector: ${target}`), isFinal: true };
  }
  const entry = findSelector(document, target, []);
  return entry
    ? { ok: true, entry, rerenderSurvived: false }
    : refuse("target_not_found", `Nothing on the page matches the CSS selector ${target}`);
}

export type Probed =
  | { readonly ok: true; readonly el: Element | null }
  | { readonly ok: false; readonly reason: RefRefusalReason; readonly detail: string };
/**
 * Read-only probe lookup: a missing CSS match is just "absent", but a stale, ambiguous or detached
 * @eN ref fails closed so a probe never reads a different element than the snapshot labelled.
 */
export function probeTarget(target: string, scope: RefScope["refs"], snapshotId: number | null): Probed {
  const found = resolvePinned(target, target.startsWith("@e") ? snapshotId : null, scope);
  if (found.ok) return { ok: true, el: found.entry.el };
  const { reason, detail } = found;
  if (reason === "target_not_found") return { ok: true, el: null };
  return { ok: false, reason: reason as RefRefusalReason, detail };
}

/** Every element a selector matches, through open shadow roots and frames of this site. */
export function resolveAll(selector: string): Element[] {
  const results: Element[] = [];
  const collect = (root: Node | null) => {
    if (!root) return;
    try {
      for (const el of allMatches(root, selector)) results.push(el);
    } catch {
      return;
    }
    const walker = elementWalker(root);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      collect(shadowOf(node));
      if (isFrame(tagOf(node))) collect(frameDocOf(node));
    }
  };
  collect(document);
  return results;
}

/** Whether the page says this anywhere, in any case. */
export function textIncludes(needle: string): boolean {
  const lower = needle.toLowerCase();
  const readable = (root: Node) => {
    const body = nodeTypeOf(root) === 9 ? bodyOf(root as Document) : null;
    try {
      if (body) return shownTextOf(body);
      return textOf(root);
    } catch {
      return "";
    }
  };
  const check = (root: Node | null): boolean => {
    if (!root) return false;
    if (readable(root).toLowerCase().includes(lower)) return true;
    const walker = elementWalker(root);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (check(shadowOf(node))) return true;
      if (isFrame(tagOf(node)) && check(frameDocOf(node))) return true;
    }
    return false;
  };
  return check(document);
}
