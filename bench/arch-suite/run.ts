#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ArchAdapter, ScenarioResult, SuiteReport } from "./src/adapter.ts";
import { ALL_FAILURES } from "./src/failures.ts";
import { startLocalFixtureServer } from "./src/fixtures.ts";
import { collectMachineInfo, findLivePids, r2 } from "./src/metrics.ts";
import { renderMarkdownTable } from "./src/report.ts";
import { ALL_WORKLOADS } from "./src/workloads.ts";

async function loadAdapter(spec: string): Promise<ArchAdapter> {
  if (spec === "belljar") {
    const mod = (await import("./adapters/belljar.ts")) as { createAdapter: () => ArchAdapter };
    return mod.createAdapter();
  }
  const abs = resolve(process.cwd(), spec);
  const mod = (await import(abs)) as { createAdapter?: () => ArchAdapter; default?: () => ArchAdapter };
  const factory = mod.createAdapter ?? mod.default;
  if (typeof factory !== "function") {
    throw new Error(`Adapter module ${abs} must export createAdapter() or default()`);
  }
  return factory();
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      adapter: { type: "string", default: "belljar" },
      scale: { type: "string", default: "standard" },
      only: { type: "string" },
      skip: { type: "string" },
      "out-json": { type: "string" },
      "out-md": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });

  if (parsed.values.help) {
    console.log(
      [
        "Usage: bun bench/arch-suite/run.ts [options]",
        "  --adapter <belljar|path>  Adapter module (default: belljar)",
        "  --scale <fast|standard>   Sample size scale (default: standard)",
        "  --only <a,b,c>            Run only listed scenario IDs",
        "  --skip <a,b,c>            Skip listed scenario IDs",
        "  --out-json <path>         Write full JSON report to path",
        "  --out-md <path>           Write Markdown summary table to path",
      ].join("\n"),
    );
    return;
  }

  const scale: "fast" | "standard" = parsed.values.scale === "fast" ? "fast" : "standard";
  const onlySet = parsed.values.only
    ? new Set(
        parsed.values.only
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : undefined;
  const skipSet = parsed.values.skip
    ? new Set(
        parsed.values.skip
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : new Set<string>();

  const repoDir = resolve(import.meta.dir, "../..");
  const runId = `arch-${new Date().toISOString().replace(/[:.]/g, "").slice(0, 15)}-${randomUUID().slice(0, 6)}`;
  const startedAt = new Date().toISOString();
  const tSuiteStart = performance.now();

  const tempRoot = mkdtempSync(join(tmpdir(), "arch-suite-"));
  const tempHomeDir = join(tempRoot, "home");
  const workDir = join(tempRoot, "work");
  mkdirSync(tempHomeDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });

  const machineStart = collectMachineInfo(repoDir);
  const fixture = await startLocalFixtureServer();
  const adapter = await loadAdapter(parsed.values.adapter ?? "belljar");
  const seenPids = new Set<number>();
  const results: ScenarioResult[] = [];

  const cleanupAll = async () => {
    await adapter.stop().catch(() => {});
    await fixture.close().catch(() => {});
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  const onSignal = () => {
    void cleanupAll().finally(() => {
      process.exitCode = 130;
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await adapter.start({
      allowOrigins: [fixture.origin],
      warmPoolSize: 2,
      maxConcurrent: 8,
      hostCount: 2,
      tempHomeDir,
      workDir,
    });

    const recordPids = async () => {
      for (const p of await adapter.listProcesses()) seenPids.add(p.pid);
    };
    await recordPids();

    const allScenarios = [...ALL_WORKLOADS, ...ALL_FAILURES].filter((s) => {
      if (onlySet && !onlySet.has(s.id)) return false;
      if (skipSet.has(s.id)) return false;
      return true;
    });

    const ctx = { adapter, fixture, scale, runId };
    for (const sc of allScenarios) {
      console.error(`[arch-suite] running ${sc.id}...`);
      const res = await sc.run(ctx);
      results.push(res);
      await recordPids();
      console.error(
        `[arch-suite] ${sc.id} => ${res.status.toUpperCase()} (${res.durationMs}ms): ${res.summary}`,
      );
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await adapter.stop().catch(() => {});
    await fixture.close().catch(() => {});
    await Bun.sleep(500);
  }

  const leakedPids = findLivePids([...seenPids]);
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }

  const report: SuiteReport = {
    schemaVersion: 1,
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    totalDurationMs: r2(performance.now() - tSuiteStart),
    scale,
    adapter: {
      name: adapter.name,
      description: adapter.description,
    },
    machine: {
      ...machineStart,
      loadAvgEnd: loadavg().map(r2),
    },
    leakedPids,
    scenarios: results,
  };

  const md = renderMarkdownTable(report);
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;

  if (parsed.values["out-json"]) {
    const p = resolve(process.cwd(), parsed.values["out-json"]);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, jsonText, "utf8");
  }
  if (parsed.values["out-md"]) {
    const p = resolve(process.cwd(), parsed.values["out-md"]);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, md, "utf8");
  }

  console.log(md);
}

await main();
