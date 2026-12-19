#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, hostname, loadavg, platform, release, totalmem } from "node:os";
import { dirname } from "node:path";
import { startLocalFixtureServer } from "../arch-suite/src/fixtures.ts";
import { r2 } from "../arch-suite/src/metrics.ts";
import { type CdpTransportResult, runCdpTransportBench } from "./src/bench-cdp-transport.ts";
import { type ContextDensityResult, runContextDensityBench } from "./src/bench-density.ts";
import { type ExtractionBenchResult, runExtractionBench } from "./src/bench-extraction.ts";
import { type JsonVsCborResult, runJsonVsCborBench } from "./src/bench-json-cbor.ts";
import { type MediaBenchResult, runMediaBench } from "./src/bench-media.ts";
import { type MemoryFloorResult, runMemoryFloorBench } from "./src/bench-memory.ts";
import { type RelayBenchResult, runRelayBench } from "./src/bench-relay.ts";
import { runStartupBench, type StartupBenchResult } from "./src/bench-startup.ts";
import { detectChromeVersion } from "./src/chrome.ts";

const ALL_MODULES = [
  "memory",
  "density",
  "startup",
  "transport",
  "json_cbor",
  "media",
  "extraction",
  "relay",
] as const;

type ModuleId = (typeof ALL_MODULES)[number];

interface CeilingsReport {
  readonly schemaVersion: 1;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totalDurationMs: number;
  readonly machine: {
    readonly hostname: string;
    readonly platform: string;
    readonly release: string;
    readonly arch: string;
    readonly cpuModel: string;
    readonly cpuCores: number;
    readonly totalMemGiB: number;
    readonly bunVersion: string;
    readonly chromeVersion: string;
    readonly loadAvgStart: readonly number[];
    readonly loadAvgEnd: readonly number[];
  };
  readonly results: {
    memory?: MemoryFloorResult;
    density?: ContextDensityResult;
    startup?: StartupBenchResult;
    transport?: CdpTransportResult;
    json_cbor?: JsonVsCborResult;
    media?: MediaBenchResult;
    extraction?: ExtractionBenchResult;
    relay?: RelayBenchResult;
  };
}

function parseCli(): { only: Set<ModuleId>; outJson?: string } {
  const args = process.argv.slice(2);
  let only = new Set<ModuleId>(ALL_MODULES);
  let outJson: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--only" && args[i + 1]) {
      const requested = (args[i + 1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const next = new Set<ModuleId>();
      for (const r of requested) {
        if ((ALL_MODULES as readonly string[]).includes(r)) {
          next.add(r as ModuleId);
        } else {
          throw new Error(`Unknown module "${r}". Valid: ${ALL_MODULES.join(", ")}`);
        }
      }
      only = next;
      i += 1;
    } else if (a === "--out-json" && args[i + 1]) {
      outJson = args[i + 1];
      i += 1;
    }
  }
  return { only, ...(outJson ? { outJson } : {}) };
}

async function main(): Promise<void> {
  const { only, outJson } = parseCli();
  const startedAt = new Date().toISOString();
  const tStart = performance.now();
  const loadAvgStart = loadavg().map(r2);

  const fixture = await startLocalFixtureServer();
  const results: CeilingsReport["results"] = {};

  try {
    const run = async <T>(id: ModuleId, fn: () => Promise<T>): Promise<T | undefined> => {
      if (!only.has(id)) return undefined;
      const t0 = performance.now();
      const la0 = loadavg().map(r2);
      console.error(`[ceilings] running ${id} (load=${la0.join("/")})...`);
      const res = await fn();
      const la1 = loadavg().map(r2);
      console.error(
        `[ceilings] done ${id} in ${r2((performance.now() - t0) / 1000)}s (load=${la1.join("/")})`,
      );
      return res;
    };

    results.memory = await run("memory", () => runMemoryFloorBench(fixture));
    results.density = await run("density", () => runContextDensityBench(fixture));
    results.startup = await run("startup", () => runStartupBench(fixture));
    results.transport = await run("transport", () => runCdpTransportBench());
    results.json_cbor = await run("json_cbor", () => runJsonVsCborBench(fixture));
    results.media = await run("media", () => runMediaBench());
    results.extraction = await run("extraction", () => runExtractionBench(fixture));
    results.relay = await run("relay", () => runRelayBench());
  } finally {
    await fixture.close();
  }

  const cpuList = cpus();
  const report: CeilingsReport = {
    schemaVersion: 1,
    startedAt,
    finishedAt: new Date().toISOString(),
    totalDurationMs: r2(performance.now() - tStart),
    machine: {
      hostname: hostname(),
      platform: platform(),
      release: release(),
      arch: arch(),
      cpuModel: cpuList[0]?.model ?? "unknown",
      cpuCores: cpuList.length,
      totalMemGiB: r2(totalmem() / 1024 ** 3),
      bunVersion: Bun.version,
      chromeVersion: detectChromeVersion(),
      loadAvgStart,
      loadAvgEnd: loadavg().map(r2),
    },
    results,
  };

  const jsonText = JSON.stringify(report, null, 2);
  if (outJson) {
    mkdirSync(dirname(outJson), { recursive: true });
    writeFileSync(outJson, `${jsonText}\n`, "utf8");
    console.error(`[ceilings] wrote ${outJson}`);
  } else {
    console.log(jsonText);
  }
}

await main();
