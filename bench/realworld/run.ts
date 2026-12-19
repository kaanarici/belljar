// SPDX-License-Identifier: Apache-2.0
import { release } from "node:os";
import { parseArgs } from "node:util";
import { attempt, type Row } from "./measure.ts";
import { type Fault, type Mode, tasks } from "./tasks.ts";

export function summary(rows: Row[]) {
  const times = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1] ?? null;
  const passed = rows.filter((r) => r.outcome === "pass").length;
  return {
    count: rows.length,
    passed,
    success: rows.length ? passed / rows.length : null,
    outcomes: Object.fromEntries(
      ["pass", "assertion_failed", "blocked_by_challenge", "network_error", "belljar_error"].map((k) => [
        k,
        rows.filter((r) => r.outcome === k).length,
      ]),
    ),
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    measuredBytes: rows.reduce((s, r) => s + (r.bytes ?? 0), 0),
    missingBytes: rows.filter((r) => r.bytes === null).length,
    peakMiB: Math.max(0, ...rows.map((r) => r.peakMiB)),
    leakedPids: rows.flatMap((r) => r.leakedPids),
    instrumentationErrors: rows.filter((r) => r.cleanup.length).length,
  };
}

function faultName(name?: string): Fault | undefined {
  if (name === undefined || name === "corrupt-extract" || name === "break-scroll" || name === "drop-download")
    return name;
  throw new Error("unknown fault");
}

async function main() {
  const { values } = parseArgs({
    options: { out: { type: "string" }, only: { type: "string" }, "plant-fault": { type: "string" } },
  });
  if (!values.out) throw new Error("supply --out FILE");
  const fault = faultName(values["plant-fault"]);
  const target =
    fault === "break-scroll"
      ? "scroll"
      : fault === "corrupt-extract"
        ? "hn"
        : fault === "drop-download"
          ? "selenium"
          : values.only;
  if (fault && values.only) throw new Error("faults select their own tasks");
  const selected = tasks.filter((t) => !target || target.split(",").includes(t.id));
  if (!selected.length || (target && selected.length !== target.split(",").length))
    throw new Error("invalid task list");
  const modes: Mode[] = fault && fault !== "corrupt-extract" ? ["browse"] : ["fetch", "browse"];
  const rows: Row[] = [];
  const expected = selected.length * modes.length;
  const meta = {
    started: new Date(),
    bun: Bun.version,
    os: release(),
    arch: process.arch,
    revision: Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim(),
    chrome: Bun.spawnSync([
      "/usr/libexec/PlistBuddy",
      "-c",
      "Print :CFBundleShortVersionString",
      "/Applications/Google Chrome.app/Contents/Info.plist",
    ])
      .stdout.toString()
      .trim(),
  };
  for (const task of selected)
    for (const mode of modes) {
      const row = await attempt(task, mode, fault);
      rows.push(row);
      console.log(mode, task.id, row.outcome, row.detail, row.latencyMs, row.bytes, row.peakMiB, row.cleanup);
      const stats = {
        fetch: summary(rows.filter((r) => r.mode === "fetch")),
        browse: summary(rows.filter((r) => r.mode === "browse")),
        combined: summary(rows),
      };
      await Bun.write(
        values.out,
        JSON.stringify({ meta, fault, expected, complete: rows.length === expected, stats, rows }, null, 2) +
          "\n",
      );
      if (row.leakedPids.length) throw new Error("process leak, stopping");
    }
  if (rows.some((r) => r.outcome !== "pass" || r.cleanup.length)) process.exitCode = 1;
}
if (import.meta.main) await main();
