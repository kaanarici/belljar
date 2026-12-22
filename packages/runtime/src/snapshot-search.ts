// SPDX-License-Identifier: Apache-2.0
// Finds text in a snapshot.
import { MAX_SEARCH_TOKENS, type SnapshotSearchMatchWire } from "@belljar/contracts";
import { assertSnapshotBudget, CHARS_PER_TOKEN, isCutNotice } from "./snapshot-budget.ts";
import { withAncestors } from "./snapshot-tree.ts";

const MAX_PATTERN_LENGTH = 500;
const MAX_CONTEXT_LINES = 20;
/** Room for the end of a line, and for a gap before it. */
const GAP_CHARS = 5;

export interface SnapshotSearchOptions {
  /** Lines to show before and after each match. 3 unless given. */
  readonly contextLines?: number;
  /** The longest answer. The whole page is searched either way. */
  readonly budgetTokens?: number;
}

function lineMatcher(pattern: string | RegExp): (line: string) => boolean {
  const source = typeof pattern === "string" ? pattern.trim() : pattern.source;
  if (!source || source === "(?:)") throw new RangeError("Snapshot search pattern must not be empty.");
  if (source.length > MAX_PATTERN_LENGTH)
    throw new RangeError(`Snapshot search pattern exceeds ${MAX_PATTERN_LENGTH} characters.`);
  if (typeof pattern !== "string") return (line) => line.search(pattern) >= 0;
  return (line) => line.toLowerCase().includes(pattern.toLowerCase());
}

/**
 * The lines that match, some around them, and all they are inside of. `...` stands for what is left out. When that is
 * too much, matches come before what is around them, and the last line says how many there are.
 */
export function scanSnapshot(
  tree: string,
  pattern: string | RegExp,
  { contextLines = 3, budgetTokens = MAX_SEARCH_TOKENS }: SnapshotSearchOptions = {},
): SnapshotSearchMatchWire {
  const isMatch = lineMatcher(pattern);
  const most = Math.min(budgetTokens, MAX_SEARCH_TOKENS);
  assertSnapshotBudget(most);
  const lines = tree.split("\n");
  // It is not on the page, so nobody finds it, but everybody hears it.
  const notice = isCutNotice(lines.at(-1)) ? lines.pop() : undefined;
  const found = lines.flatMap((line, i) => (isMatch(line) ? i : []));
  const answer = { totalLines: lines.length, matchedLines: found.length };
  if (!found.length) return { matchText: notice ?? "", ...answer, truncated: notice !== undefined };

  const context = Math.min(MAX_CONTEXT_LINES, Math.max(0, Math.floor(contextLines)));
  const near = found.flatMap((at) => Array.from({ length: 2 * context + 1 }, (_, i) => at - context + i));
  let kept = withAncestors(lines, near);
  const size = (at: number) => (lines[at]?.length ?? 0) + GAP_CHARS;
  let left = most * CHARS_PER_TOKEN - (notice ? notice.length + 1 : 0);
  let limit: string | undefined;
  if ([...kept].reduce((sum, at) => sum + size(at), 0) > left) {
    const advice =
      most < MAX_SEARCH_TOKENS
        ? `raise budgetTokens, up to ${MAX_SEARCH_TOKENS}`
        : "search for something rarer";
    const say = (shown: number) =>
      `... (answer cut at ${most} tokens: ${shown} of ${found.length} matches; ${advice})`;
    left -= say(found.length).length;
    const fitting = new Set<number>();
    const take = (wanted: readonly number[]) => {
      for (const at of wanted) {
        if (size(at) > left) continue;
        left -= size(at);
        fitting.add(at);
      }
    };
    take(found);
    limit = say(fitting.size);
    if (fitting.size) take([...kept].filter((at) => !fitting.has(at)));
    kept = fitting;
  }
  const shown = lines.flatMap((line, i) => (kept.has(i) ? line : !i || kept.has(i - 1) ? "..." : []));
  if (limit && !kept.has(lines.length - 1)) shown.pop();
  const matchText = [...shown, limit ?? [], notice ?? []].flat().join("\n");
  return { matchText, ...answer, truncated: (limit ?? notice) !== undefined };
}
