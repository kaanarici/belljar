import { lineRef } from "./snapshot-tree.ts";

function lineIdentityKey(line: string): string | null {
  const ref = lineRef(line);
  if (ref) return `ref:${ref}`;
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
