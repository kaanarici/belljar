// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { attachSnapshotHelpers, type SnapshotNode } from "@belljar/contracts";
import { executeSandboxedScript } from "../src/script.ts";

const ORIGIN = "https://shop.test";

describe("unified snapshot target matching", () => {
  function makeSnap(nodes: SnapshotNode[]) {
    return attachSnapshotHelpers({
      snapshotId: 7,
      url: ORIGIN,
      title: "",
      tree: "",
      nodes: Object.fromEntries(nodes.map((n) => [n.ref, n])),
      nodeCount: nodes.length,
      interactiveCount: nodes.length,
      diffMode: "full" as const,
      estimatedTokens: 0,
      savedTokens: 0,
      webMcpTools: [],
      snapshotMs: 0,
      capturedAtMs: 0,
    });
  }

  test("matches both identical Buy nodes with global and sticky regexes without lastIndex skips (host and sandbox VM)", async () => {
    const buyNodes: SnapshotNode[] = [
      { ref: "@e1", role: "button", tag: "button", name: "Buy" },
      { ref: "@e2", role: "button", tag: "button", name: "Buy" },
    ];
    const snap = makeSnap(buyNodes);
    const globalRe = /Buy/g;
    expect(snap.findAll({ name: globalRe }).map((n) => n.ref)).toEqual(["@e1", "@e2"]);
    expect(globalRe.lastIndex).toBe(0);
    const stickyRe = /Buy/y;
    expect(snap.findAll({ name: stickyRe }).map((n) => n.ref)).toEqual(["@e1", "@e2"]);
    expect(stickyRe.lastIndex).toBe(0);

    // Neither spaces nor case matter, and an exact name wins over one that contains it.
    const spacedSnap = makeSnap([
      { ref: "@e3", role: "button", tag: "button", name: "  Place   order  " },
      { ref: "@e4", role: "button", tag: "button", name: "Place order now" },
    ]);
    expect(spacedSnap.find({ role: " BUTTON ", name: "place order" })?.ref).toBe("@e3");

    // Sandboxed script VM uses the same unified matcher and also matches both Buy nodes for /Buy/g.
    const vmRes = await executeSandboxedScript<string[]>(
      {
        goto: async () => {
          throw new Error("unused");
        },
        snapshot: async () => snap,
        act: async () => {
          throw new Error("unused");
        },
        run: async () => {
          throw new Error("unused");
        },
        detectHandoff: async () => ({ needed: false, url: ORIGIN }),
      },
      `
        const s = await page.snapshot();
        try { s.find({ name: "Buy" }); } catch (error) { log(error.reason, error.message); }
        return s.findAll({ name: /Buy/g }).map((n) => n.ref);
      `,
      { timeoutMs: 2_000 },
    );
    expect(vmRes.ok).toBe(true);
    expect(vmRes.value).toEqual(["@e1", "@e2"]);
    expect(vmRes.logs).toEqual(['ambiguous_ref 2 elements match: button "Buy" @e1, button "Buy" @e2']);
  });

  test("a name that fits several is refused with their refs, unless one of them has exactly that name", () => {
    const named = (...names: string[]) =>
      makeSnap(names.map((name, i) => ({ ref: `@e${i + 1}`, role: "button", tag: "button", name })));
    const refused = {
      reason: "ambiguous_ref",
      message: '2 elements match: button "Buy" @e1, button "Buy" @e2',
    };
    for (const query of [{ name: "Buy" }, { role: "button" }, { name: /buy/i }, { name: "buy", exact: true }])
      expect(() => named("Buy", "Buy").find(query)).toThrow(expect.objectContaining(refused));
    expect(named("Buy", "Buy").find({ name: "Sell" })).toBeUndefined();
    expect(named("Buy now", "Buy", "Buy later").find({ name: "Buy" })?.ref).toBe("@e2");
  });
});
