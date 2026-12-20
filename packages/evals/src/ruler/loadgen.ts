// SPDX-License-Identifier: Apache-2.0
// Open-loop load generator: requests fire on a precomputed schedule and latency is measured from the
// intended start, so queue wait is always part of total latency (no coordinated omission).
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { type DistributionSummary, mulberry32, nearestRank, summarizeDistribution } from "./histogram.ts";

export type ArrivalSchedule = "constant" | "poisson";
export type LoadOutcome = "ok" | "error" | "timeout";

export interface LoadRequestContext {
  seq: number;
  intendedStartMs: number;
  signal: AbortSignal;
}

export interface LoadRequestResult {
  outcome: "ok" | "error";
  verified: boolean;
  error?: string;
  breakdown?: Record<string, number>;
  metadata?: Record<string, unknown>;
}

export interface LoadSample {
  seq: number;
  intendedStartMs: number;
  sentMs: number;
  doneMs: number;
  waitMs: number;
  serviceMs: number;
  totalMs: number;
  outcome: LoadOutcome;
  verified: boolean;
  timeout: boolean;
  error?: string;
  breakdown?: Record<string, number>;
  unattributedMs?: number;
  metadata?: Record<string, unknown>;
}

export interface OpenLoopOptions {
  ratePerSec: number;
  durationMs?: number;
  totalRequests?: number;
  arrival?: ArrivalSchedule;
  seed?: number;
  timeoutMs: number;
  /** Generator self-check cap on p99 of `sentMs - intendedStartMs`; default 1 ms. */
  maxScheduleLagMs?: number;
  /** Allowed |outer - sum(breakdown)| as a fraction of outer; default 0.1. */
  unattributedFraction?: number;
  ndjsonPath?: string;
  execute: (ctx: LoadRequestContext) => Promise<LoadRequestResult>;
}

export interface OpenLoopReport {
  arrival: ArrivalSchedule;
  ratePerSec: number;
  seed: number;
  requested: number;
  samples: LoadSample[];
  counts: { ok: number; error: number; timeout: number; verified: number; unverified: number };
  maxInFlight: number;
  scheduleLagP99Ms: number;
  maxScheduleLagMs: number;
  generatorSaturated: boolean;
  breakdownMismatches: number;
  lateCompletions: number;
  lateErrors: string[];
  valid: boolean;
  invalidReasons: string[];
  total: DistributionSummary;
  wait: DistributionSummary;
  service: DistributionSummary;
  ndjsonPath?: string;
  ndjsonSha256?: string;
}

const SPIN_WINDOW_MS = 1.5;

/** Intended start offsets (ms from run start) for a seeded constant or Poisson schedule. */
export function buildArrivalSchedule(
  options: Pick<OpenLoopOptions, "ratePerSec" | "durationMs" | "totalRequests" | "arrival" | "seed">,
): number[] {
  const { ratePerSec } = options;
  if (!(ratePerSec > 0) || !Number.isFinite(ratePerSec)) throw new Error("ratePerSec must be > 0");
  if (options.durationMs === undefined && options.totalRequests === undefined) {
    throw new Error("open-loop load needs durationMs or totalRequests");
  }
  const limit = options.totalRequests ?? Number.POSITIVE_INFINITY;
  const horizon = options.durationMs ?? Number.POSITIVE_INFINITY;
  const rand = mulberry32(options.seed ?? 1);
  const gapMs = 1000 / ratePerSec;
  const offsets: number[] = [];
  let t = 0;
  while (offsets.length < limit && t < horizon) {
    offsets.push(t);
    t += options.arrival === "poisson" ? -Math.log(1 - rand()) * gapMs : gapMs;
  }
  return offsets;
}

async function waitUntil(targetMs: number): Promise<void> {
  const coarse = targetMs - performance.now() - SPIN_WINDOW_MS;
  if (coarse > 0) await Bun.sleep(coarse);
  while (performance.now() < targetMs) {
    // Busy-wait the final window: timer jitter would otherwise be charged to the SUT as wait time.
  }
}

function sumBreakdown(breakdown: Record<string, number>): number {
  return Object.values(breakdown).reduce((sum, value) => sum + value, 0);
}

interface RunState {
  options: OpenLoopOptions;
  fraction: number;
  inFlight: number;
  maxInFlight: number;
  lateCompletions: number;
  lateErrors: string[];
  breakdownMismatches: number;
  fd: number | undefined;
  samples: LoadSample[];
}

