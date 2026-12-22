import { describe, expect, test } from "bun:test";
import { scanSnapshot } from "../src/snapshot-tree.ts";

const searchSnapshot = (...args: Parameters<typeof scanSnapshot>) => scanSnapshot(...args).matchText;

const TREE = [
  'page "Shop" (https://shop.test/)',
  "  banner",
  '    link @e1 "Home"',
  '    link @e2 "Cart"',
  "  main",
  "    list",
  '      listitem "Apples"',
  '        button @e3 "Add apples"',
  '      listitem "Pears"',
  '        button @e4 "Add pears"',
  '      listitem "Plums"',
  '        button @e5 "Add plums"',
  "  contentinfo",
  '    link @e6 "Privacy"',
].join("\n");

describe("searchSnapshot", () => {
  test("keeps every ancestor of a deep match and marks gaps", () => {
    expect(searchSnapshot(TREE, "add pears", { contextLines: 0 })).toBe(
      [
        'page "Shop" (https://shop.test/)',
        "...",
        "  main",
        "    list",
        "...",
        '      listitem "Pears"',
        '        button @e4 "Add pears"',
        "...",
      ].join("\n"),
    );
  });

  test("leaves @eN refs byte-identical", () => {
    const out = searchSnapshot(TREE, /button @e\d+/);
    const refs = out.match(/@e\d+/g);
    expect(refs).toEqual(["@e3", "@e4", "@e5", "@e6"]);
    for (const line of out.split("\n")) {
      if (line !== "...") expect(TREE.split("\n")).toContain(line);
    }
  });

  test("emits leading, middle and trailing gap markers", () => {
    const flat = ["a", "b", "c", "d", "e", "f", "g"].join("\n");
    expect(searchSnapshot(flat, /^[ce]$/, { contextLines: 0 })).toBe(
      ["...", "c", "...", "e", "..."].join("\n"),
    );
    expect(searchSnapshot(flat, "d", { contextLines: 1 })).toBe(["...", "c", "d", "e", "..."].join("\n"));
  });

  test("defaults to 3 context lines, clamps the range, and returns empty on no match", () => {
    expect(searchSnapshot(TREE, "Privacy")).toBe(
      [
        'page "Shop" (https://shop.test/)',
        "...",
        "  main",
        "    list",
        "...",
        '      listitem "Plums"',
        '        button @e5 "Add plums"',
        "  contentinfo",
        '    link @e6 "Privacy"',
      ].join("\n"),
    );
    expect(searchSnapshot(TREE, "Home", { contextLines: 999 })).toBe(TREE);
    expect(searchSnapshot(TREE, "Home", { contextLines: -5 }).split("\n")).toContain('    link @e1 "Home"');
    expect(searchSnapshot(TREE, "nothing-here")).toBe("");
    expect(scanSnapshot(TREE, "add", { contextLines: 0 })).toMatchObject({ totalLines: 14, matchedLines: 3 });
  });

  test("matches literals case-insensitively and honours regex flags", () => {
    expect(searchSnapshot(TREE, "CART", { contextLines: 0 })).toContain('link @e2 "Cart"');
    expect(searchSnapshot(TREE, /CART/, { contextLines: 0 })).toBe("");
    expect(searchSnapshot(TREE, /CART/gi, { contextLines: 0 })).toContain('link @e2 "Cart"');
  });

  test("fails closed on empty or oversized patterns", () => {
    expect(() => searchSnapshot(TREE, "")).toThrow(RangeError);
    expect(() => searchSnapshot(TREE, "   ")).toThrow(RangeError);
    expect(() => searchSnapshot(TREE, /(?:)/)).toThrow(RangeError);
    expect(() => searchSnapshot(TREE, "x".repeat(501))).toThrow(RangeError);
    expect(() => searchSnapshot(TREE, new RegExp(`(a+)+${"b".repeat(500)}`))).toThrow(RangeError);
  });
});
