import { describe, expect, test } from "bun:test";
import {
  attachSnapshotHelpers,
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import { SnapshotTracker } from "../src/snapshot.ts";
import { applySnapshotTokenBudget, estimateTokens } from "../src/snapshot-budget.ts";
import { snapshotDiff, unifiedLineDiff } from "../src/snapshot-diff.ts";
import { projectSnapshotQuery } from "../src/snapshot-tree.ts";

function makeSnapshot(lines: string[]): PageSnapshot {
  const nodes: Record<string, SnapshotNode> = {};
  for (const line of lines) {
    const m = line.match(/^\s*(\S+) (@(?:f\d+)?e\d+)/);
    if (m?.[1] && m[2]) nodes[m[2]] = { ref: m[2], role: m[1], tag: m[1] === "link" ? "a" : m[1] };
    for (const [, ref = ""] of line.matchAll(/ (@e\d+) [^\s\]]+\]/g))
      nodes[ref] = { ref, role: "link", tag: "a" };
  }
  const tree = lines.join("\n");
  return attachSnapshotHelpers({
    snapshotId: 7,
    url: "https://shop.test/",
    title: "Shop",
    tree,
    nodes,
    nodeCount: lines.length,
    interactiveCount: Object.keys(nodes).length,
    diffMode: "full",
    estimatedTokens: estimateTokens(tree),
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: 1,
    capturedAtMs: 1,
  });
}

function bigTree(): string[] {
  const lines = [
    'page "Shop" (https://shop.test/)',
    "  banner",
    '    link @e1 "Home"',
    "  main",
    '    h1 "Products"',
  ];
  let ref = 2;
  for (let i = 0; i < 30; i++) {
    lines.push(`    listitem "Product ${i}"`);
    lines.push(`      text "A long marketing description for product number ${i} that nobody needs"`);
    lines.push(`      button @e${ref++} "Add ${i}"`);
  }
  lines.push("  contentinfo", '    link @e99 "Privacy"');
  return lines;
}

describe("snapshot ref identity", () => {
  test("only the ref after a role identifies a control, including frame refs", () => {
    const lines = [
      'page "@e2"',
      '  text "Sale @e2"',
      '  button @f1e3 "Buy @e2"',
      '  button @e2 "Remove"',
    ] as const;
    const nodes = {
      "@e2": { ref: "@e2", role: "button", tag: "button", name: "Remove" },
      "@f1e3": { ref: "@f1e3", role: "button", tag: "button", name: "Buy @e2" },
    };
    expect(projectSnapshotQuery({ lines, nodes }, "Remove").lines).toEqual([lines[0], lines[3]]);
    expect(Object.keys(projectSnapshotQuery({ lines, nodes }, "Buy").nodes)).toEqual(["@f1e3"]);
    const diff = snapshotDiff(['  text "Sale @e2"'], [lines[3]], 2, 1);
    expect(diff).toContain('-   text "Sale @e2"');
    expect(diff).toContain('+   button @e2 "Remove"');
  });

  test("a budget takes the text around controls before it takes a control, and an open popup last", () => {
    const [open, sentence] = ['      text "Are you sure?"', `Read ${"many words ".repeat(20)}`];
    const lines = [
      'page "Shop" (https://shop.test/)',
      "  popup dialog",
      open,
      `  text "${sentence}[the terms @e1 /terms] or [ask us @e2 /ask], not \\@e3."`,
      `  text "${"filler ".repeat(40)}"`,
    ];
    const { snapshot, budget } = applySnapshotTokenBudget(makeSnapshot(lines), 80);
    expect(snapshot.tree.split("\n")).toEqual([
      ...lines.slice(0, 3),
      '  text "[the terms @e1 /terms] [ask us @e2 /ask]"',
      "  ... (1 nodes omitted)",
    ]);
    expect(Object.keys(snapshot.nodes)).toEqual(["@e1", "@e2"]);
    expect(budget).toMatchObject({ truncated: true, droppedNodes: 2 });
  });

  test("a kept label cannot bring back an omitted control", () => {
    const snap = makeSnapshot(['page "Shop"', '  button @e1 "Ask @e99"', ...bigTree().slice(5)]);
    const { snapshot } = applySnapshotTokenBudget(snap, 64);
    expect(snapshot.tree).toContain("Ask @e99");
    expect(snapshot.tree).not.toContain("Privacy");
    expect(snapshot.nodes["@e99"]).toBeUndefined();
  });
});

