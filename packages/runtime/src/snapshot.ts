import {
  attachSnapshotHelpers,
  type BrowserControl,
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import {
  buildSnapshotExpression,
  type CrossOriginFramePlaceholder,
  type RawSnapshotResult,
  type RefScope,
} from "@belljar/engine/internal";
import { type CdpSessionBridge, extractCdpBridge } from "./cdp-bridge.ts";

/** An actionable ref: `@eN` in the top document, `@fKeN` inside cross-origin frame `K`. */
export const SNAPSHOT_REF_PATTERN = "@(?:f\\d+)?e\\d+";
const SNAPSHOT_REF_RE = new RegExp(SNAPSHOT_REF_PATTERN);
const SNAPSHOT_REF_RE_G = new RegExp(SNAPSHOT_REF_PATTERN, "g");
/** `@fKeN` -> frame `K` and its in-frame ref `@eN`. */
export function parseFrameRef(ref: string): { frameIndex: number; ref: string } | null {
  const m = /^@f(\d+)(e\d+)$/.exec(ref);
  return m ? { frameIndex: Number(m[1]), ref: `@${m[2]}` } : null;
}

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

    const budget = Math.max(50, (options.maxNodes ?? 500) - doc.nodeCount);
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
    const webMcpTools = [...(doc.webMcpTools ?? [])];
    for (const [i, line] of doc.lines.entries()) {
      const hit = byLine.get(i);
      if (!hit) {
        lines.push(line);
        continue;
      }
      const pad = "  ".repeat(Math.max(0, hit.p.depth - 1));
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
    }
    const { crossOriginFrames: _placeholders, ...rest } = doc;
    return { ...rest, lines, nodes, nodeCount, interactiveCount, webMcpTools };
  };
  return expand(raw, undefined, 1);
}

/** Renames a frame walk's `@eN` refs to `@fKeN`, only where a ref sits (after the role), never inside text. */
function rewriteFrameRefs(raw: RawSnapshotResult, frameIndex: number): RawSnapshotResult {
  const lines = raw.lines.map((line) => line.replace(/^(\s*\S+ )@e(\d+)/, `$1@f${frameIndex}e$2`));
  const nodes: Record<string, SnapshotNode> = {};
  for (const [ref, node] of Object.entries(raw.nodes)) {
    const renamed = `@f${frameIndex}${ref.slice(1)}`;
    nodes[renamed] = { ...node, ref: renamed };
  }
  return { ...raw, lines, nodes };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function lineIdentityKey(line: string): string | null {
  const refMatch = line.match(SNAPSHOT_REF_RE);
  if (refMatch) return `ref:${refMatch[0]}`;
  const indentMatch = line.match(/^(\s*)(\S+)/);
  const indent = indentMatch?.[1];
  const head = indentMatch?.[2];
  if (indent === undefined || head === undefined) return null;
  if (head === "page") return "page";
  return `${indent.length}:${head}`;
}

export type DiffOp = { type: "equal" | "delete" | "insert"; line: string };

/**
 * Exact O((N+M)D) Myers shortest-edit-script diff over snapshot lines.
 * Returns null if edit distance exceeds maxD (triggering automatic fallback to full tree).
 */
function myersDiffOps(prev: readonly string[], curr: readonly string[], maxD: number): DiffOp[] | null {
  const n = prev.length;
  const m = curr.length;
  if (n === 0) return curr.map((line) => ({ type: "insert", line }));
  if (m === 0) return prev.map((line) => ({ type: "delete", line }));

  const limit = Math.min(maxD, n + m);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      const vDown = v[k + 1 + offset] ?? 0;
      const vRight = v[k - 1 + offset] ?? 0;
      if (k === -d || (k !== d && vRight < vDown)) {
        x = vDown;
      } else {
        x = vRight + 1;
      }
      let y = x - k;
      while (x < n && y < m && prev[x] === curr[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) return null;

  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    if (!prevV) break;
    const k = x - y;
    const prevDown = prevV[k + 1 + offset] ?? 0;
    const prevRight = prevV[k - 1 + offset] ?? 0;
    const prevK = k === -d || (k !== d && prevRight < prevDown) ? k + 1 : k - 1;
    const prevX = prevV[prevK + offset] ?? 0;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push({ type: "equal", line: prev[x - 1] ?? "" });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: "insert", line: curr[y - 1] ?? "" });
      y--;
    } else {
      ops.push({ type: "delete", line: prev[x - 1] ?? "" });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: "equal", line: prev[x - 1] ?? "" });
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

