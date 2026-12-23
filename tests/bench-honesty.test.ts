// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { type Attempt, jobTable, median, spread, turns } from "../bench/report.ts";

test("an attempt that failed stays in the count, and so does the time it took", () => {
  const order = (who: string, totalMs: number, error?: string): Attempt => ({
    who,
    ok: !error,
    ...(error ? { error } : {}),
    totalMs,
    stepsMs: error ? { session: 5 } : { session: 5, click: totalMs - 5 },
  });
  const rows = jobTable([
    order("us", 100),
    order("us", 30_000, "no thanks"),
    order("us", 200),
    order("them", 50),
  ]);
  expect(rows.split("\n").slice(2)).toEqual([
    // The slowest one failed, so it is the end of the range. It has no click to report.
    "| us | 3 | 1 | 200 (100 to 30,000) | 5 (5 to 5) | 145 |",
    "| them | 1 | 0 | 50 (50 to 50) | 5 (5 to 5) | 45 |",
  ]);
});

test("the median is the middle one, or between the two in the middle, and nothing is not zero", () => {
  const samples = [90, 10, 50];
  expect(median(samples)).toBe(50);
  expect(samples).toEqual([90, 10, 50]);
  expect(median([4, 1, 2, 3])).toBe(2.5);
  expect(spread([])).toBe("-");
});

test("everybody goes first equally often", () => {
  const all = ["a", "b", "c"];
  expect([0, 1, 2, 3].map((round) => turns(all, round).join(""))).toEqual(["abc", "bca", "cab", "abc"]);
});
