import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCgroupSliceSampler,
  crossCheckMemory,
  fitLinearSlope,
  parseCpuStat,
  parseMeminfo,
  parseMemoryStat,
  parseProcStatSteal,
  parsePsi,
  parseSmapsRollup,
  stealFractionBetween,
} from "../src/ruler/cgroup-sampler.ts";
import { comparePairedMedians, mulberry32, summarizeDistribution } from "../src/ruler/histogram.ts";
import {
  captureHostFingerprint,
  parseBracketChoice,
  parseKsmRun,
  UNAVAILABLE,
} from "../src/ruler/host-fingerprint.ts";
import { runOpenLoopLoad } from "../src/ruler/loadgen.ts";
import { auditQuiescence } from "../src/ruler/reaper-audit.ts";

const MiB = 1024 * 1024;

function noisy(n: number, center: number, spread: number, seed: number): number[] {
  const rand = mulberry32(seed);
  return Array.from({ length: n }, () => center + (rand() * 2 - 1) * spread);
}

describe("ruler histogram", () => {
  test("tail percentiles report insufficient_n instead of faking a number", () => {
    const n15 = summarizeDistribution(noisy(15, 100, 5, 1));
    expect(n15.p95).toBe("insufficient_n");
    expect(typeof n15.p50).toBe("number");

    const n25 = summarizeDistribution(noisy(25, 100, 5, 2));
    expect(typeof n25.p95).toBe("number");
    expect(n25.p99).toBe("insufficient_n");
    expect(n25.p999).toBe("insufficient_n");

    const n1000 = summarizeDistribution(noisy(1000, 100, 5, 3));
    expect(typeof n1000.p99).toBe("number");
    expect(n1000.p999).toBe("insufficient_n");
    expect(summarizeDistribution([]).p50).toBe("insufficient_n");
  });

  test("bootstrap median CI is seeded and brackets the median", () => {
    const samples = noisy(200, 50, 10, 4);
    const a = summarizeDistribution(samples, { seed: 9 });
    const b = summarizeDistribution(samples, { seed: 9 });
    expect(a.ci95Median).toEqual(b.ci95Median);
    if (a.ci95Median === "insufficient_n" || typeof a.p50 !== "number") throw new Error("expected numbers");
    expect(a.ci95Median[0]).toBeLessThanOrEqual(a.p50);
    expect(a.ci95Median[1]).toBeGreaterThanOrEqual(a.p50);
  });

  test("A/A on tight data has CI half-width under 3% and no significance", () => {
    const base = noisy(12, 100, 1, 5);
    const cand = noisy(12, 100, 1, 6);
    const aa = comparePairedMedians(base, cand, 42);
    expect(aa.ciHalfWidthPct).toBeLessThan(3);
    expect(aa.ci95DeltaPct[0]).toBeLessThanOrEqual(0);
    expect(aa.ci95DeltaPct[1]).toBeGreaterThanOrEqual(0);
    expect(aa.pValue).toBeGreaterThan(0.05);
  });

  test("A/B detects a planted 20 ms shift", () => {
    const base = noisy(12, 100, 2, 7);
    const cand = noisy(12, 100, 2, 8).map((v) => v + 20);
    const ab = comparePairedMedians(base, cand, 42);
    expect(ab.deltaPct).toBeGreaterThan(15);
    expect(ab.deltaPct).toBeLessThan(25);
    expect(ab.ci95DeltaPct[0]).toBeGreaterThan(0);
    expect(ab.pValue).toBeLessThan(0.01);
    expect(comparePairedMedians(base, cand, 42)).toEqual(ab);
  });
});