/** Exact minimal line edit script; falls back to delete-all/insert-all past 2048 edits. */
export function lineDiffOps(prev: readonly string[], curr: readonly string[]): DiffOp[] {
  return (
    myersDiffOps(prev, curr, Math.min(2048, prev.length + curr.length)) ?? [
      ...prev.map((line): DiffOp => ({ type: "delete", line })),
      ...curr.map((line): DiffOp => ({ type: "insert", line })),
    ]
  );
}

export interface SnapshotDiffResult {
  changed: boolean;
  text: string | null;
}

export function computeMyersLineDiff(
  prevLines: readonly string[],
  currLines: readonly string[],
  snapshotId: number,
  baseSnapshotId: number,
): SnapshotDiffResult {
  const maxD = Math.min(256, Math.max(32, Math.floor((prevLines.length + currLines.length) * 0.75)));
  const ops = myersDiffOps(prevLines, currLines, maxD);
  if (!ops) {
    return { changed: true, text: null };
  }

  const out: string[] = [];
  let i = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (!op || op.type === "equal") {
      i++;
      continue;
    }

    const deletes: string[] = [];
    const inserts: string[] = [];
    while (i < ops.length) {
      const cur = ops[i];
      if (!cur || cur.type === "equal") break;
      if (cur.type === "delete") deletes.push(cur.line);
      else inserts.push(cur.line);
      i++;
    }

    if (deletes.length > 0 && inserts.length > 0) {
      // Match deletions and insertions sharing an id/ref/role key into compact `~ changed` lines.
      const usedInserts = new Set<number>();
      const insertByKey = new Map<string, number[]>();
      for (const [j, insLine] of inserts.entries()) {
        const key = lineIdentityKey(insLine);
        if (!key) continue;
        let bucket = insertByKey.get(key);
        if (!bucket) {
          bucket = [];
          insertByKey.set(key, bucket);
        }
        bucket.push(j);
      }

      for (const delLine of deletes) {
        const key = lineIdentityKey(delLine);
        const bucket = key ? insertByKey.get(key) : undefined;
        let matchedIdx: number | undefined;
        if (bucket) {
          for (;;) {
            const candidate = bucket.shift();
            if (candidate === undefined) break;
            if (!usedInserts.has(candidate)) {
              matchedIdx = candidate;
              break;
            }
          }
        }
        if (matchedIdx !== undefined) {
          usedInserts.add(matchedIdx);
          out.push(`~ ${inserts[matchedIdx] ?? ""}`);
        } else {
          out.push(`- ${delLine}`);
        }
      }

      for (const [j, insLine] of inserts.entries()) {
        if (!usedInserts.has(j)) {
          out.push(`+ ${insLine}`);
        }
      }
    } else {
      for (const delLine of deletes) out.push(`- ${delLine}`);
      for (const insLine of inserts) out.push(`+ ${insLine}`);
    }
  }

  if (out.length === 0) {
    return {
      changed: false,
      text: `# diff snap=${snapshotId} base=${baseSnapshotId} (unchanged)`,
    };
  }

  return {
    changed: true,
    text: [`# diff snap=${snapshotId} base=${baseSnapshotId}`, ...out].join("\n"),
  };
}

function lineDepth(line: string): number {
  let spaces = 0;
  while (spaces < line.length && line.charCodeAt(spaces) === 32) {
    spaces++;
  }
  return Math.floor(spaces / 2);
}

