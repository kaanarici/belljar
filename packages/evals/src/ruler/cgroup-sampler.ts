// SPDX-License-Identifier: Apache-2.0
// cgroup v2 slice sampler. The slice total is the memory and CPU truth; per-PID PSS is attribution.
// Pure parsers are platform-independent; the sampler reports `available: false` instead of fake zeros.
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type KeyedCounters = Record<string, number>;
export interface PsiLine {
  avg10: number;
  avg60: number;
  avg300: number;
  total: number;
}
export interface Psi {
  some: PsiLine;
  full?: PsiLine;
}
export interface ProcStatCpu {
  totalTicks: number;
  stealTicks: number;
}

const KIB = 1024;
const SLICE_CONTROLLERS = ["cpu", "memory", "io", "pids"] as const;
const SLICE_CHILDREN = ["control", "pool", "sessions"] as const;
export type SliceChild = (typeof SLICE_CHILDREN)[number];

function toNumber(raw: string, context: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${context}: non-numeric value "${raw}"`);
  return value;
}

/** `key value` per line, as in `memory.stat`, `memory.events` and `cpu.stat`. */
function parseFlatKeyed(text: string, context: string): KeyedCounters {
  const out: KeyedCounters = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const [key, raw, ...rest] = trimmed.split(/\s+/);
    if (key === undefined || raw === undefined || rest.length > 0) {
      throw new Error(`${context}: malformed line "${trimmed}"`);
    }
    out[key] = toNumber(raw, `${context} ${key}`);
  }
  return out;
}

export function parseMemoryStat(text: string): KeyedCounters {
  return parseFlatKeyed(text, "memory.stat");
}

export function parseCpuStat(text: string): KeyedCounters {
  return parseFlatKeyed(text, "cpu.stat");
}

export function parseMemoryEvents(text: string): KeyedCounters {
  return parseFlatKeyed(text, "memory.events");
}

/** PSI files (`memory.pressure`, `cpu.pressure`, `io.pressure`, `/proc/pressure/*`). */
export function parsePsi(text: string): Psi {
  const lines: Partial<Record<"some" | "full", PsiLine>> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const [kind, ...fields] = trimmed.split(/\s+/);
    if (kind !== "some" && kind !== "full") throw new Error(`pressure: unknown line "${trimmed}"`);
    const kv: KeyedCounters = {};
    for (const field of fields) {
      const [key, raw] = field.split("=");
      if (key === undefined || raw === undefined) throw new Error(`pressure: malformed field "${field}"`);
      kv[key] = toNumber(raw, `pressure ${kind} ${key}`);
    }
    const { avg10, avg60, avg300, total } = kv;
    if (avg10 === undefined || avg60 === undefined || avg300 === undefined || total === undefined) {
      throw new Error(`pressure: incomplete line "${trimmed}"`);
    }
    lines[kind] = { avg10, avg60, avg300, total };
  }
  if (lines.some === undefined) throw new Error("pressure: missing some line");
  return lines.full === undefined ? { some: lines.some } : { some: lines.some, full: lines.full };
}

/** `Key:   value [kB]` lines (meminfo, smaps_rollup); kB values are converted to bytes. */
function parseColonKb(text: string, context: string): KeyedCounters {
  const out: KeyedCounters = {};
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)(\s+kB)?\s*$/.exec(line.trim());
    if (match === null) continue;
    const [, key, raw, unit] = match;
    if (key === undefined || raw === undefined) continue;
    out[key] = toNumber(raw, `${context} ${key}`) * (unit === undefined ? 1 : KIB);
  }
  return out;
}

export function parseMeminfo(text: string): KeyedCounters {
  const out = parseColonKb(text, "meminfo");
  if (out.MemAvailable === undefined) throw new Error("meminfo: MemAvailable missing");
  return out;
}

export function parseSmapsRollup(text: string): KeyedCounters {
  const out = parseColonKb(text, "smaps_rollup");
  if (out.Pss === undefined) throw new Error("smaps_rollup: Pss missing");
  return out;
}

