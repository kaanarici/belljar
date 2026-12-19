// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  checkCliStartupImports,
  checkEmptyCatchRatchet,
  checkFileSizeRatchet,
  checkFunctionRatchet,
  findPrimitiveOwnerViolations,
  findSilentCatches,
} from "../scripts/ast-checks.ts";

const fnWithBody = (name: string, bodyLines: number): string =>
  `export function ${name}(): number {\n${"  void 0;\n".repeat(bodyLines - 2)}  return 1;\n}\n`;
const one = (path: string, text: string) => new Map([[path, text]]);

describe("function-body ratchet", () => {
  const file = "packages/x/src/big.ts";
  test("fails a new function over 150 lines", () => {
    const v = checkFunctionRatchet(one(file, fnWithBody("huge", 150)), {
      maxFunctionLines: 150,
      overrides: {},
    });
    expect(v.map((x) => x.detail)).toEqual([`${file}::huge has 151 lines (ratchet ceiling: 150)`]);
  });
  test("passes a function of exactly 150 lines", () => {
    expect(
      checkFunctionRatchet(one(file, fnWithBody("ok", 149)), { maxFunctionLines: 150, overrides: {} }),
    ).toEqual([]);
  });
  test("accepts an exact grandfathered ceiling and rejects stale, obsolete, and missing keys", () => {
    const files = one(file, fnWithBody("huge", 150));
    expect(
      checkFunctionRatchet(files, { maxFunctionLines: 150, overrides: { [`${file}::huge`]: 151 } }),
    ).toEqual([]);
    const stale = checkFunctionRatchet(files, {
      maxFunctionLines: 150,
      overrides: { [`${file}::huge`]: 160 },
    });
    expect(stale[0]?.detail).toContain("Stale ceiling");
    const obsolete = checkFunctionRatchet(files, {
      maxFunctionLines: 150,
      overrides: { [`${file}::huge`]: 151, [`${file}::small`]: 120 },
    });
    expect(obsolete.map((x) => x.detail)).toEqual([`Obsolete override "${file}::small": 120 <= floor 150`]);
    const gone = checkFunctionRatchet(files, {
      maxFunctionLines: 150,
      overrides: { [`${file}::huge`]: 151, [`${file}::renamed`]: 200 },
    });
    expect(gone[0]?.detail).toContain("no longer matches anything");
  });
  test("keys nested functions by their enclosing chain", () => {
    const src = `class A {\n  m() {\n    const inner = () => 1;\n    items.map(function () {});\n  }\n}\n`;
    const v = checkFunctionRatchet(one(file, src), { maxFunctionLines: 0, overrides: {} });
    expect(v.map((x) => x.detail.split(" has ")[0])).toEqual([
      `${file}::A::m`,
      `${file}::A.m::inner`,
      `${file}::A.m::<items.map callback>`,
    ]);
  });
});

describe("file-size ratchet", () => {
  const ratchet = (overrides: Record<string, number>) => ({ maxNewFileLines: 500, overrides });
  const counts = new Map([["packages/x/src/big.ts", 600]]);
  test("exact override passes; growth, stale, obsolete, and missing overrides fail", () => {
    expect(checkFileSizeRatchet(counts, ratchet({ "packages/x/src/big.ts": 600 }))).toEqual([]);
    expect(checkFileSizeRatchet(counts, ratchet({ "packages/x/src/big.ts": 599 }))[0]?.detail).toContain(
      "has 600 lines",
    );
    expect(checkFileSizeRatchet(counts, ratchet({ "packages/x/src/big.ts": 601 }))[0]?.detail).toContain(
      "Stale ceiling",
    );
    expect(
      checkFileSizeRatchet(counts, ratchet({ "packages/x/src/big.ts": 600, "packages/x/src/a.ts": 500 }))[0]
        ?.detail,
    ).toContain("Obsolete override");
    expect(
      checkFileSizeRatchet(
        counts,
        ratchet({ "packages/x/src/big.ts": 600, "packages/x/src/gone.ts": 900 }),
      )[0]?.detail,
    ).toContain("no longer matches anything");
  });
});