export function projectSnapshotQuery(
  lines: readonly string[],
  nodes: Record<string, SnapshotNode>,
  query: string,
  maxDescendantDepth = 2,
  maxDescendantsPerMatch = 8,
): { lines: string[]; nodes: Record<string, SnapshotNode> } {
  const normalized = query.trim().toLowerCase();
  if (!normalized || lines.length === 0) {
    return { lines: [...lines], nodes };
  }
  const tokens = normalized.split(/\s+/).filter(Boolean);

  const depths = lines.map(lineDepth);
  const parentOf = new Int32Array(lines.length).fill(-1);
  const stack: Array<{ idx: number; depth: number }> = [];
  for (const [i, d] of depths.entries()) {
    for (;;) {
      const top = stack[stack.length - 1];
      if (!top || top.depth < d) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent) {
      parentOf[i] = parent.idx;
    }
    stack.push({ idx: i, depth: d });
  }

  const matched = new Set<number>();
  for (const [i, line] of lines.entries()) {
    const refMatch = line.match(SNAPSHOT_REF_RE);
    const node = refMatch ? nodes[refMatch[0]] : undefined;
    const haystack = [
      line,
      node?.name ?? "",
      node?.role ?? "",
      node?.placeholder ?? "",
      node?.href ?? "",
      node?.value ?? "",
    ]
      .join(" ")
      .toLowerCase();

    if (haystack.includes(normalized) || tokens.every((tok) => haystack.includes(tok))) {
      matched.add(i);
    }
  }

  const keep = new Set<number>();
  if (lines.length > 0) keep.add(0);

  for (const m of matched) {
    keep.add(m);
    let p = parentOf[m] ?? -1;
    while (p >= 0) {
      keep.add(p);
      p = parentOf[p] ?? -1;
    }
    const baseDepth = depths[m] ?? 0;
    let addedDesc = 0;
    for (let j = m + 1; j < lines.length; j++) {
      const dj = depths[j] ?? 0;
      if (dj <= baseDepth) break;
      if (dj - baseDepth <= maxDescendantDepth && addedDesc < maxDescendantsPerMatch) {
        keep.add(j);
        addedDesc++;
      }
    }
  }

  const filteredLines: string[] = [];
  const keptRefs = new Set<string>();
  for (const [i, line] of lines.entries()) {
    if (!keep.has(i)) continue;
    filteredLines.push(line);
    const refMatch = line.match(SNAPSHOT_REF_RE);
    if (refMatch) keptRefs.add(refMatch[0]);
  }

  const filteredNodes: Record<string, SnapshotNode> = {};
  for (const ref of keptRefs) {
    const node = nodes[ref];
    if (node) filteredNodes[ref] = node;
  }

  return { lines: filteredLines, nodes: filteredNodes };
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

  buildOptionsKey(options: BudgetedSnapshotOptions): string {
    return JSON.stringify({
      maxNodes: options.maxNodes ?? 500,
      maxTextLength: options.maxTextLength ?? 120,
      includeText: options.includeText ?? true,
      query: options.query?.trim().toLowerCase() ?? "",
      budgetTokens: options.budgetTokens ?? null,
    });
  }

  finalize(
    raw: RawSnapshotResult,
    targetId: string,
    options: BudgetedSnapshotOptions,
    snapshotId: number,
    snapshotMs: number,
    capturedAtMs: number,
  ): PageSnapshot {
    const rawFullTree = raw.lines.join("\n");
    const rawFullTokens = estimateTokens(rawFullTree);

    const trimmedQuery = options.query?.trim();
    const hasQuery = Boolean(trimmedQuery);
    const queried =
      trimmedQuery && options.query !== undefined
        ? projectSnapshotQuery(raw.lines, raw.nodes, options.query)
        : { lines: raw.lines, nodes: raw.nodes };
    // A budget trims the full tree before diffing, so the stored baseline is exactly what the caller saw.
    const budgeted =
      options.budgetTokens === undefined
        ? null
        : budgetSnapshotTree(queried.lines.join("\n"), queried.nodes, options.budgetTokens);
    const projected = budgeted ? { lines: budgeted.tree.split("\n"), nodes: budgeted.nodes } : queried;

    const workingFullTree = projected.lines.join("\n");
    const workingFullTokens = estimateTokens(workingFullTree);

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
    let savedTokens = hasQuery || budgeted ? Math.max(0, rawFullTokens - workingFullTokens) : 0;

    if (wantDiff && !options.resetDiff && prev) {
      const diff = computeMyersLineDiff(prev.lines, projected.lines, snapshotId, prev.snapshotId);
      if (diff.text !== null && diff.text.length < workingFullTree.length) {
        const diffTokens = estimateTokens(diff.text);
        tree = diff.text;
        diffMode = "diff";
        estimatedTokens = diffTokens;
        savedTokens = Math.max(0, rawFullTokens - diffTokens);
      }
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
    });
  }
}

export interface SnapshotBudgetReport {
  readonly requestedTokens: number;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
  readonly keptNodes: number;
  readonly droppedNodes: number;
}