/** Aggregate `cpu ` line of `/proc/stat`: user nice system idle iowait irq softirq steal ... */
export function parseProcStatSteal(text: string): ProcStatCpu {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  if (line === undefined) throw new Error("/proc/stat: aggregate cpu line missing");
  const ticks = line
    .trim()
    .split(/\s+/)
    .slice(1, 9)
    .map((raw) => toNumber(raw, "/proc/stat cpu"));
  if (ticks.length < 8) throw new Error("/proc/stat: cpu line has fewer than 8 fields");
  return { totalTicks: ticks.reduce((a, b) => a + b, 0), stealTicks: ticks[7] ?? 0 };
}

export function stealFractionBetween(before: ProcStatCpu, after: ProcStatCpu): number {
  const total = after.totalTicks - before.totalTicks;
  return total > 0 ? (after.stealTicks - before.stealTicks) / total : 0;
}

/** Ordinary least squares fit, e.g. slice bytes against session count. */
export function fitLinearSlope(
  xs: readonly number[],
  ys: readonly number[],
): { slope: number; intercept: number; r2: number } {
  if (xs.length !== ys.length || xs.length < 2) throw new Error("fitLinearSlope needs >= 2 paired points");
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - mx;
    const dy = (ys[i] ?? 0) - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx === 0) throw new Error("fitLinearSlope: xs have zero variance");
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx, r2: syy === 0 ? 1 : (sxy * sxy) / (sxx * syy) };
}

export interface MemoryCrossCheck {
  sliceDeltaBytes: number;
  memAvailableDropBytes: number;
  gapBytes: number;
  relativeGap: number;
  disagreement: boolean;
}

/** Flags a slice delta that disagrees with the host MemAvailable drop by more than `tolerance`. */
export function crossCheckMemory(
  sliceDeltaBytes: number,
  memAvailableDropBytes: number,
  tolerance = 0.1,
  floorBytes = 16 * KIB * KIB,
): MemoryCrossCheck {
  const gapBytes = memAvailableDropBytes - sliceDeltaBytes;
  const scale = Math.max(Math.abs(sliceDeltaBytes), Math.abs(memAvailableDropBytes));
  const relativeGap = scale === 0 ? 0 : Math.abs(gapBytes) / scale;
  const disagreement = scale >= floorBytes && relativeGap > tolerance;
  return { sliceDeltaBytes, memAvailableDropBytes, gapBytes, relativeGap, disagreement };
}

export interface SliceSample {
  tMs: number;
  memoryCurrent: number;
  memoryPeak: number | null;
  swapCurrent: number | null;
  memoryStat: KeyedCounters;
  memoryEvents: KeyedCounters;
  memoryPressure: Psi;
  cpuStat: KeyedCounters;
  pidsCurrent: number;
  hostMemAvailable: number;
  hostSteal: ProcStatCpu | null;
}

export interface SliceReport {
  path: string;
  samples: SliceSample[];
  memoryPeakBytes: number;
  oomKills: number;
  swapDeltaBytes: number | "unavailable";
  crossCheck: MemoryCrossCheck | null;
  crossCheckDisagreement: boolean;
  errors: string[];
}

export interface CgroupSamplerOptions {
  runId: string;
  root?: string;
  procRoot?: string;
  platform?: NodeJS.Platform;
  intervalMs?: number;
  crossCheckTolerance?: number;
}

export interface CgroupSliceSampler {
  available: true;
  path: string;
  childPath(child: SliceChild): string;
  sampleOnce(): SliceSample | null;
  start(): void;
  stop(): SliceReport;
  destroy(): string[];
}

export type CgroupSamplerResult = CgroupSliceSampler | { available: false; reason: string };

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

