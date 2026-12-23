// SPDX-License-Identifier: Apache-2.0
// The lines of a snapshot: which element each one is, what it is inside of, and which of them to show.
import type { PageSnapshot } from "@belljar/contracts";

import { isCut, REF } from "./snapshot-lines.ts";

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
export function withAncestors(lines: readonly string[], wanted: readonly number[]): Set<number> {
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
  const kept = withAncestors(lines, [...wanted, ...lines.flatMap((line, i) => (isCut(line) ? i : []))]);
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
