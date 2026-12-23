// SPDX-License-Identifier: Apache-2.0
// What changed between two pages, in as few lines as possible.
import { lineRefs } from "./snapshot-tree.ts";

const MIN_EDITS = 32;
const MAX_EDITS = 256;
const MAX_WATCHED_EDITS = 2_048;

type Edit = readonly [kind: " " | "-" | "+", line: string];

/** The shortest way from one to the other (Myers' algorithm). Undefined when it takes more than `most` edits. */
function shortestEdits(
  before: readonly string[],
  after: readonly string[],
  most: number,
): Edit[] | undefined {
  const limit = Math.min(most, before.length + after.length);
  // How many lines of `before` are done on each diagonal. One more on both sides, so that every one has neighbours.
  const middle = limit + 1;
  const done = new Int32Array(2 * limit + 3);
  const rounds: Int32Array[] = [];
  const next = (row: Int32Array, k: number, edits: number) => {
    const [skipped, added] = [(row[middle + k - 1] ?? 0) + 1, row[middle + k + 1] ?? 0];
    const isAdded = k === -edits || (k !== edits && skipped <= added);
    return isAdded ? { from: k + 1, x: added } : { from: k - 1, x: skipped };
  };
  const isOver = (x: number, k: number) => x >= before.length && x - k >= after.length;
  for (let edits = 0; edits <= limit; edits++) {
    rounds.push(done.slice());
    for (let k = -edits; k <= edits; k += 2) {
      let { x } = next(done, k, edits);
      while (x < before.length && x - k < after.length && before[x] === after[x - k]) x++;
      done[middle + k] = x;
      if (isOver(x, k)) return wayBack(edits);
    }
  }
  return undefined;

  function wayBack(edits: number): Edit[] {
    const way: Edit[] = [];
    let [x, y] = [before.length, after.length];
    for (let left = edits; left >= 0; left--) {
      const { from, x: reached } = next(rounds[left] ?? done, x - y, left);
      for (; x > reached && y > reached - (x - y); y--) way.push([" ", before[--x] ?? ""]);
      if (!left) break;
      if (from > x - y) way.push(["+", after[--y] ?? ""]);
      else way.push(["-", before[--x] ?? ""]);
    }
    return way.reverse();
  }
}

/** Runs of edits, and the lines at which each begins. */
function* changesIn(edits: readonly Edit[]) {
  let [oldLine, newLine] = [1, 1];
  let change: Edit[] = [];
  for (const edit of [...edits, [" ", ""] as const]) {
    if (edit[0] !== " ") {
      change.push(edit);
      continue;
    }
    const removed = change.filter(([kind]) => kind === "-");
    const added = change.filter(([kind]) => kind === "+");
    if (change.length) yield { oldLine, newLine, change, removed, added };
    oldLine += removed.length + 1;
    newLine += added.length + 1;
    change = [];
  }
}

/** What makes two lines the same element: its ref, or else its role and how deep it is. */
function identityOf(line: string): string | undefined {
  const [, indent = "", head] = /^(\s*)(\S+)/.exec(line) ?? [];
  return lineRefs(line)[0] ?? (head && head !== "page" ? `${indent.length}:${head}` : head);
}

/** For a model: `-` is gone, `+` is new, `~` is an element that changed. Undefined when little is the same. */
export function snapshotDiff(
  before: readonly string[],
  after: readonly string[],
  snapshotId: number,
  baseSnapshotId: number,
): string | undefined {
  const most = Math.floor((before.length + after.length) * 0.75);
  const edits = shortestEdits(before, after, Math.min(MAX_EDITS, Math.max(MIN_EDITS, most)));
  if (!edits) return undefined;
  const lines: string[] = [];
  for (const { removed, added } of changesIn(edits)) {
    const left = added.map(([, line]) => ({ line, identity: identityOf(line) }));
    for (const [, line] of removed) {
      const identity = identityOf(line);
      const at = identity === undefined ? -1 : left.findIndex((one) => one.identity === identity);
      const [changed] = at < 0 ? [] : left.splice(at, 1);
      lines.push(changed ? `~ ${changed.line}` : `- ${line}`);
    }
    for (const { line } of left) lines.push(`+ ${line}`);
  }
  const head = `# diff snap=${snapshotId} base=${baseSnapshotId}`;
  return lines.length ? [head, ...lines].join("\n") : `${head} (unchanged)`;
}

/** For programs: hunks without context, as `diff -U0` writes them. */
export function unifiedLineDiff(before: string, after: string) {
  const [old, now] = [before.split("\n"), after.split("\n")];
  const all: Edit[] = [
    ...old.map((line) => ["-", line] as const),
    ...now.map((line) => ["+", line] as const),
  ];
  const hunks: string[] = [];
  let [addedLines, removedLines] = [0, 0];
  for (const { oldLine, newLine, change, removed, added } of changesIn(
    shortestEdits(old, now, MAX_WATCHED_EDITS) ?? all,
  )) {
    const [from, to] = [removed.length ? oldLine : oldLine - 1, added.length ? newLine : newLine - 1];
    hunks.push(
      `@@ -${from},${removed.length} +${to},${added.length} @@`,
      ...change.map((edit) => edit.join("")),
    );
    addedLines += added.length;
    removedLines += removed.length;
  }
  return { diff: hunks.join("\n"), addedLines, removedLines };
}
