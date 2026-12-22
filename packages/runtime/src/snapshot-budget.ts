// SPDX-License-Identifier: Apache-2.0
// Makes a snapshot fit into what a model may read.
import { attachSnapshotHelpers, MAX_SNAPSHOT_NODES, type PageSnapshot } from "@belljar/contracts";
import { lineRef, nodesOn, treeLayout } from "./snapshot-tree.ts";

export const CHARS_PER_TOKEN = 4;
export const LEAST_TOKENS = 32;

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

const CUT = "... (page cut at ";
/** The last line of a tree that ends before its page does. */
export const cutNotice = (maxNodes: number): string =>
  maxNodes < MAX_SNAPSHOT_NODES
    ? `${CUT}${maxNodes} nodes; search it, or raise maxNodes up to ${MAX_SNAPSHOT_NODES})`
    : `${CUT}${maxNodes} nodes, the most one snapshot reads)`;
export const isCutNotice = (line = ""): boolean => line.startsWith(CUT);

const LANDMARK =
  /^\s*(?:[-+~] )?(?:h[1-6]|main|navigation|banner|contentinfo|form|search|region|complementary|article|dialog|alertdialog|table|list|iframe|shadow)(?:[[\s]|$)/;
/** At most this long is a line `  ... (N nodes omitted)`, with its end. */
const GAP_CHARS = 32;

export function assertSnapshotBudget(budgetTokens: number): void {
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < LEAST_TOKENS)
    throw new RangeError(`budgetTokens must be an integer >= ${LEAST_TOKENS} (got ${budgetTokens}).`);
}

/**
 * Leaves out lines until the rest fits: first what is neither a landmark nor has a ref, the deepest before the
 * others, and then from the end. Refs stay what they are.
 */
export function trimTree(
  lines: readonly string[],
  nodes: PageSnapshot["nodes"],
  budgetTokens: number | undefined,
) {
  if (budgetTokens === undefined) return { lines, nodes, kept: lines.length };
  assertSnapshotBudget(budgetTokens);
  const most = budgetTokens * CHARS_PER_TOKEN;
  let chars = lines.join("\n").length;
  if (chars <= most) return { lines, nodes, kept: lines.length };

  const { depths, parentOf } = treeLayout(lines);
  const children = new Map<number, number>();
  for (const parent of parentOf) children.set(parent, (children.get(parent) ?? 0) + 1);
  const dropped = new Set<number>();
  let gaps = 0;
  chars += 1;
  const isOver = (more = 0) => chars + gaps * GAP_CHARS + more > most;
  const size = (at: number) => (lines[at]?.length ?? 0) + 1;

  const isNeeded = (line: string) => {
    const ref = lineRef(line);
    return ref ? nodes[ref] : LANDMARK.test(line);
  };
  const others = lines.flatMap((line, i) => (i && !isNeeded(line) ? i : []));
  for (const i of others.sort((a, b) => (depths[b] ?? 0) - (depths[a] ?? 0) || b - a)) {
    if (!isOver()) break;
    if (children.get(i)) continue;
    gaps += 1 - Number(dropped.has(i - 1)) - Number(dropped.has(i + 1));
    chars -= size(i);
    dropped.add(i);
    const parent = parentOf[i] ?? -1;
    children.set(parent, (children.get(parent) ?? 0) - 1);
  }
  // Whatever is inside an element comes after it, so nothing that stays loses what it is inside of.
  const footer = `... (truncated to ~${budgetTokens} tokens)`;
  let end = lines.length;
  if (isOver())
    while (end > 1 && isOver(footer.length + 1)) {
      end--;
      if (!dropped.has(end)) chars -= size(end);
      else if (!dropped.has(end - 1)) gaps--;
    }

  const shown: string[] = [];
  let [kept, omitted] = [0, 0];
  const endGap = () => {
    if (omitted) shown.push(`  ... (${omitted} nodes omitted)`);
    omitted = 0;
  };
  for (const [i, line] of lines.slice(0, end).entries()) {
    if (dropped.has(i)) omitted++;
    else {
      endGap();
      shown.push(line);
      kept++;
    }
  }
  endGap();
  if (end < lines.length) shown.push(footer);
  return { lines: shown, nodes: nodesOn(shown, nodes), kept };
}

/** The same snapshot with a tree of at most about this many tokens, and what was left out. */
export function applySnapshotTokenBudget(
  { find: _, findAll: __, ...page }: PageSnapshot,
  budgetTokens: number,
) {
  const lines = page.tree.split("\n");
  const { lines: shown, nodes, kept } = trimTree(lines, page.nodes, budgetTokens);
  const tree = shown.join("\n");
  const estimatedTokens = estimateTokens(tree);
  const savedTokens = page.savedTokens + Math.max(0, page.estimatedTokens - estimatedTokens);
  return {
    snapshot: attachSnapshotHelpers({ ...page, tree, nodes, estimatedTokens, savedTokens }),
    budget: {
      requestedTokens: budgetTokens,
      estimatedTokens,
      truncated: kept < lines.length,
      keptNodes: kept,
      droppedNodes: lines.length - kept,
    },
  };
}
