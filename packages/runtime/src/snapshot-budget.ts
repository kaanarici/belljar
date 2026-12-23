// SPDX-License-Identifier: Apache-2.0
// Makes a snapshot fit into what a model may read.
import { attachSnapshotHelpers, type PageSnapshot } from "@belljar/contracts";
import { onlyControls } from "./snapshot-lines.ts";
import { lineRefs, nodesOn, treeLayout } from "./snapshot-tree.ts";

export const CHARS_PER_TOKEN = 4;
const LEAST_TOKENS = 32;

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

const LANDMARK =
  /^\s*(?:[-+~] )?(?:h[1-6]|main|navigation|banner|contentinfo|form|search|region|complementary|article|dialog|alertdialog|table|list|iframe|popup|\.\.\.)(?:[[\s]|$)/;
const TEXT = /^\s*text "/;
/** At most this long is a line `  ... (N nodes omitted)`, with its end. */
const GAP_CHARS = 32;

export function assertSnapshotBudget(budgetTokens: number): void {
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens < LEAST_TOKENS)
    throw new RangeError(`budgetTokens must be an integer >= ${LEAST_TOKENS} (got ${budgetTokens}).`);
}

/**
 * Leaves out text until the rest fits: first what is neither a landmark nor a control, the deepest before the
 * others, and then lines from the end. Refs stay what they are.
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
  const lineAt = (at: number) => (slimmed.has(at) ? slim.get(at) : lines[at]) ?? "";
  const size = (at: number) => lineAt(at).length + 1;

  const isNeeded = (line: string) => {
    const refs = lineRefs(line);
    return refs.length ? refs.some((ref) => nodes[ref]) : LANDMARK.test(line);
  };
  // The controls in a text stay when the text goes.
  const slim = new Map(
    lines.flatMap((line, i) => {
      const controls = i && isNeeded(line) && TEXT.test(line) ? onlyControls(line) : undefined;
      return controls === undefined ? [] : [[i, controls] as const];
    }),
  );
  const slimmed = new Set<number>();
  // Open popups are at the top, and what one looks at first goes last.
  let page = 1;
  while (page < lines.length && ((depths[page] ?? 0) > 1 || /^\s*popup\b/.test(lines[page] ?? ""))) page++;
  const others = lines.flatMap((line, i) => (i >= page && (slim.has(i) || !isNeeded(line)) ? i : []));
  for (const i of others.sort((a, b) => (depths[b] ?? 0) - (depths[a] ?? 0) || b - a)) {
    if (!isOver()) break;
    const controls = slim.get(i);
    if (controls !== undefined) {
      chars -= size(i) - controls.length - 1;
      slimmed.add(i);
      continue;
    }
    if (children.get(i)) continue;
    gaps += 1 - Number(dropped.has(i - 1)) - Number(dropped.has(i + 1));
    chars -= size(i);
    dropped.add(i);
    const parent = parentOf[i] ?? -1;
    children.set(parent, (children.get(parent) ?? 0) - 1);
  }
  // Whatever is inside an element comes after it, so nothing that stays loses what it is inside of.
  const footer = `... (truncated to ~${budgetTokens} tokens: search it, or raise budgetTokens)`;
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
      shown.push(slimmed.has(i) ? lineAt(i) : line);
      kept++;
    }
  }
  endGap();
  if (end < lines.length) shown.push(footer);
  return { lines: shown, nodes: nodesOn(shown, nodes), kept: kept - slimmed.size };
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