function readOptionalNumber(path: string): number | null {
  return existsSync(path) ? toNumber(readText(path).trim(), path) : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readSample(path: string, procRoot: string, t0: number): SliceSample {
  const steal = join(procRoot, "stat");
  return {
    tMs: performance.now() - t0,
    memoryCurrent: toNumber(readText(join(path, "memory.current")).trim(), "memory.current"),
    memoryPeak: readOptionalNumber(join(path, "memory.peak")),
    swapCurrent: readOptionalNumber(join(path, "memory.swap.current")),
    memoryStat: parseMemoryStat(readText(join(path, "memory.stat"))),
    memoryEvents: parseMemoryEvents(readText(join(path, "memory.events"))),
    memoryPressure: parsePsi(readText(join(path, "memory.pressure"))),
    cpuStat: parseCpuStat(readText(join(path, "cpu.stat"))),
    pidsCurrent: toNumber(readText(join(path, "pids.current")).trim(), "pids.current"),
    hostMemAvailable: parseMeminfo(readText(join(procRoot, "meminfo"))).MemAvailable ?? 0,
    hostSteal: existsSync(steal) ? parseProcStatSteal(readText(steal)) : null,
  };
}

function summarize(path: string, samples: SliceSample[], errors: string[], tolerance: number): SliceReport {
  const first = samples[0];
  const last = samples.at(-1);
  const peaks = samples.map((s) => s.memoryPeak ?? s.memoryCurrent);
  const swapFirst = first?.swapCurrent ?? null;
  const swapLast = last?.swapCurrent ?? null;
  const crossCheck =
    first !== undefined && last !== undefined && samples.length >= 2
      ? crossCheckMemory(
          last.memoryCurrent - first.memoryCurrent,
          first.hostMemAvailable - last.hostMemAvailable,
          tolerance,
        )
      : null;
  return {
    path,
    samples,
    memoryPeakBytes: peaks.length > 0 ? Math.max(...peaks) : 0,
    oomKills: last?.memoryEvents.oom_kill ?? 0,
    swapDeltaBytes: swapFirst === null || swapLast === null ? "unavailable" : swapLast - swapFirst,
    crossCheck,
    crossCheckDisagreement: crossCheck?.disagreement ?? false,
    errors,
  };
}

function prepareSlice(root: string, path: string): string | null {
  const enable = SLICE_CONTROLLERS.map((c) => `+${c}`).join(" ");
  try {
    mkdirSync(root, { recursive: true });
    const offered = readText(join(root, "cgroup.controllers")).split(/\s+/);
    const missing = SLICE_CONTROLLERS.filter((c) => !offered.includes(c));
    if (missing.length > 0) return `controllers not delegated to ${root}: ${missing.join(", ")}`;
    writeFileSync(join(root, "cgroup.subtree_control"), enable);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "cgroup.subtree_control"), enable);
    for (const child of SLICE_CHILDREN) mkdirSync(join(path, child), { recursive: true });
    return null;
  } catch (error) {
    return `cgroup v2 slice setup failed: ${errorText(error)}`;
  }
}

export function createCgroupSliceSampler(options: CgroupSamplerOptions): CgroupSamplerResult {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return { available: false, reason: `cgroup v2 requires linux (got ${platform})` };
  if (!/^[A-Za-z0-9._-]+$/.test(options.runId)) return { available: false, reason: "invalid runId" };
  const root = options.root ?? "/sys/fs/cgroup/belljar-bench.slice";
  const procRoot = options.procRoot ?? "/proc";
  const path = join(root, options.runId);
  const reason = prepareSlice(root, path);
  if (reason !== null) return { available: false, reason };
  const samples: SliceSample[] = [];
  const errors: string[] = [];
  const t0 = performance.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const sampleOnce = (): SliceSample | null => {
    try {
      const sample = readSample(path, procRoot, t0);
      samples.push(sample);
      return sample;
    } catch (error) {
      errors.push(`sample ${samples.length}: ${errorText(error)}`);
      return null;
    }
  };
  return {
    available: true,
    path,
    childPath: (child) => join(path, child),
    sampleOnce,
    start() {
      if (timer !== undefined) return;
      sampleOnce();
      timer = setInterval(sampleOnce, options.intervalMs ?? 1000);
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      sampleOnce();
      return summarize(path, samples, errors, options.crossCheckTolerance ?? 0.1);
    },
    destroy() {
      const failures: string[] = [];
      for (const dir of [...SLICE_CHILDREN.map((c) => join(path, c)), path]) {
        try {
          rmdirSync(dir);
        } catch (error) {
          failures.push(`${dir}: ${errorText(error)}`);
        }
      }
      return failures;
    },
  };
}