describe("applySnapshotTokenBudget", () => {
  test("drops leaf text first and keeps every interactive ref byte-identical", () => {
    const snap = makeSnapshot(bigTree());
    const before = snap.tree;
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 720);

    expect(snap.tree).toBe(before);
    expect(budget).toMatchObject({ requestedTokens: 720, truncated: true });
    expect(budget.droppedNodes).toBeGreaterThan(0);
    expect(budget.keptNodes + budget.droppedNodes).toBe(snap.tree.split("\n").length);
    expect(budget.estimatedTokens).toBeLessThanOrEqual(720);
    expect(snapshot.estimatedTokens).toBe(estimateTokens(snapshot.tree));
    expect(snapshot.tree).not.toContain("product number 29");
    expect(snapshot.tree).toContain("nodes omitted)");
    expect(snapshot.tree).toContain('h1 "Products"');
    for (const line of snap.tree.split("\n").filter((l) => /button @e|link @e/.test(l))) {
      expect(snapshot.tree.split("\n")).toContain(line);
    }
    expect(Object.keys(snapshot.nodes).sort()).toEqual(Object.keys(snap.nodes).sort());
    expect(snapshot.findAll({ role: "button" })).toHaveLength(30);
  });

  test("truncates interactive lines bottom-up with a footer when leaf trimming is not enough", () => {
    const snap = makeSnapshot(bigTree());
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 64);
    const lines = snapshot.tree.split("\n");

    expect(budget.truncated).toBe(true);
    expect(budget.estimatedTokens).toBeLessThanOrEqual(64);
    expect(lines.at(-1)).toBe("... (truncated to ~64 tokens: search it, or raise budgetTokens)");
    expect(lines[0]).toBe('page "Shop" (https://shop.test/)');
    expect(snapshot.tree).not.toContain("@e99");
    expect(snapshot.nodes["@e99"]).toBeUndefined();
    for (const ref of snapshot.tree.match(/@e\d+/g) ?? []) expect(snapshot.nodes[ref]?.ref).toBe(ref);
    const original = snap.tree.split("\n");
    for (const [i, line] of original.entries()) {
      if (!lines.includes(line) || i === 0) continue;
      const indent = line.length - line.trimStart().length;
      const parent = original.slice(0, i).findLast((l) => l.length - l.trimStart().length < indent);
      expect(lines).toContain(parent ?? "");
    }
    expect(lines).toContain("  banner");
  });

  test("returns an untouched copy inside budget and rejects bad budgets", () => {
    const snap = makeSnapshot(bigTree());
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 100_000);
    expect(snapshot).not.toBe(snap);
    expect(snapshot.tree).toBe(snap.tree);
    expect(budget).toMatchObject({ truncated: false, droppedNodes: 0 });
    for (const bad of [31, 0, -5, 64.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => applySnapshotTokenBudget(snap, bad)).toThrow(RangeError);
    }
  });
});

describe("interactive snapshots", () => {
  test("keeps only controls and their context with an independent diff baseline", () => {
    const lines = [
      'page "Shop"',
      '  text "Tip @e3"',
      "  main[Checkout]",
      '    textbox @e1 "Address"',
      "    iframe[Card]",
      '      button @f1e2 "Pay"',
      "  contentinfo",
      '    text "Delivery details"',
    ];
    const raw = { ...makeSnapshot(lines), lines };
    const tracker = new SnapshotTracker();
    const capture = (options: SnapshotOptions) =>
      tracker.finalize(raw, "shop", options, tracker.nextSnapshotId(), 1, 1);
    const full = capture({});
    const controls = capture({ interactive: true });
    expect(controls.diffMode).toBe("full");
    expect(controls.tree.split("\n")).toEqual([lines[0]!, ...lines.slice(2, 6)]);
    expect(controls.nodes).toEqual(full.nodes);
    expect(controls.savedTokens).toBe(full.estimatedTokens - controls.estimatedTokens);
    expect(capture({ interactive: true }).diffMode).toBe("diff");
    expect(capture({}).tree).toContain("base=1 (unchanged)");
    const pay = capture({ query: "Pay", interactive: true });
    expect(Object.keys(pay.nodes)).toEqual(["@f1e2"]);
    expect(pay.tree).toContain("iframe[Card]");
    const none = capture({ query: "Delivery", interactive: true });
    expect(none.tree).toBe(lines[0]!);
    expect(none.nodes).toEqual({});
  });
});

describe("budgeted snapshot diff baseline", () => {
  test("lines a budget hid are never treated as already seen by a later diff", () => {
    const lines = [
      'page "Shop"',
      '  heading "Deals"',
      ...Array.from({ length: 40 }, (_, i) => `    text "row ${i} ${"x".repeat(40)}"`),
    ];
    const raw = {
      url: "https://shop.test/",
      title: "Shop",
      lines,
      nodes: {},
      nodeCount: lines.length,
      interactiveCount: 0,
    };
    const tracker = new SnapshotTracker();
    const budgeted = tracker.finalize(raw, "t", { budgetTokens: 64 }, 1, 1, 1);
    expect(budgeted.tree).not.toContain("row 39");
    expect(budgeted.estimatedTokens).toBeLessThanOrEqual(64);

    const again = tracker.finalize(raw, "t", { budgetTokens: 64 }, 2, 1, 1);
    expect(again.diffMode).toBe("diff");
    expect(again.tree).not.toContain("row 39");

    const full = tracker.finalize(raw, "t", {}, 3, 1, 1);
    expect(full.diffMode).toBe("full");
    expect(full.tree).toContain("row 39");
  });
});

describe("unifiedLineDiff", () => {
  test("emits zero-context hunks with exact counts", () => {
    const out = unifiedLineDiff(["a", "b", "c"].join("\n"), ["a", "B", "c", "d"].join("\n"));
    expect(out).toEqual({
      diff: ["@@ -2,1 +2,1 @@", "-b", "+B", "@@ -3,0 +4,1 @@", "+d"].join("\n"),
      addedLines: 2,
      removedLines: 1,
    });
  });
});
