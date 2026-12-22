// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  checkCliStartupImports,
  checkEmptyCatchRatchet,
  findPrimitiveOwnerViolations,
  findSilentCatches,
} from "../scripts/ast-checks.ts";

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
    const files = new Map([[file, "try {} catch {}\np.catch(() => {});"]]);
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 2 } })).toEqual([]);
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 1 } })[0]?.detail).toContain(
      "has 2 silent catches",
    );
    expect(checkEmptyCatchRatchet(files, { counts: {} })[0]?.detail).toContain("ratchet ceiling: 0");
    expect(checkEmptyCatchRatchet(files, { counts: { [file]: 3 } })[0]?.detail).toContain("Stale ceiling");
    const gone = checkEmptyCatchRatchet(files, { counts: { [file]: 2, "packages/x/src/gone.ts": 1 } });
    expect(gone[0]?.detail).toContain("no longer matches anything");
    const zero = checkEmptyCatchRatchet(files, { counts: { [file]: 2, "packages/x/src/clean.ts": 0 } });
    expect(zero[0]?.detail).toContain("Obsolete override");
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
