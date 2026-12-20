// SPDX-License-Identifier: Apache-2.0
import { join } from "node:path";
import type { Row } from "./measure.ts";
import { summary } from "./run.ts";
import { type Fault, tasks } from "./tasks.ts";

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("usage: bun bench/realworld/suite.ts FILE");
const tmp = process.env.TMPDIR;
if (!tmp?.startsWith("/tmp/exp-realworld-") || !process.env.HOME?.startsWith("/tmp/exp-realworld-"))
  throw new Error("use an isolated HOME and TMPDIR");

async function run(fault?: Fault) {
  const path = join(tmp ?? "", `${fault ?? "baseline"}.json`);
  const args = fault ? ["--plant-fault", fault] : [];
  const exit = await Bun.spawn([process.execPath, "bench/realworld/run.ts", "--out", path, ...args], {
    stdout: "inherit",
    stderr: "inherit",
  }).exited;
  const report: { complete: boolean; rows: Row[]; expected: number } = await Bun.file(path).json();
  if (
    !report.complete ||
    report.rows.length !== report.expected ||
    report.rows.some((r) => r.leakedPids.length)
  )
    throw new Error(`incomplete or leaking run, inspect ${path}`);
  return { ...report, exit };
}

const baseline = await run();
const ids = new Set(baseline.rows.map((r) => `${r.mode}/${r.id}`));
if (
  ids.size !== tasks.length * 2 ||
  tasks.some((t) => !ids.has(`fetch/${t.id}`) || !ids.has(`browse/${t.id}`))
)
  throw new Error("missing task or path");

const controls = [];
for (const [fault, reason] of [
  ["corrupt-extract", "missing /Hacker News/i"],
  ["break-scroll", "no list growth"],
  ["drop-download", "no download named file_1.txt"],
] as const) {
  const result = await run(fault);
  const detected =
    result.exit === 1 &&
    result.rows.length === (fault === "corrupt-extract" ? 2 : 1) &&
    result.rows.every(
      (r) =>
        r.fault === fault &&
        r.outcome === "assertion_failed" &&
        r.detail.startsWith(reason) &&
        !r.cleanup.length &&
        baseline.rows.some(
          (b) => b.id === r.id && b.mode === r.mode && b.outcome === "pass" && !b.cleanup.length,
        ),
    );
  controls.push({ ...result, detected });
  console.log(fault, { exit: result.exit, detected });
}
const valid = controls.every((c) => c.detected) && !summary(baseline.rows).instrumentationErrors;
await Bun.write(output, `${JSON.stringify({ ...baseline, controls, valid }, null, 2)}\n`);
process.exitCode = valid ? baseline.exit : 2;