export interface BudgetedSnapshotOptions extends SnapshotOptions {
  /** Trim the rendered tree to roughly this many tokens (integer >= 32). */
  budgetTokens?: number;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "combobox",
  "checkbox",
  "radio",
  "menuitem",
  "tab",
  "searchbox",
  "switch",
  "slider",
  "option",
]);
const STRUCTURAL_HEAD_RE =
  /^(?:h[1-6]|main|navigation|banner|contentinfo|form|search|region|complementary|article|dialog|alertdialog|table|list|iframe|shadow)(?:\[|$)/;
const LINE_HEAD_RE = /^\s*(?:[-+~] )?(\S+)(?: (@(?:f\d+)?e\d+))?/;
/** Upper bound for one `  ... (N nodes omitted)` marker line, newline included. */
const OMITTED_MARKER_CHARS = 32;

export function assertSnapshotBudget(budgetTokens: number): void {
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < 32) {
    throw new RangeError(`budgetTokens must be an integer >= 32 (got ${budgetTokens}).`);
  }
}

/** Trims a snapshot tree to a token budget without renumbering refs; never mutates the input. */
export function applySnapshotTokenBudget(
  snapshot: PageSnapshot,
  budgetTokens: number,
): { snapshot: PageSnapshot; budget: SnapshotBudgetReport } {
  const { find: _find, findAll: _findAll, ...base } = snapshot;
  const trimmed = budgetSnapshotTree(snapshot.tree, snapshot.nodes, budgetTokens);
  const total = snapshot.tree.split("\n").length;
  const estimatedTokens = estimateTokens(trimmed.tree);
  return {
    snapshot: attachSnapshotHelpers({
      ...base,
      tree: trimmed.tree,
      nodes: trimmed.nodes,
      ...(trimmed.kept < total
        ? {
            estimatedTokens,
            savedTokens: base.savedTokens + Math.max(0, base.estimatedTokens - estimatedTokens),
          }
        : {}),
    }),
    budget: {
      requestedTokens: budgetTokens,
      estimatedTokens,
      truncated: trimmed.kept < total,
      keptNodes: trimmed.kept,
      droppedNodes: total - trimmed.kept,
    },
  };
}

function budgetSnapshotTree(
  tree: string,
  sourceNodes: Readonly<Record<string, SnapshotNode>>,
  budgetTokens: number,
): { tree: string; nodes: Record<string, SnapshotNode>; kept: number } {
  assertSnapshotBudget(budgetTokens);
  const lines = tree.split("\n");
  const budgetChars = budgetTokens * 4;
  if (tree.length <= budgetChars) return { tree, nodes: { ...sourceNodes }, kept: lines.length };

  const depths = lines.map(lineDepth);
  const parentOf: number[] = [];
  const stack: number[] = [];
  for (const [i, depth] of depths.entries()) {
    while (stack.length > 0 && (depths[stack.at(-1) ?? 0] ?? 0) >= depth) stack.pop();
    parentOf.push(stack.at(-1) ?? -1);
    stack.push(i);
  }
  const keptChildren = new Int32Array(lines.length);
  for (const p of parentOf) if (p >= 0) keptChildren[p] = (keptChildren[p] ?? 0) + 1;

  const dropped = new Uint8Array(lines.length);
  let chars = tree.length + 1;
  let runs = 0;
  const cost = () => chars + runs * OMITTED_MARKER_CHARS;
  const drop = (i: number) => {
    dropped[i] = 1;
    chars -= (lines[i]?.length ?? 0) + 1;
    runs += 1 - (dropped[i - 1] ?? 0) - (dropped[i + 1] ?? 0);
    const p = parentOf[i] ?? -1;
    if (p >= 0) keptChildren[p] = (keptChildren[p] ?? 0) - 1;
  };

  const isProtected = (i: number): boolean => {
    if (i === 0) return true;
    const head = LINE_HEAD_RE.exec(lines[i] ?? "");
    const role = head?.[1] ?? "";
    return (head?.[2] !== undefined && INTERACTIVE_ROLES.has(role)) || STRUCTURAL_HEAD_RE.test(role);
  };
  const candidates = lines
    .map((_, i) => i)
    .filter((i) => !isProtected(i))
    .sort((a, b) => (depths[b] ?? 0) - (depths[a] ?? 0) || b - a);
  for (const i of candidates) {
    if (cost() <= budgetChars) break;
    if ((keptChildren[i] ?? 0) === 0) drop(i);
  }

  const footer = `... (truncated to ~${budgetTokens} tokens)`;
  let cut = lines.length;
  if (cost() > budgetChars) {
    // Children always follow their parent, so cutting from the bottom never orphans a kept line.
    while (cut > 1 && cost() + footer.length + 1 > budgetChars) {
      cut--;
      if (dropped[cut]) {
        runs -= dropped[cut - 1] ? 0 : 1;
      } else {
        chars -= (lines[cut]?.length ?? 0) + 1;
      }
      dropped[cut] = 1;
    }
  }

  const out: string[] = [];
  const nodes: Record<string, SnapshotNode> = {};
  let kept = 0;
  let omitted = 0;
  for (let i = 0; i < cut; i++) {
    const line = lines[i] ?? "";
    if (dropped[i]) {
      omitted++;
      continue;
    }
    if (omitted > 0) out.push(`  ... (${omitted} nodes omitted)`);
    omitted = 0;
    out.push(line);
    kept++;
    for (const ref of line.match(SNAPSHOT_REF_RE_G) ?? []) {
      const node = sourceNodes[ref];
      if (node) nodes[ref] = node;
    }
  }
  if (omitted > 0) out.push(`  ... (${omitted} nodes omitted)`);
  if (cut < lines.length) out.push(footer);
  return { tree: out.join("\n"), nodes, kept };
}

