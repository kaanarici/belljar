// SPDX-License-Identifier: Apache-2.0
// The lines of a snapshot: which element each one is, what it is inside of, and which of them to show.
import type { PageSnapshot } from "@belljar/contracts";

import { CUT, type Lengths, plainText, REF, shorten } from "./snapshot-lines.ts";

type View = { readonly lines: readonly string[]; readonly nodes: PageSnapshot["nodes"] };

/** The controls on a line: one of its own, or those in its text. */
export const lineRefs = (line: string): string[] => line.match(REF) ?? [];

export function treeLayout(lines: readonly string[]) {
  const depths = lines.map((line) => (line.length - line.trimStart().length) / 2);
  const around: number[] = [];
  const parentOf = depths.map((depth, i) => {
    while ((depths[around.at(-1) ?? -1] ?? -1) >= depth) around.pop();
    const parent = around.at(-1) ?? -1;
    around.push(i);
    return parent;
  });
  return { depths, parentOf };
}

/** These lines and all they are inside of. */
function withAncestors(lines: readonly string[], wanted: readonly number[]): Set<number> {
  const { parentOf } = treeLayout(lines);
  const kept = new Set<number>();
  for (let at of wanted) for (; at >= 0 && !kept.has(at); at = parentOf[at] ?? -1) kept.add(at);
  return kept;
}

export function nodesOn(lines: readonly string[], nodes: View["nodes"]): View["nodes"] {
  const refs = lines.flatMap(lineRefs);
  return Object.fromEntries(refs.flatMap((ref) => (nodes[ref] ? [[ref, nodes[ref]]] : [])));
}

function only({ lines, nodes }: View, wanted: readonly number[]) {
  const kept = withAncestors(lines, wanted);
  const shown = lines.filter((_, i) => kept.has(i));
  return { lines: shown, nodes: nodesOn(shown, nodes) };
}

/** What one can click or fill in, and where it is. */
export function interactiveTree(view: View) {
  const isInteractive = (line: string) => lineRefs(line).some((ref) => view.nodes[ref]);
  return only(view, [0, ...view.lines.flatMap((line, i) => (isInteractive(line) ? i : []))]);
}

const INNER_LEVELS = 2;
const INNER_LINES = 8;

/** The elements that hold every word, with some of what is inside them. */
export function projectSnapshotQuery(view: View, query: string) {
  const words = query.toLowerCase().split(/\s+/);
  const { depths } = treeLayout(view.lines);
  const wanted = [0];
  for (const [i, line] of view.lines.entries()) {
    const about = lineRefs(line).flatMap((ref) => {
      const { name, label, role, placeholder, href, value } = view.nodes[ref] ?? {};
      return [name, label, role, placeholder, href, value];
    });
    const text = [line, ...about].join(" ").toLowerCase();
    if (!words.every((word) => text.includes(word))) continue;
    const isInside = (at: number) => (depths[at] ?? 0) > (depths[i] ?? 0);
    const inner: number[] = [];
    for (let at = i + 1; isInside(at) && inner.length < INNER_LINES; at++)
      if ((depths[at] ?? 0) <= (depths[i] ?? 0) + INNER_LEVELS) inner.push(at);
    wanted.push(i, ...inner);
  }
  return only(view, wanted);
}

const MAX_PATTERN_LENGTH = 500;
const MAX_CONTEXT_LINES = 20;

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

/** Lines are shown around their match when they are longer than this. */
const EXCERPT: Lengths = { text: 400, address: 200 };

/** The lines that match, some around them, and all they are inside of. `...` stands for what is left out. */
export function scanSnapshot(
  tree: string | readonly string[],
  pattern: string | RegExp,
  { contextLines = 3 }: { contextLines?: number } = {},
) {
  const placeIn = lineMatcher(pattern);
  const lines = typeof tree === "string" ? tree.split("\n") : tree;
  const context = Math.min(MAX_CONTEXT_LINES, Math.max(0, Math.floor(contextLines)));
  // Where the page was cut is no text of it, but always worth saying.
  const isCut = (line: string) => line.trimStart().startsWith(CUT);
  const matches = new Map(
    lines.flatMap((line, i) => {
      const at = isCut(line) ? -1 : placeIn(line);
      return at < 0 ? [] : [[i, at] as const];
    }),
  );
  const near = [...matches.keys()].flatMap((at) =>
    Array.from({ length: 2 * context + 1 }, (_, i) => at - context + i),
  );
  const cuts = lines.flatMap((line, i) => (isCut(line) ? i : []));
  const kept = withAncestors(lines, [...near, ...cuts]);
  const shown = lines.flatMap((line, i) =>
    kept.has(i) ? shorten(line, EXCERPT, matches.get(i)) : !i || kept.has(i - 1) ? "..." : [],
  );
  return {
    matchText: matches.size || cuts.length ? shown.join("\n") : "",
    totalLines: lines.length,
    matchedLines: matches.size,
  };
}
