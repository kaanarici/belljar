// SPDX-License-Identifier: Apache-2.0
import type { SnapshotNode } from "@belljar/contracts";
import type { RawSnapshotResult } from "@belljar/engine/internal";

/** An actionable ref: `@eN` in the top document, `@fKeN` inside cross-origin frame `K`. */
export const SNAPSHOT_REF_PATTERN = "@(?:f\\d+)?e\\d+";
// Only the slot after the role carries identity. Page text and attributes may also contain "@eN".
export const REF_SLOT = new RegExp(
  String.raw`^(\s*(?:[-+~] )?[\w-]+(?: [\w-]+)* )(${SNAPSHOT_REF_PATTERN})(?= |$)`,
);
export function lineRef(line: string): string | undefined {
  return REF_SLOT.exec(line)?.[2];
}

export function treeLayout(lines: readonly string[]) {
  const depths = lines.map((line) => (line.length - line.trimStart().length) / 2);
  const parentOf: number[] = [];
  const stack: number[] = [];
  for (const [i, depth] of depths.entries()) {
    while ((depths[stack.at(-1) ?? -1] ?? -1) >= depth) stack.pop();
    parentOf.push(stack.at(-1) ?? -1);
    stack.push(i);
  }
  return { depths, parentOf };
}

export function visibleNodes(lines: readonly string[], nodes: Readonly<Record<string, SnapshotNode>>) {
  const visible: Record<string, SnapshotNode> = {};
  for (const line of lines) {
    const ref = lineRef(line);
    if (ref && nodes[ref]) visible[ref] = nodes[ref];
  }
  return visible;
}

export function keepBranch(keep: Set<number>, parentOf: number[], i: number) {
  for (let p = i; p >= 0 && !keep.has(p); p = parentOf[p] ?? -1) keep.add(p);
}

export function interactiveTree({ lines, nodes }: Pick<RawSnapshotResult, "lines" | "nodes">) {
  const { parentOf } = treeLayout(lines);
  const keep = new Set([0]);
  for (const [i, line] of lines.entries()) {
    const ref = lineRef(line);
    if (ref && nodes[ref]) keepBranch(keep, parentOf, i);
  }
  return selectLines(lines, nodes, keep);
}

function selectLines(lines: readonly string[], nodes: Record<string, SnapshotNode>, keep: Set<number>) {
  const selected = lines.filter((_, i) => keep.has(i));
  return { lines: selected, nodes: visibleNodes(selected, nodes) };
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

  const { depths, parentOf } = treeLayout(lines);
  const keep = new Set([0]);
  for (const [i, line] of lines.entries()) {
    const ref = lineRef(line);
    const node = ref ? nodes[ref] : undefined;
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

    if (!tokens.every((tok) => haystack.includes(tok))) continue;
    keepBranch(keep, parentOf, i);
    const baseDepth = depths[i] ?? 0;
    let addedDesc = 0;
    for (let j = i + 1; j < lines.length && addedDesc < maxDescendantsPerMatch; j++) {
      const dj = depths[j] ?? 0;
      if (dj <= baseDepth) break;
      if (dj - baseDepth <= maxDescendantDepth) {
        keep.add(j);
        addedDesc++;
      }
    }
  }

  return selectLines(lines, nodes, keep);
}