export async function captureSnapshot(
  control: BrowserControl,
  options: BudgetedSnapshotOptions = {},
  bridge?: CdpSessionBridge | null,
  tracker?: SnapshotTracker,
  /** Write the read-only ref table (a watcher), never the owner table pinned acts resolve against. */
  scope: { readOnlyRefs?: boolean } = {},
  /** An owner walk already run in another eval (stamped with this tracker's next id). */
  prefetched?: { raw: RawSnapshotResult; ms: number },
): Promise<PageSnapshot> {
  if (options.budgetTokens !== undefined) assertSnapshotBudget(options.budgetTokens);
  const startedPerf = performance.now();
  const capturedAtMs = Date.now();
  const activeTracker = tracker ?? new SnapshotTracker();
  const snapshotId = activeTracker.nextSnapshotId();
  const activeBridge = bridge === undefined ? extractCdpBridge(control) : bridge;
  const isReadOnly =
    scope.readOnlyRefs === true || control.role === "observer" || control.capability === "read";

  const refScope: RefScope = isReadOnly ? { refs: "read_only" } : { refs: "owner", snapshotId };
  const topRaw = prefetched
    ? prefetched.raw
    : isReadOnly && activeBridge
      ? await activeBridge.runReadOnlyProbe<RawSnapshotResult>({ kind: "snapshot", options })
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
    : applySnapshotTokenBudget(snapshot, budgetTokens).snapshot.tree;
}

export interface SnapshotSearchOptions {
  contextLines?: number;
}

export interface SnapshotSearchResult {
  matchText: string;
  totalLines: number;
  matchedLines: number;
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

/** Keeps matching lines, ±contextLines around them, and every indentation ancestor; `...` marks gaps. */
export function scanSnapshot(
  snapshotText: string,
  pattern: string | RegExp,
  options: SnapshotSearchOptions = {},
): SnapshotSearchResult {
  const matches = snapshotLineMatcher(pattern);
  const context = Math.min(20, Math.max(0, Math.floor(options.contextLines ?? 3)));
  const lines = snapshotText.split("\n");
  const parentOf: number[] = [];
  const stack: Array<{ idx: number; indent: number }> = [];
  for (const [i, line] of lines.entries()) {
    const indent = line.length - line.trimStart().length;
    while ((stack.at(-1)?.indent ?? -1) >= indent) stack.pop();
    parentOf.push(stack.at(-1)?.idx ?? -1);
    stack.push({ idx: i, indent });
  }

  const keep = new Set<number>();
  let matchedLines = 0;
  for (const [i, line] of lines.entries()) {
    if (!matches(line)) continue;
    matchedLines++;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) {
      for (let p = j; p >= 0 && !keep.has(p); p = parentOf[p] ?? -1) keep.add(p);
    }
  }
  if (matchedLines === 0) return { matchText: "", totalLines: lines.length, matchedLines };

  const out: string[] = [];
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > prev + 1) out.push("...");
    out.push(lines[i] ?? "");
    prev = i;
  }
  if (prev < lines.length - 1) out.push("...");
  return { matchText: out.join("\n"), totalLines: lines.length, matchedLines };
}

export function searchSnapshot(
  snapshotText: string,
  pattern: string | RegExp,
  options?: SnapshotSearchOptions,
): string {
  return scanSnapshot(snapshotText, pattern, options).matchText;
}
