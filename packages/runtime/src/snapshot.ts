// SPDX-License-Identifier: Apache-2.0
import {
  attachSnapshotHelpers,
  type BrowserControl,
  DEFAULT_SNAPSHOT_NODES,
  isPageCutNotice,
  MAX_SEARCH_ANSWER_TOKENS,
  MAX_SNAPSHOT_NODES,
  type PageSnapshot,
  pageCutNotice,
  type SnapshotCatalogResult,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import {
  buildSnapshotExpression,
  type CrossOriginFramePlaceholder,
  type RawSnapshotResult,
  type RefScope,
} from "@belljar/engine/internal";
import { type CdpSessionBridge, extractCdpBridge, isolatedModuleCaller } from "./cdp-bridge.ts";
import * as SnapshotBudget from "./snapshot-budget.ts";
import { computeMyersLineDiff } from "./snapshot-diff.ts";
import { interactiveTree, keepBranch, projectSnapshotQuery, REF_SLOT, treeLayout } from "./snapshot-tree.ts";

export { applySnapshotTokenBudget, estimateTokens } from "./snapshot-budget.ts";
export { computeMyersLineDiff } from "./snapshot-diff.ts";
export { projectSnapshotQuery } from "./snapshot-tree.ts";

/** `@fKeN` -> frame `K` and its in-frame ref `@eN`. */
export function parseFrameRef(ref: string): { frameIndex: number; ref: string } | null {
  const m = /^@f(\d+)(e\d+)$/.exec(ref);
  return m ? { frameIndex: Number(m[1]), ref: `@${m[2]}` } : null;
}

/** A `query` promises the whole page, so it reads to the maximum unless the caller set a limit. */
export const snapshotNodeLimit = ({ maxNodes, query }: SnapshotOptions): number =>
  maxNodes ?? (query?.trim() ? MAX_SNAPSHOT_NODES : DEFAULT_SNAPSHOT_NODES);

const MAX_FRAME_NESTING = 3;
/** A frame must sit within this many CSS px of its `<iframe>` box to be matched by geometry. */
const FRAME_MATCH_TOLERANCE_PX = 4;

/**
 * Replaces each `[cross-origin]` placeholder with that frame's own isolated-world walk, its refs renamed
 * `@fKeN` and its rects moved into the parent's coordinates. A frame that cannot be matched or read keeps
 * its placeholder, so this never fails a snapshot.
 */
async function mergeCrossOriginFrames(
  control: BrowserControl,
  raw: RawSnapshotResult,
  options: SnapshotOptions,
  scope: RefScope,
): Promise<RawSnapshotResult> {
  if (!raw.crossOriginFrames?.length || !control.listFrameTargets || !control.evaluateIsolatedInFrame)
    return raw;
  const frames = await control.listFrameTargets().catch(() => []);
  if (frames.length === 0) return raw;
  const evalFrame = control.evaluateIsolatedInFrame.bind(control);
  const expand = async (
    doc: RawSnapshotResult,
    parent: number | undefined,
    level: number,
  ): Promise<RawSnapshotResult> => {
    const placeholders = doc.crossOriginFrames ?? [];
    if (placeholders.length === 0 || level > MAX_FRAME_NESTING) return doc;
    const candidates = frames.filter((f) => f.parentFrameIndex === parent);
    const used = new Set<number>();
    const matched = new Map<CrossOriginFramePlaceholder, number>();
    for (const p of placeholders) {
      let best: { index: number; diff: number } | undefined;
      for (const c of candidates) {
        if (used.has(c.frameIndex) || !c.ownerRect) continue;
        const r = c.ownerRect;
        const diff = Math.max(
          Math.abs(r.x - p.rect.x),
          Math.abs(r.y - p.rect.y),
          Math.abs(r.width - p.rect.width),
          Math.abs(r.height - p.rect.height),
        );
        if (diff <= FRAME_MATCH_TOLERANCE_PX && (!best || diff < best.diff))
          best = { index: c.frameIndex, diff };
      }
      if (best) {
        used.add(best.index);
        matched.set(p, best.index);
      }
    }
    // One unmatched placeholder and one unmatched frame are the same frame, whatever its transform.
    const leftP = placeholders.filter((p) => !matched.has(p));
    const leftF = candidates.filter((c) => !used.has(c.frameIndex));
    if (leftP.length === 1 && leftF.length === 1 && leftP[0] && leftF[0])
      matched.set(leftP[0], leftF[0].frameIndex);
    if (matched.size === 0) return doc;

    const budget = Math.max(50, snapshotNodeLimit(options) - doc.nodeCount);
    const expression = buildSnapshotExpression({ ...options, maxNodes: budget }, scope);
    const inner = new Map<CrossOriginFramePlaceholder, RawSnapshotResult>();
    await Promise.all(
      [...matched].map(async ([p, frameIndex]) => {
        const frameRaw = await evalFrame<RawSnapshotResult>(frameIndex, expression).catch(() => null);
        if (frameRaw?.lines)
          inner.set(p, await expand(rewriteFrameRefs(frameRaw, frameIndex), frameIndex, level + 1));
      }),
    );
    if (inner.size === 0) return doc;

    const byLine = new Map([...inner].map(([p, r]) => [p.line, { p, r }]));
    const lines: string[] = [];
    const nodes = { ...doc.nodes };
    let nodeCount = doc.nodeCount;
    let interactiveCount = doc.interactiveCount;
    let truncated = doc.truncated === true;
    const webMcpTools = [...(doc.webMcpTools ?? [])];
    for (const [i, line] of doc.lines.entries()) {
      const hit = byLine.get(i);
      if (!hit) {
        lines.push(line);
        continue;
      }
      const pad = "  ".repeat(hit.p.depth);
      const [head, ...body] = hit.r.lines;
      lines.push(`${pad}${(head ?? "").replace(/^page /, "frame ")}`);
      for (const l of body) lines.push(pad + l);
      for (const [ref, node] of Object.entries(hit.r.nodes)) {
        nodes[ref] = {
          ...node,
          framePath: [...hit.p.framePath, ...(node.framePath ?? [])],
          ...(node.rect
            ? {
                rect: {
                  ...node.rect,
                  x: Math.round(node.rect.x + hit.p.content.x),
                  y: Math.round(node.rect.y + hit.p.content.y),
                },
              }
            : {}),
        };
      }
      nodeCount += hit.r.nodeCount;
      interactiveCount += hit.r.interactiveCount;
      truncated ||= hit.r.truncated === true;
    }
    const { crossOriginFrames: _placeholders, ...rest } = doc;
    return {
      ...rest,
      lines,
      nodes,
      nodeCount,
      interactiveCount,
      webMcpTools,
      ...(truncated ? { truncated } : {}),
    };
  };
  return expand(raw, undefined, 1);
}

/** Renames a frame walk's `@eN` refs to `@fKeN`, only where a ref sits (after the role), never inside text. */
function rewriteFrameRefs(raw: RawSnapshotResult, frameIndex: number): RawSnapshotResult {
  const lines = raw.lines.map((line) =>
    line.replace(REF_SLOT, (_, prefix, ref) => `${prefix}@f${frameIndex}${ref.slice(1)}`),
  );
  const nodes: Record<string, SnapshotNode> = {};
  for (const [ref, node] of Object.entries(raw.nodes)) {
    const renamed = `@f${frameIndex}${ref.slice(1)}`;
    nodes[renamed] = { ...node, ref: renamed };
  }
  return { ...raw, lines, nodes };
}

interface SnapshotBaseline {
  snapshotId: number;
  lines: string[];
}

export class SnapshotTracker {
  private seq = 0;
  private readonly baselines = new Map<string, SnapshotBaseline>();

  get latestSnapshotId(): number {
    return this.seq;
  }

  nextSnapshotId(): number {
    this.seq += 1;
    return this.seq;
  }

  resetBaselines(): void {
    this.baselines.clear();
  }

  buildOptionsKey(options: SnapshotBudget.BudgetedSnapshotOptions): string {
    return JSON.stringify({
      maxNodes: snapshotNodeLimit(options),
      maxTextLength: options.maxTextLength ?? 120,
      includeText: options.includeText ?? !options.interactive,
      interactive: options.interactive === true,
      query: options.query?.trim().toLowerCase() ?? "",
      budgetTokens: options.budgetTokens ?? null,
    });
  }

  finalize(
    raw: RawSnapshotResult,
    targetId: string,
    options: SnapshotBudget.BudgetedSnapshotOptions,
    snapshotId: number,
    snapshotMs: number,
    capturedAtMs: number,
  ): PageSnapshot {
    const rawFullTree = raw.lines.join("\n");
    const rawFullTokens = SnapshotBudget.estimateTokens(rawFullTree);

    const query = options.query?.trim();
    const queried = query ? projectSnapshotQuery(raw.lines, raw.nodes, query) : raw;
    const view = options.interactive === true ? interactiveTree(queried) : queried;
    const notice = raw.truncated ? pageCutNotice(snapshotNodeLimit(options)) : "";
    // A budget trims the full tree before diffing, so the stored baseline is exactly what the caller saw.
    const budgeted =
      options.budgetTokens === undefined
        ? null
        : SnapshotBudget.budgetSnapshotTree(
            view.lines.join("\n"),
            view.nodes,
            Math.max(32, options.budgetTokens - SnapshotBudget.estimateTokens(notice)),
          );
    const projected = budgeted ? { lines: budgeted.tree.split("\n"), nodes: budgeted.nodes } : view;

    const workingFullTree = projected.lines.join("\n");
    const workingFullTokens = SnapshotBudget.estimateTokens(workingFullTree);

    const baselineKey = `${targetId}::${this.buildOptionsKey(options)}`;
    const prev = this.baselines.get(baselineKey);
    const wantDiff = options.diff ?? true;

    this.baselines.set(baselineKey, {
      snapshotId,
      lines: [...projected.lines],
    });

    let tree = workingFullTree;
    let diffMode: "full" | "diff" = "full";
    let estimatedTokens = workingFullTokens;
    let savedTokens = Math.max(0, rawFullTokens - workingFullTokens);

    if (wantDiff && !options.resetDiff && prev) {
      const diff = computeMyersLineDiff(prev.lines, projected.lines, snapshotId, prev.snapshotId);
      if (diff.text !== null && diff.text.length < workingFullTree.length) {
        const diffTokens = SnapshotBudget.estimateTokens(diff.text);
        tree = diff.text;
        diffMode = "diff";
        estimatedTokens = diffTokens;
        savedTokens = Math.max(0, rawFullTokens - diffTokens);
      }
    }

    if (notice) {
      tree += `\n${notice}`;
      estimatedTokens = SnapshotBudget.estimateTokens(tree);
    }

    return attachSnapshotHelpers({
      snapshotId,
      url: raw.url,
      title: raw.title,
      tree,
      nodes: projected.nodes,
      nodeCount: raw.nodeCount,
      interactiveCount: raw.interactiveCount,
      diffMode,
      estimatedTokens,
      savedTokens,
      webMcpTools: raw.webMcpTools ?? [],
      snapshotMs,
      capturedAtMs,
      ...(notice || (budgeted && budgeted.kept < view.lines.length) ? { truncated: true } : {}),
    });
  }
}

export async function captureSnapshot(
  control: BrowserControl,
  requested: SnapshotBudget.BudgetedSnapshotOptions = {},
  bridge?: CdpSessionBridge | null,
  tracker?: SnapshotTracker,
  /** Write the read-only ref table (a watcher), never the owner table pinned acts resolve against. */
  scope: { readOnlyRefs?: boolean } = {},
  /** An owner walk already run in another eval (stamped with this tracker's next id). */
  prefetched?: { raw: RawSnapshotResult; ms: number },
): Promise<PageSnapshot> {
  const { query, maxNodes, budgetTokens } = requested;
  // A common word can match most of a long page, so its answer has a ceiling.
  const ceiling = query?.trim() && maxNodes === undefined ? MAX_SEARCH_ANSWER_TOKENS : undefined;
  const budget = budgetTokens ?? ceiling;
  const options = {
    ...requested,
    maxNodes: snapshotNodeLimit(requested),
    ...(budget !== undefined ? { budgetTokens: budget } : {}),
  };
  if (options.budgetTokens !== undefined) SnapshotBudget.assertSnapshotBudget(options.budgetTokens);
  const startedPerf = performance.now();
  const capturedAtMs = Date.now();
  const activeTracker = tracker ?? new SnapshotTracker();
  const snapshotId = activeTracker.nextSnapshotId();
  const activeBridge = bridge === undefined ? extractCdpBridge(control) : bridge;
  const isReadOnly =
    scope.readOnlyRefs === true || control.role === "observer" || control.capability === "read";

  const refScope: RefScope = isReadOnly ? { refs: "read_only" } : { refs: "owner", snapshotId };
  // The engine's installed `dom` module walks the page without resending the walker source.
  const callModule = isolatedModuleCaller(control);
  const topRaw = prefetched
    ? prefetched.raw
    : isReadOnly && activeBridge
      ? await activeBridge.runReadOnlyProbe<RawSnapshotResult>({ kind: "snapshot", options })
      : callModule
        ? await callModule<RawSnapshotResult>("dom", "", "snapshot", { options, scope: refScope })
        : await control.evaluateIsolated<RawSnapshotResult>(buildSnapshotExpression(options, refScope));
  const raw = await mergeCrossOriginFrames(control, topRaw, options, refScope);

  const snapshotMs = Math.max(1, Math.round(prefetched ? prefetched.ms : performance.now() - startedPerf));
  const targetId = activeBridge?.sessionId ?? control.leaseId;
  return activeTracker.finalize(raw, targetId, options, snapshotId, snapshotMs, capturedAtMs);
}

export function formatSnapshotTree(snapshot: PageSnapshot, budgetTokens?: number): string {
  if (snapshot.diffMode !== "full") {
    throw new RangeError("Snapshot is a diff; capture it with { diff: false } to get the full tree.");
  }
  return budgetTokens === undefined
    ? snapshot.tree
    : SnapshotBudget.applySnapshotTokenBudget(snapshot, budgetTokens).snapshot.tree;
}

export interface SnapshotSearchOptions {
  contextLines?: number;
  /** Longest answer in tokens (default and most: 25,000). The whole text is searched either way. */
  budgetTokens?: number;
}

export interface SnapshotSearchResult {
  matchText: string;
  totalLines: number;
  matchedLines: number;
  truncated: boolean;
}

const MAX_SEARCH_PATTERN_LENGTH = 500;

function snapshotLineMatcher(pattern: string | RegExp): (line: string) => boolean {
  const source = typeof pattern === "string" ? pattern.trim() : pattern.source;
  if (!source || source === "(?:)") throw new RangeError("Snapshot search pattern must not be empty.");
  if (source.length > MAX_SEARCH_PATTERN_LENGTH) {
    throw new RangeError(`Snapshot search pattern exceeds ${MAX_SEARCH_PATTERN_LENGTH} characters.`);
  }
  if (typeof pattern !== "string") return (line) => line.search(pattern) !== -1;
  const needle = pattern.toLowerCase();
  return (line) => line.toLowerCase().includes(needle);
}

/**
 * Keeps matching lines, ±contextLines around them, and every indentation ancestor; `...` marks gaps. An
 * answer that does not fit its budget keeps matches before their surroundings and says how many it shows.
 */
export function scanSnapshot(
  snapshotText: string,
  pattern: string | RegExp,
  options: SnapshotSearchOptions = {},
): SnapshotSearchResult {
  const budget = Math.min(options.budgetTokens ?? MAX_SEARCH_ANSWER_TOKENS, MAX_SEARCH_ANSWER_TOKENS);
  SnapshotBudget.assertSnapshotBudget(budget);
  const matches = snapshotLineMatcher(pattern);
  const context = Math.min(20, Math.max(0, Math.floor(options.contextLines ?? 3)));
  const lines = snapshotText.split("\n");
  // The cut notice is not page text: it is never a match, and it ends every result of a cut page.
  const notice = isPageCutNotice(lines.at(-1)) ? lines.pop() : undefined;
  const { parentOf } = treeLayout(lines);
  const keep = new Set<number>();
  const matched = new Set<number>();
  for (const [i, line] of lines.entries()) {
    if (!matches(line)) continue;
    matched.add(i);
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) {
      keepBranch(keep, parentOf, j);
    }
  }
  const matchedLines = matched.size;
  const totalLines = lines.length;
  if (matchedLines === 0)
    return { matchText: notice ?? "", totalLines, matchedLines, truncated: notice !== undefined };

  // Room for a gap marker and the line breaks.
  const cost = (i: number) => (lines[i]?.length ?? 0) + 5;
  const cutNotice = (shown: number) =>
    `... (answer cut at ${budget} tokens: ${shown} of ${matchedLines} matches; ${
      budget < MAX_SEARCH_ANSWER_TOKENS
        ? `raise budgetTokens, up to ${MAX_SEARCH_ANSWER_TOKENS}`
        : "search for something rarer"
    })`;
  let shown = matchedLines;
  const whole = [...keep].reduce((sum, i) => sum + cost(i), notice?.length ?? 0);
  const fits = whole <= budget * 4;
  if (!fits) {
    let left = budget * 4 - cutNotice(matchedLines).length - (notice ? notice.length + 1 : 0);
    const take = (from: Iterable<number>) => {
      const taken: number[] = [];
      for (const i of from) {
        if (cost(i) > left) continue;
        left -= cost(i);
        taken.push(i);
      }
      return taken;
    };
    // Matches first; what surrounds them only fills the room that is left.
    const found = take(matched);
    shown = found.length;
    const around = shown > 0 ? take([...keep].filter((i) => !matched.has(i))) : [];
    keep.clear();
    for (const i of [...found, ...around]) keep.add(i);
  }

  const out: string[] = [];
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > prev + 1) out.push("...");
    out.push(lines[i] ?? "");
    prev = i;
  }
  if (!fits) out.push(cutNotice(shown));
  else if (prev < lines.length - 1) out.push("...");
  if (notice) out.push(notice);
  return {
    matchText: out.join("\n"),
    totalLines,
    matchedLines,
    truncated: !fits || notice !== undefined,
  };
}

export function searchSnapshot(
  snapshotText: string,
  pattern: string | RegExp,
  options?: SnapshotSearchOptions,
): string {
  return scanSnapshot(snapshotText, pattern, options).matchText;
}

/** The catalog wire form of a snapshot (also returned when control comes back from a handoff). */
export function toSnapshotWire(snap: PageSnapshot, cursor: number): SnapshotCatalogResult {
  return {
    snapshotId: snap.snapshotId,
    url: snap.url,
    title: snap.title,
    tree: snap.tree,
    nodes: snap.nodes,
    nodeCount: snap.nodeCount,
    interactiveCount: snap.interactiveCount,
    diffMode: snap.diffMode,
    estimatedTokens: snap.estimatedTokens,
    savedTokens: snap.savedTokens,
    webMcpTools: snap.webMcpTools,
    snapshotMs: snap.snapshotMs,
    capturedAtMs: snap.capturedAtMs,
    cursor,
    ...(snap.truncated ? { truncated: true } : {}),
  };
}
