// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { runChecks } from "../scripts/check-ci.ts";
import { changesGrader, reviewDiff } from "../scripts/review-diff.ts";

test("a failed build or test cannot suppress the strict oracle or the last scenario suite", async () => {
  const calls: string[] = [];
  const failed = await runChecks(async (args) => {
    calls.push(args.join(" "));
    return ["build", "test", "oracle"].includes(args[0]!) ? 1 : 0;
  });
  expect(failed).toEqual(["build", "test", "oracle"]);
  expect(calls).toEqual([
    "type-check",
    "lint",
    "check:boundaries",
    "check:docs",
    "check:sdks",
    "build",
    "test",
    "jobs",
    "doctor",
    "oracle -- --strict",
    "eval",
  ]);
});

test("grade changes require a separate decision, including runner changes and test deletions", () => {
  for (const path of [
    "packages/cli/src/cli.ts",
    "scripts/check-ci.ts",
    "packages/evals/src/torture.ts",
    "packages/engine/test/live.test.ts",
    "tests/release.test.ts",
    "scripts/file-size-ratchet.json",
    ".github/workflows/ci.yml",
    "packages/sdk/package.json",
    "docs/RELEASE.md",
  ]) {
    expect(changesGrader(path)).toBe(true);
  }
  expect(changesGrader("packages/sdk/src/session.ts")).toBe(false);
  expect(() => reviewDiff("main", "HEAD")).toThrow();
  expect(() => reviewDiff("1".repeat(40), "1".repeat(40))).toThrow();
});
