// SPDX-License-Identifier: Apache-2.0
// Finds text in a snapshot.
import { MAX_SEARCH_TOKENS, type SnapshotSearchMatchWire } from "@belljar/contracts";
import { assertSnapshotBudget, CHARS_PER_TOKEN } from "./snapshot-budget.ts";
import { isCut, type Lengths, plainText, shorten } from "./snapshot-lines.ts";
import { withAncestors } from "./snapshot-tree.ts";

const MAX_PATTERN_LENGTH = 500;
const MAX_CONTEXT_LINES = 20;
/** Lines are shown around their match when they are longer than this. */
const EXCERPT: Lengths = { text: 400, address: 200 };
/** Room for the end of a line, and for a gap before it. */
const GAP_CHARS = 5;

export interface SnapshotSearchOptions {
  /** Lines to show before and after each match. 3 unless given. */
  readonly contextLines?: number;
  /** The longest answer. The whole page is searched either way. */
  readonly budgetTokens?: number;
}

/** Where a line matches, if it does: in the words as they are read, or in the line as it is written. */
function lineMatcher(pattern: string | RegExp): (line: string) => number {
  const source = typeof pattern === "string" ? pattern.trim() : pattern.source;
  if (!source || source === "(?:)") throw new RangeError("Snapshot search pattern must not be empty.");
  if (source.length > MAX_PATTERN_LENGTH)
    throw new RangeError(`Snapshot search pattern exceeds ${MAX_PATTERN_LENGTH} characters.`);
  const indexIn = (text: string) =>
    typeof pattern === "string" ? text.toLowerCase().indexOf(pattern.toLowerCase()) : text.search(pattern);
  return (line) => {
    const at = indexIn(line);
    if (at >= 0) return at;
    const { text, placeOf } = plainText(line);
    const inText = indexIn(text);
    return inText < 0 ? -1 : placeOf(inText);
  };
}

/**
 * The lines that match, some around them, and all they are inside of. `...` stands for what is left out. When that is
 * too much, matches come before what is around them, and the last line says how many there are.
 */
export function scanSnapshot(
  tree: string | readonly string[],
  pattern: string | RegExp,
  { contextLines = 3, budgetTokens = MAX_SEARCH_TOKENS }: SnapshotSearchOptions = {},
): SnapshotSearchMatchWire {
  const placeIn = lineMatcher(pattern);
  const most = Math.min(budgetTokens, MAX_SEARCH_TOKENS);
  assertSnapshotBudget(most);
  const lines = typeof tree === "string" ? tree.split("\n") : tree;
  const cuts = lines.flatMap((line, i) => (isCut(line) ? i : []));
  const matches = new Map(
    lines.flatMap((line, i) => {
      const at = isCut(line) ? -1 : placeIn(line);
      return at < 0 ? [] : [[i, at] as const];
    }),
  );
  const found = [...matches.keys()];
  const context = Math.min(MAX_CONTEXT_LINES, Math.max(0, Math.floor(contextLines)));
  const near = found.flatMap((at) => Array.from({ length: 2 * context + 1 }, (_, i) => at - context + i));
  let kept = withAncestors(lines, [...near, ...cuts]);
  const short = new Map([...kept].map((at) => [at, shorten(lines[at] ?? "", EXCERPT, matches.get(at))]));
  const size = (at: number) => (short.get(at)?.length ?? 0) + GAP_CHARS;
  let left = most * CHARS_PER_TOKEN;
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
    const take = (wanted: Iterable<number>) => {
      for (const at of wanted) {
        if (size(at) > left || fitting.has(at)) continue;
        left -= size(at);
        fitting.add(at);
      }
    };
    take(cuts);
    take(found);
    const shown = found.filter((at) => fitting.has(at)).length;
    limit = say(shown);
    if (shown) take(kept);
    kept = fitting;
  }
  const shown = lines.flatMap((_, i) =>
    kept.has(i) ? (short.get(i) ?? []) : !i || kept.has(i - 1) ? "..." : [],
  );
  if (limit && !kept.has(lines.length - 1)) shown.pop();
  return {
    matchText: kept.size || limit ? [...shown, limit ?? []].flat().join("\n") : "",
    totalLines: lines.length,
    matchedLines: found.length,
    truncated: limit !== undefined || cuts.length > 0,
  };
}
