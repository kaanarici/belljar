// SPDX-License-Identifier: Apache-2.0
import {
  attachSnapshotHelpers,
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import { lineRef, treeLayout, visibleNodes } from "./snapshot-tree.ts";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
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

const STRUCTURAL_HEAD_RE =
  /^(?:h[1-6]|main|navigation|banner|contentinfo|form|search|region|complementary|article|dialog|alertdialog|table|list|iframe|shadow)(?:\[|$)/;
const LINE_HEAD_RE = /^\s*(?:[-+~] )?(\S+)/;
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

export function budgetSnapshotTree(
  tree: string,
  sourceNodes: Readonly<Record<string, SnapshotNode>>,
  budgetTokens: number,
): { tree: string; nodes: Record<string, SnapshotNode>; kept: number } {
  assertSnapshotBudget(budgetTokens);
  const lines = tree.split("\n");
  const budgetChars = budgetTokens * 4;
  if (tree.length <= budgetChars) return { tree, nodes: { ...sourceNodes }, kept: lines.length };

  const { depths, parentOf } = treeLayout(lines);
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
    const line = lines[i] ?? "";
    const ref = lineRef(line);
    return ref ? !!sourceNodes[ref] : STRUCTURAL_HEAD_RE.test(LINE_HEAD_RE.exec(line)?.[1] ?? "");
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
  }
  if (omitted > 0) out.push(`  ... (${omitted} nodes omitted)`);
  if (cut < lines.length) out.push(footer);
  return { tree: out.join("\n"), nodes: visibleNodes(out, sourceNodes), kept };
}