describe("ruler open-loop loadgen", () => {
  test("separates wait from service and keeps total = wait + service", async () => {
    const report = await runOpenLoopLoad({
      ratePerSec: 50,
      totalRequests: 8,
      timeoutMs: 1000,
      maxScheduleLagMs: 5,
      execute: async () => {
        await Bun.sleep(20);
        return { outcome: "ok", verified: true };
      },
    });
    expect(report.samples).toHaveLength(8);
    expect(report.generatorSaturated).toBe(false);
    for (const s of report.samples) {
      expect(s.waitMs).toBeLessThan(5);
      expect(s.serviceMs).toBeGreaterThanOrEqual(18);
      expect(s.totalMs).toBeCloseTo(s.waitMs + s.serviceMs, 9);
    }
    expect(report.counts.verified).toBe(8);
  });

  test("timeouts stay in every denominator at the timeout value", async () => {
    const report = await runOpenLoopLoad({
      ratePerSec: 100,
      totalRequests: 6,
      timeoutMs: 30,
      maxScheduleLagMs: 5,
      execute: async ({ seq, signal }) => {
        if (seq % 2 === 0) await Bun.sleep(150);
        return { outcome: signal.aborted ? "error" : "ok", verified: true };
      },
    });
    expect(report.samples).toHaveLength(6);
    expect(report.counts.timeout).toBe(3);
    expect(report.counts.verified).toBe(3);
    expect(report.total.n).toBe(6);
    for (const s of report.samples.filter((x) => x.timeout)) {
      expect(s.totalMs).toBe(30);
      expect(s.verified).toBe(false);
      expect(s.outcome).toBe("timeout");
    }
  });

  test("flags generator saturation when schedule lag breaches the cap", async () => {
    const report = await runOpenLoopLoad({
      ratePerSec: 1000,
      totalRequests: 20,
      timeoutMs: 5000,
      execute: async () => {
        const end = performance.now() + 5;
        while (performance.now() < end) {
          // Block the generator's event loop to starve the schedule.
        }
        return { outcome: "ok", verified: true };
      },
    });
    expect(report.scheduleLagP99Ms).toBeGreaterThan(1);
    expect(report.generatorSaturated).toBe(true);
    expect(report.valid).toBe(false);
    const last = report.samples.at(-1);
    expect(last?.waitMs ?? 0).toBeGreaterThan(20);
  });

  test("reports unattributed time and hashes the NDJSON stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ruler-loadgen-"));
    try {
      const ndjsonPath = join(dir, "samples.ndjson");
      const report = await runOpenLoopLoad({
        ratePerSec: 100,
        totalRequests: 4,
        timeoutMs: 1000,
        maxScheduleLagMs: 5,
        arrival: "poisson",
        seed: 3,
        ndjsonPath,
        execute: async () => {
          await Bun.sleep(20);
          return { outcome: "ok", verified: true, breakdown: { resolve: 2, dispatch: 3 } };
        },
      });
      expect(report.breakdownMismatches).toBe(4);
      expect(report.samples[0]?.unattributedMs ?? 0).toBeGreaterThan(10);
      expect(report.valid).toBe(false);
      const raw = readFileSync(ndjsonPath);
      expect(raw.toString().trim().split("\n")).toHaveLength(4);
      expect(report.ndjsonSha256).toBe(createHash("sha256").update(raw).digest("hex"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const MEMORY_STAT = `anon 1073741824
file 268435456
kernel 41943040
kernel_stack 1048576
pagetables 8388608
sec_pagetables 0
percpu 0
sock 4096
shmem 67108864
file_mapped 134217728
slab_reclaimable 2097152
slab_unreclaimable 3145728
pgfault 123456
oom_kill 0
`;
const CPU_STAT = `usage_usec 9876543
user_usec 6000000
system_usec 3876543
nr_periods 100
nr_throttled 4
throttled_usec 2500
`;
const PRESSURE = `some avg10=1.25 avg60=0.50 avg300=0.10 total=123456
full avg10=0.40 avg60=0.20 avg300=0.05 total=45678
`;
const MEMINFO = `MemTotal:       16384000 kB
MemFree:         1024000 kB
MemAvailable:   13825024 kB
Shmem:            262144 kB
PageTables:        40960 kB
SecPageTables:         0 kB
KReclaimable:     131072 kB
HugePages_Total:       0
`;
const SMAPS_ROLLUP = `55d1c2a00000-7ffd1e5f2000 ---p 00000000 00:00 0                          [rollup]
Rss:              204800 kB
Pss:              150000 kB
Pss_Anon:         100000 kB
Pss_File:          40000 kB
Pss_Shmem:         10000 kB
Swap:                  0 kB
SwapPss:               0 kB
`;

describe("ruler cgroup sampler", () => {
  test("parses real-format cgroup v2 and procfs files", () => {
    const mem = parseMemoryStat(MEMORY_STAT);
    expect(mem.anon).toBe(1024 * MiB);
    expect(mem.sec_pagetables).toBe(0);
    expect(parseCpuStat(CPU_STAT).throttled_usec).toBe(2500);
    const psi = parsePsi(PRESSURE);
    expect(psi.some.avg10).toBe(1.25);
    expect(psi.full?.total).toBe(45678);
    const meminfo = parseMeminfo(MEMINFO);
    expect(meminfo.MemAvailable).toBe(13825024 * 1024);
    expect(meminfo.HugePages_Total).toBe(0);
    const smaps = parseSmapsRollup(SMAPS_ROLLUP);
    expect(smaps.Pss_Anon).toBe(100000 * 1024);
    expect(smaps.SwapPss).toBe(0);
    expect(() => parseMemoryStat("anon abc")).toThrow();
  });

  test("computes steal fraction from /proc/stat deltas", () => {
    const before = parseProcStatSteal("cpu  100 0 50 800 10 0 0 40 0 0\ncpu0 1 2 3 4 5 6 7 8 0 0\n");
    const after = parseProcStatSteal("cpu  200 0 100 1600 20 0 0 80 0 0\n");
    expect(before.stealTicks).toBe(40);
    expect(stealFractionBetween(before, after)).toBeCloseTo(40 / 1000, 9);
  });

  test("fits marginal slope with r2", () => {
    const exact = fitLinearSlope([1, 2, 4, 8], [5, 7, 11, 19]);
    expect(exact.slope).toBeCloseTo(2, 9);
    expect(exact.intercept).toBeCloseTo(3, 9);
    expect(exact.r2).toBeCloseTo(1, 9);
    expect(fitLinearSlope([1, 2, 3, 4], [1, 3, 2, 4]).r2).toBeLessThan(1);
  });

  test("cross-check reproduces the 2.6x CoW undercount and passes the full-VM ladder", () => {
    const cow = crossCheckMemory(1554.9 * MiB, 4043 * MiB);
    expect(cow.disagreement).toBe(true);
    expect(cow.relativeGap).toBeGreaterThan(0.6);
    expect(crossCheckMemory(3243.2 * MiB, 3299 * MiB).disagreement).toBe(false);
  });

  test("is explicitly unavailable off Linux or without delegation", () => {
    const off = createCgroupSliceSampler({ runId: "r1", platform: "darwin" });
    expect(off.available).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "ruler-cgroup-"));
    try {
      writeFileSync(join(dir, "cgroup.controllers"), "cpu io pids\n");
      const noMem = createCgroupSliceSampler({ runId: "r1", platform: "linux", root: dir });
      expect(noMem.available).toBe(false);
      if (!noMem.available) expect(noMem.reason).toContain("memory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sampler flags slice vs MemAvailable disagreement over a fake cgroupfs", () => {
    const dir = mkdtempSync(join(tmpdir(), "ruler-cgroup-"));
    try {
      const root = join(dir, "slice");
      const proc = join(dir, "proc");
      mkdirSync(root);
      mkdirSync(proc);
      writeFileSync(join(root, "cgroup.controllers"), "cpuset cpu io memory hugetlb pids\n");
      const sampler = createCgroupSliceSampler({ runId: "run-1", platform: "linux", root, procRoot: proc });
      if (!sampler.available) throw new Error(sampler.reason);
      expect(readFileSync(join(sampler.path, "cgroup.subtree_control"), "utf8")).toBe(
        "+cpu +memory +io +pids",
      );
      const write = (name: string, text: string) => writeFileSync(join(sampler.path, name), text);
      write("memory.stat", MEMORY_STAT);
      write("memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n");
      write("memory.pressure", PRESSURE);
      write("cpu.stat", CPU_STAT);
      write("pids.current", "12\n");
      write("memory.swap.current", "0\n");
      write("memory.current", `${1113 * MiB}\n`);
      writeFileSync(join(proc, "meminfo"), `MemAvailable:   ${13501 * 1024} kB\n`);
      expect(sampler.sampleOnce()?.memoryCurrent).toBe(1113 * MiB);
      write("memory.current", `${(1113 + 1555) * MiB}\n`);
      write("memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n");
      writeFileSync(join(proc, "meminfo"), `MemAvailable:   ${9458 * 1024} kB\n`);
      const report = sampler.stop();
      expect(report.errors).toEqual([]);
      expect(report.crossCheckDisagreement).toBe(true);
      expect(report.memoryPeakBytes).toBe((1113 + 1555) * MiB);
      expect(report.oomKills).toBe(1);
      expect(report.swapDeltaBytes).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ruler reaper audit", () => {
  test("catches an orphaned process and records no quiescence", async () => {
    const orphan = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const audit = await auditQuiescence({ pids: [orphan.pid], budgetMs: 300, tempDirs: [], shmDir: "" });
      expect(audit.clean).toBe(false);
      expect(audit.leftoverPids).toContain(orphan.pid);
      expect(audit.timeToQuiescentMs).toBeNull();
    } finally {
      orphan.kill("SIGKILL");
      await orphan.exited;
    }
    const after = await auditQuiescence({ pids: [orphan.pid], budgetMs: 1000, tempDirs: [], shmDir: "" });
    expect(after.leftoverPids).toEqual([]);
    expect(after.clean).toBe(true);
  });

  test("measures time to quiescence for a process that exits inside the budget", async () => {
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 100)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const audit = await auditQuiescence({ pids: [child.pid], budgetMs: 5000, tempDirs: [], shmDir: "" });
      expect(audit.clean).toBe(true);
      expect(audit.timeToQuiescentMs ?? 0).toBeGreaterThan(0);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });

  test("catches a leftover temp dir", async () => {
    const base = mkdtempSync(join(tmpdir(), "ruler-reaper-"));
    try {
      const leftover = join(base, "belljar-user-data-1");
      mkdirSync(leftover);
      const dirty = await auditQuiescence({ tempDirs: [base], shmDir: join(base, "no-shm") });
      expect(dirty.clean).toBe(false);
      expect(dirty.leftoverTempPaths).toEqual([leftover]);
      rmSync(leftover, { recursive: true });
      const clean = await auditQuiescence({ tempDirs: [base], shmDir: join(base, "no-shm") });
      expect(clean.clean).toBe(true);
      expect(clean.timeToQuiescentMs).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("ruler host fingerprint", () => {
  test("labels missing data explicitly", () => {
    const fp = captureHostFingerprint({ commitSha: "a".repeat(40) });
    expect(fp.bunVersion).toBe(Bun.version);
    expect(fp.chromeDigest).toBe(UNAVAILABLE);
    expect(fp.cpuCores).toBeGreaterThan(0);
    expect(fp.totalMemoryMiB).toBeGreaterThan(0);
    for (const value of [fp.kernel, fp.cpuModel, fp.governor, fp.thp, fp.ksm, fp.virtualization]) {
      expect(value.length).toBeGreaterThan(0);
    }
    if (fp.platform !== "linux") expect(fp.governor).toBe(UNAVAILABLE);
    expect(parseBracketChoice("always [madvise] never")).toBe("madvise");
    expect(parseKsmRun("0")).toBe("off");
  });
});