describe("single-owner CDP primitives", () => {
  const file = "packages/runtime/src/elsewhere.ts";
  test("screencast call outside the hub fails, policy array passes", () => {
    const v = findPrimitiveOwnerViolations(
      file,
      `await bridge.send("Page.startScreencast", { format: "jpeg" });`,
    );
    expect(v).toHaveLength(1);
    expect(v[0]?.detail).toContain("Page.startScreencast");
    expect(findPrimitiveOwnerViolations(file, `const ALLOWED = ["Page.startScreencast"];`)).toEqual([]);
    expect(findPrimitiveOwnerViolations(file, `const S = new Set(["Page.screencastFrameAck"]);`)).toEqual([]);
  });
  test("screencast call inside the hub passes", () => {
    const src = `await this.send("Page.stopScreencast");`;
    expect(findPrimitiveOwnerViolations("packages/engine/src/screencast-hub.ts", src)).toEqual([]);
  });
  test("human input outside owners fails, including via a const alias", () => {
    expect(
      findPrimitiveOwnerViolations(file, `bridge.send("Input.dispatchMouseEvent", { x: 1 });`),
    ).toHaveLength(1);
    const aliased = `const KEY = "Input.dispatchKeyEvent";\nawait cdp.send(KEY, {});`;
    expect(findPrimitiveOwnerViolations(file, aliased)).toHaveLength(1);
    expect(findPrimitiveOwnerViolations(file, `if (method === "Input.dispatchKeyEvent") {}`)).toEqual([]);
  });
  test("human input inside owners passes", () => {
    const src = `bridge.send("Input.dispatchKeyEvent", {});`;
    expect(findPrimitiveOwnerViolations("packages/engine/src/human-input.ts", src)).toEqual([]);
    expect(findPrimitiveOwnerViolations("packages/runtime/src/executor/ops.ts", src)).toEqual([]);
  });
});

describe("silent catch ratchet", () => {
  const file = "packages/x/src/io.ts";
  test("detects empty catch blocks and silent .catch callbacks", () => {
    const src = [
      "try { a(); } catch {}",
      "try { a(); } catch (e) {}",
      "p.catch(() => {});",
      "p.catch(() => undefined);",
      "p.catch(() => null);",
      "p.catch(function () {});",
    ].join("\n");
    expect(findSilentCatches(file, src).map((h) => h.line)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  test("ignores handled errors", () => {
    const src = [
      "try { a(); } catch (e) { log(e); }",
      "p.catch((e) => log(e));",
      "p.catch(() => fallback);",
      "p.then(() => {});",
    ].join("\n");
    expect(findSilentCatches(file, src)).toEqual([]);
  });
  test("ratchets the exact per-file count", () => {
    const files = one(file, "try {} catch {}\np.catch(() => {});");
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 2 } })).toEqual([]);
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 1 } })[0]?.detail).toContain(
      "has 2 silent catches",
    );
    expect(checkEmptyCatchRatchet(files, { counts: {} })[0]?.detail).toContain("ratchet ceiling: 0");
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 3 } })[0]?.detail).toContain("Stale ceiling");
  });
});

describe("transitive CLI startup isolation", () => {
  const entry = "packages/cli/src/cli.ts";
  test("flags a lazy package reached through an intermediate file", () => {
    const files = new Map([
      [entry, `import { run } from "./browse.ts";\nimport type { X } from "./types.ts";`],
      ["packages/cli/src/browse.ts", `import { helper } from "./util";`],
      ["packages/cli/src/util.ts", `import { startDaemon } from "@belljar/daemon";`],
      ["packages/cli/src/types.ts", `import { Fleet } from "@belljar/fleet";`],
    ]);
    const v = checkCliStartupImports(entry, files);
    expect(v).toHaveLength(1);
    expect(v[0]?.file).toBe("packages/cli/src/util.ts");
    expect(v[0]?.detail).toContain(`${entry} -> packages/cli/src/browse.ts -> packages/cli/src/util.ts`);
  });
  test("ignores type-only and dynamic imports", () => {
    const files = new Map([
      [
        entry,
        [
          `import type { Daemon } from "@belljar/daemon";`,
          `import { type Fleet } from "./mixed.ts";`,
          `export async function run() { await import("@belljar/evals"); }`,
        ].join("\n"),
      ],
      ["packages/cli/src/mixed.ts", `export type { Oracle } from "@belljar/oracle";`],
    ]);
    expect(checkCliStartupImports(entry, files)).toEqual([]);
  });
});