function record(state: RunState, sample: LoadSample): void {
  state.samples.push(sample);
  if (state.fd !== undefined) writeSync(state.fd, `${JSON.stringify(sample)}\n`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fire(state: RunState, seq: number, intendedStartMs: number): Promise<void> {
  const { timeoutMs } = state.options;
  const controller = new AbortController();
  const sentMs = performance.now();
  state.inFlight += 1;
  state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
  const deadlineMs = intendedStartMs + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(0, deadlineMs - sentMs));
  });
  const work = Promise.resolve()
    .then(() => state.options.execute({ seq, intendedStartMs, signal: controller.signal }))
    .then(
      (result) => ({ kind: "result" as const, result }),
      (error: unknown) => ({ kind: "thrown" as const, error: errorText(error) }),
    );
  const settled = await Promise.race([work, timedOut]);
  clearTimeout(timer);
  state.inFlight -= 1;
  const base = { seq, intendedStartMs, sentMs, waitMs: sentMs - intendedStartMs };
  if (settled === "timeout") {
    controller.abort();
    work.then((late) => {
      state.lateCompletions += 1;
      if (late.kind === "thrown") state.lateErrors.push(`seq ${seq}: ${late.error}`);
    });
    const doneMs = deadlineMs;
    const timeoutError = `timeout after ${timeoutMs} ms`;
    const fields = { doneMs, serviceMs: doneMs - sentMs, totalMs: timeoutMs, outcome: "timeout" as const };
    record(state, { ...base, ...fields, verified: false, timeout: true, error: timeoutError });
    return;
  }
  const doneMs = performance.now();
  const serviceMs = doneMs - sentMs;
  const sample: LoadSample = {
    ...base,
    doneMs,
    serviceMs,
    totalMs: doneMs - intendedStartMs,
    outcome: settled.kind === "thrown" ? "error" : settled.result.outcome,
    verified: settled.kind === "result" && settled.result.outcome === "ok" && settled.result.verified,
    timeout: false,
  };
  if (settled.kind === "thrown") sample.error = settled.error;
  else {
    const { error, breakdown, metadata } = settled.result;
    if (error !== undefined) sample.error = error;
    if (metadata !== undefined) sample.metadata = metadata;
    if (breakdown !== undefined) {
      sample.breakdown = breakdown;
      sample.unattributedMs = Math.abs(serviceMs - sumBreakdown(breakdown));
      if (sample.unattributedMs > serviceMs * state.fraction) state.breakdownMismatches += 1;
    }
  }
  record(state, sample);
}

function finalize(state: RunState, offsets: readonly number[], arrival: ArrivalSchedule): OpenLoopReport {
  const { options, samples } = state;
  samples.sort((a, b) => a.seq - b.seq);
  const maxScheduleLagMs = options.maxScheduleLagMs ?? 1;
  const lags = samples.map((s) => s.waitMs).sort((a, b) => a - b);
  const scheduleLagP99Ms = lags.length > 0 ? nearestRank(lags, 0.99) : 0;
  const generatorSaturated = scheduleLagP99Ms > maxScheduleLagMs;
  const invalidReasons: string[] = [];
  if (generatorSaturated) {
    invalidReasons.push(`generator saturated: schedule lag p99 ${scheduleLagP99Ms.toFixed(3)} ms`);
  }
  if (state.breakdownMismatches > 0) {
    invalidReasons.push(`${state.breakdownMismatches} samples with unattributed time over the cap`);
  }
  if (samples.length !== offsets.length) invalidReasons.push("sample count differs from schedule");
  const counts = { ok: 0, error: 0, timeout: 0, verified: 0, unverified: 0 };
  for (const s of samples) {
    counts[s.outcome] += 1;
    counts[s.verified ? "verified" : "unverified"] += 1;
  }
  const seed = options.seed ?? 1;
  return {
    arrival,
    ratePerSec: options.ratePerSec,
    seed,
    requested: offsets.length,
    samples,
    counts,
    maxInFlight: state.maxInFlight,
    scheduleLagP99Ms,
    maxScheduleLagMs,
    generatorSaturated,
    breakdownMismatches: state.breakdownMismatches,
    lateCompletions: state.lateCompletions,
    lateErrors: state.lateErrors,
    valid: invalidReasons.length === 0,
    invalidReasons,
    total: summarizeDistribution(
      samples.map((s) => s.totalMs),
      { seed },
    ),
    wait: summarizeDistribution(
      samples.map((s) => s.waitMs),
      { seed },
    ),
    service: summarizeDistribution(
      samples.map((s) => s.serviceMs),
      { seed },
    ),
  };
}

export async function runOpenLoopLoad(options: OpenLoopOptions): Promise<OpenLoopReport> {
  if (!(options.timeoutMs > 0)) throw new Error("timeoutMs must be > 0");
  const arrival = options.arrival ?? "constant";
  const offsets = buildArrivalSchedule(options);
  const state: RunState = {
    options,
    fraction: options.unattributedFraction ?? 0.1,
    inFlight: 0,
    maxInFlight: 0,
    lateCompletions: 0,
    lateErrors: [],
    breakdownMismatches: 0,
    fd: options.ndjsonPath === undefined ? undefined : openSync(options.ndjsonPath, "a"),
    samples: [],
  };
  const pending: Promise<void>[] = [];
  try {
    const startMs = performance.now();
    for (const [seq, offset] of offsets.entries()) {
      const intendedStartMs = startMs + offset;
      await waitUntil(intendedStartMs);
      pending.push(fire(state, seq, intendedStartMs));
    }
    await Promise.all(pending);
  } finally {
    if (state.fd !== undefined) closeSync(state.fd);
  }
  const report = finalize(state, offsets, arrival);
  if (options.ndjsonPath !== undefined) {
    report.ndjsonPath = options.ndjsonPath;
    report.ndjsonSha256 = createHash("sha256").update(readFileSync(options.ndjsonPath)).digest("hex");
  }
  return report;
}
