// SPDX-License-Identifier: Apache-2.0
// Exact empirical distributions with honest tails, seeded bootstrap CIs and paired A/B comparison.

export const INSUFFICIENT_N = "insufficient_n" as const;
export type Stat = number | typeof INSUFFICIENT_N;

export interface DistributionSummary {
  n: number;
  min: Stat;
  max: Stat;
  mean: Stat;
  p50: Stat;
  p95: Stat;
  p99: Stat;
  p999: Stat;
  ci95Median: [number, number] | typeof INSUFFICIENT_N;
}

export interface SummarizeOptions {
  seed?: number;
  resamples?: number;
}

export interface PairedComparison {
  n: number;
  baselineMedian: number;
  candidateMedian: number;
  ratio: number;
  deltaPct: number;
  ci95DeltaPct: [number, number];
  ciHalfWidthPct: number;
  pValue: number;
  resamples: number;
  permutations: number;
}

export interface CompareOptions {
  resamples?: number;
  permutations?: number;
}

/**
 * Minimum sample count before a tail percentile is printed. p99 and p99.9 need 10 samples above
 * the rank (n >= 1,000 and n >= 10,000); p95 follows the Slice 1 rule of n >= 20.
 */
export const PERCENTILE_MIN_N = { p50: 1, p95: 20, p99: 1_000, p999: 10_000 } as const;

const DEFAULT_RESAMPLES = 500;
const DEFAULT_PERMUTATIONS = 2_000;

/** Deterministic 32-bit PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function assertFinite(samples: readonly number[], label: string): void {
  for (const value of samples) {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite sample: ${value}`);
  }
}

function at(sorted: readonly number[], index: number): number {
  const value = sorted[Math.min(sorted.length - 1, Math.max(0, index))];
  if (value === undefined) throw new Error("percentile of an empty sample set");
  return value;
}

/** Nearest-rank percentile on an ascending-sorted array (q in (0, 1]). */
export function nearestRank(sorted: readonly number[], q: number): number {
  return at(sorted, Math.ceil(q * sorted.length) - 1);
}

/** Median with the midpoint rule for even n. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? at(sorted, mid) : (at(sorted, mid - 1) + at(sorted, mid)) / 2;
}

function quantileOfSorted(sorted: readonly number[], q: number): number {
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const frac = pos - lo;
  return at(sorted, lo) + (at(sorted, lo + 1) - at(sorted, lo)) * frac;
}

function bootstrapMedianCi(samples: readonly number[], seed: number, resamples: number): [number, number] {
  const rand = mulberry32(seed);
  const scratch = new Array<number>(samples.length);
  const medians: number[] = [];
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < samples.length; i++) scratch[i] = at(samples, Math.floor(rand() * samples.length));
    medians.push(median(scratch));
  }
  medians.sort((a, b) => a - b);
  return [quantileOfSorted(medians, 0.025), quantileOfSorted(medians, 0.975)];
}

function tail(sorted: readonly number[], q: number, minN: number): Stat {
  return sorted.length >= minN ? nearestRank(sorted, q) : INSUFFICIENT_N;
}

export function summarizeDistribution(
  samplesMs: readonly number[],
  options: SummarizeOptions = {},
): DistributionSummary {
  assertFinite(samplesMs, "samplesMs");
  const n = samplesMs.length;
  if (n === 0) {
    const none = INSUFFICIENT_N;
    return {
      n,
      min: none,
      max: none,
      mean: none,
      p50: none,
      p95: none,
      p99: none,
      p999: none,
      ci95Median: none,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, value) => sum + value, 0) / n;
  return {
    n,
    min: at(sorted, 0),
    max: at(sorted, n - 1),
    mean,
    p50: tail(sorted, 0.5, PERCENTILE_MIN_N.p50),
    p95: tail(sorted, 0.95, PERCENTILE_MIN_N.p95),
    p99: tail(sorted, 0.99, PERCENTILE_MIN_N.p99),
    p999: tail(sorted, 0.999, PERCENTILE_MIN_N.p999),
    ci95Median:
      n >= 2
        ? bootstrapMedianCi(sorted, options.seed ?? 1, options.resamples ?? DEFAULT_RESAMPLES)
        : INSUFFICIENT_N,
  };
}

function medianRatioDeltaPct(baseline: readonly number[], candidate: readonly number[]): number {
  const base = median(baseline);
  if (base === 0) throw new Error("baseline median is 0; percent delta is undefined");
  return (median(candidate) / base - 1) * 100;
}

/** Two-sided sign-flip permutation test on the mean paired difference. */
function signFlipPValue(diffs: readonly number[], rand: () => number, permutations: number): number {
  const observed = Math.abs(diffs.reduce((sum, d) => sum + d, 0));
  let atLeastAsExtreme = 0;
  for (let p = 0; p < permutations; p++) {
    let sum = 0;
    for (const d of diffs) sum += rand() < 0.5 ? -d : d;
    if (Math.abs(sum) >= observed - 1e-9) atLeastAsExtreme += 1;
  }
  return (atLeastAsExtreme + 1) / (permutations + 1);
}

/**
 * Paired comparison of candidate against baseline (index i of each is one interleaved pair).
 * Reports the median ratio, the bootstrap 95% CI of the percent delta (pairs resampled together)
 * and a sign-flip permutation p-value on the mean paired difference.
 */
export function comparePairedMedians(
  baseline: readonly number[],
  candidate: readonly number[],
  seed: number,
  options: CompareOptions = {},
): PairedComparison {
  if (baseline.length !== candidate.length) {
    throw new Error(`paired comparison needs equal lengths (${baseline.length} vs ${candidate.length})`);
  }
  if (baseline.length < 2) throw new Error("paired comparison needs at least 2 pairs");
  assertFinite(baseline, "baseline");
  assertFinite(candidate, "candidate");
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const permutations = options.permutations ?? DEFAULT_PERMUTATIONS;
  const n = baseline.length;
  const rand = mulberry32(seed);
  const deltas: number[] = [];
  const b = new Array<number>(n);
  const c = new Array<number>(n);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) {
      const pick = Math.floor(rand() * n);
      b[i] = at(baseline, pick);
      c[i] = at(candidate, pick);
    }
    deltas.push(medianRatioDeltaPct(b, c));
  }
  deltas.sort((x, y) => x - y);
  const ci: [number, number] = [quantileOfSorted(deltas, 0.025), quantileOfSorted(deltas, 0.975)];
  const baselineMedian = median(baseline);
  const candidateMedian = median(candidate);
  const ratio = candidateMedian / baselineMedian;
  const diffs = candidate.map((value, i) => value - at(baseline, i));
  return {
    n,
    baselineMedian,
    candidateMedian,
    ratio,
    deltaPct: (ratio - 1) * 100,
    ci95DeltaPct: ci,
    ciHalfWidthPct: (ci[1] - ci[0]) / 2,
    pValue: signFlipPValue(diffs, rand, permutations),
    resamples,
    permutations,
  };
}
