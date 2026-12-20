// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { LedgerVerificationResult, WriteLedger } from "./ledger.ts";
import type { WireMeter, WireMeterMetrics } from "./wire-meter.ts";

export type RulerVerdict = "CALIBRATED" | "EXPLORATORY" | "INVALID";
export type RulerCacheState = "cold" | "warm";

/** Dependency-injected adapter shapes for loadgen, cgroup sampler, reaper, and host fingerprint. */
export interface RulerHostFingerprint {
  readonly hostname?: string;
  readonly kernel?: string;
  readonly cpuModel?: string;
  readonly cpuCount?: number;
  readonly virtualization?: string;
  readonly [key: string]: unknown;
}

export interface RulerLoadgenSummary {
  readonly totalRequests: number;
  readonly failedRequests: number;
  readonly schedulingLagP99Ms: number;
  readonly generatorSaturated: boolean;
}

export interface RulerReaperAuditResult {
  readonly clean: boolean;
  readonly timeToQuiescentMs?: number;
  readonly residueCount?: number;
  readonly residues?: readonly string[];
}

export interface RulerCgroupSampleSummary {
  readonly memoryCurrentBytes: number;
  readonly memoryPeakBytes?: number;
  readonly cpuUsageUsec?: number;
}

export interface RulerRunnerAdapters {
  readonly runLoadgen?: () => Promise<RulerLoadgenSummary>;
  readonly sampleCgroup?: () => Promise<RulerCgroupSampleSummary>;
  readonly auditReaper?: () => Promise<RulerReaperAuditResult>;
  readonly collectHostFingerprint?: () => Promise<RulerHostFingerprint>;
}

export interface AaNullProbe {
  readonly medianCiHalfWidthPct: number;
  readonly pairs?: number;
  readonly maxCiHalfWidthPct?: number;
  readonly minPairs?: number;
}

export interface DelaySentinelProbe {
  readonly expectedDelayMs: number;
  readonly baselineMedianMs?: number;
  readonly delayedMedianMs?: number;
  readonly observedDeltaMs?: number;
  readonly tolerancePct?: number;
}

export interface AllocSentinelProbe {
  readonly expectedAllocBytes: number;
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
  readonly observedDeltaBytes?: number;
  readonly tolerancePct?: number;
}

export interface OrphanSentinelProbe {
  readonly clean: boolean;
  readonly residueCount?: number;
  readonly detail?: string;
}

export interface CorruptionSentinelProbe {
  readonly corruptMode: boolean;
  readonly verification: Pick<LedgerVerificationResult, "ok" | "observedCount" | "expectedCount" | "reason">;
}

export interface CalibrationProbes {
  readonly aaNull: AaNullProbe;
  readonly delaySentinel: DelaySentinelProbe;
  readonly allocSentinel: AllocSentinelProbe;
  readonly orphanSentinel: OrphanSentinelProbe;
  readonly corruptionSentinel: CorruptionSentinelProbe;
}

export interface CalibrationGateOutcome {
  readonly ok: boolean;
  readonly expected: string;
  readonly observed: string;
  readonly reason?: string;
}

export interface CalibrationReport {
  readonly verdict: RulerVerdict;
  readonly claimable: boolean;
  readonly gates: {
    readonly aaNull: CalibrationGateOutcome;
    readonly delaySentinel: CalibrationGateOutcome;
    readonly allocSentinel: CalibrationGateOutcome;
    readonly orphanSentinel: CalibrationGateOutcome;
    readonly corruptionSentinel: CalibrationGateOutcome;
  };
  readonly failureReasons: readonly string[];
}

export interface ArtifactHashInput {
  readonly path?: string;
  readonly content?: string;
  readonly sha256?: string;
}

export interface CampaignIntegrityChecks {
  readonly generatorSaturated?: boolean;
  readonly reaperClean?: boolean;
  readonly unverifiedSamples?: number;
}

export interface RulerReceiptInput {
  readonly runId: string;
  readonly generatedAtIso?: string;
  readonly sutCommit?: string;
  readonly chromeDigest?: string;
  readonly cacheState: RulerCacheState;
  readonly netemConfig?: Readonly<Record<string, unknown>> | null;
  readonly hostFingerprint?: RulerHostFingerprint;
  readonly fixtureHashes: Readonly<Record<string, string>>;
  readonly rawNdjson: ArtifactHashInput;
  readonly cgroupSamples: ArtifactHashInput;
  readonly ledger?: WriteLedger;
  readonly calibration: CalibrationReport;
  readonly campaignChecks?: CampaignIntegrityChecks;
  readonly kpiSummary?: Readonly<Record<string, unknown>>;
}

export interface RulerReceiptBody {
  readonly schemaVersion: "belljar-ruler-receipt/v1";
  readonly runId: string;
  readonly generatedAtIso: string;
  readonly sutCommit: string | null;
  readonly chromeDigest: string | null;
  readonly cacheState: RulerCacheState;
  readonly netemConfig: Readonly<Record<string, unknown>> | null;
  readonly hostFingerprint: RulerHostFingerprint | null;
  readonly fixtureManifest: {
    readonly hashes: Readonly<Record<string, string>>;
    readonly manifestHash: string;
  };
  readonly artifacts: {
    readonly rawNdjsonPath: string | null;
    readonly rawNdjsonSha256: string;
    readonly cgroupSamplesPath: string | null;
    readonly cgroupSamplesSha256: string;
    readonly ledgerEntryCount: number | null;
    readonly ledgerSha256: string | null;
  };
  readonly calibration: CalibrationReport;
  readonly campaignChecks: {
    readonly generatorSaturated: boolean;
    readonly reaperClean: boolean;
    readonly unverifiedSamples: number;
  };
  readonly kpiSummary: Readonly<Record<string, unknown>> | null;
  readonly invalidationReasons: readonly string[];
  readonly verdict: RulerVerdict;
}

export interface RulerReceipt extends RulerReceiptBody {
  readonly receiptHash: string;
}

export interface OuterClockSampleResult<T> {
  readonly sampleId: string;
  readonly value: T;
  readonly outerMs: number;
  readonly innerPhasesMs: Readonly<Record<string, number>>;
  readonly innerTotalMs: number;
  readonly unattributedMs: number;
  readonly wire: WireMeterMetrics;
  readonly ledgerVerification: LedgerVerificationResult;
  readonly ok: boolean;
}

const DEFAULT_AA_MAX_CI_PCT = 3;
const DEFAULT_AA_MIN_PAIRS = 6;
const DEFAULT_SENTINEL_TOLERANCE_PCT = 10;

function sha256Bytes(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const field = (value as Record<string, unknown>)[key];
      if (field !== undefined) sorted[key] = canonicalizeValue(field);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function evaluateAaNullGate(probe: AaNullProbe): CalibrationGateOutcome {
  const maxPct = probe.maxCiHalfWidthPct ?? DEFAULT_AA_MAX_CI_PCT;
  const minPairs = probe.minPairs ?? DEFAULT_AA_MIN_PAIRS;
  const observedPct = probe.medianCiHalfWidthPct;
  const expected = `ci_half_width < ${maxPct}% (pairs >= ${minPairs})`;
  const observed = `${observedPct}%${probe.pairs !== undefined ? ` (pairs=${probe.pairs})` : ""}`;

  if (!Number.isFinite(observedPct) || observedPct < 0) {
    return { ok: false, expected, observed, reason: "aa_invalid_ci_value" };
  }
  if (probe.pairs !== undefined && probe.pairs < minPairs) {
    return { ok: false, expected, observed, reason: `aa_insufficient_pairs: ${probe.pairs} < ${minPairs}` };
  }
  if (observedPct >= maxPct) {
    return { ok: false, expected, observed, reason: `aa_noise_exceeded: ${observedPct}% >= ${maxPct}%` };
  }
  return { ok: true, expected, observed };
}

function evaluateBandGate(
  label: string,
  expectedValue: number,
  observedValue: number,
  tolerancePct: number,
  unit: string,
): CalibrationGateOutcome {
  const low = expectedValue * (1 - tolerancePct / 100);
  const high = expectedValue * (1 + tolerancePct / 100);
  const expected = `${expectedValue} ${unit} +/- ${tolerancePct}% [${low}..${high}]`;
  const observed = `${observedValue} ${unit}`;

  if (!Number.isFinite(expectedValue) || expectedValue <= 0) {
    return { ok: false, expected, observed, reason: `${label}_invalid_expected` };
  }
  if (!Number.isFinite(observedValue)) {
    return { ok: false, expected, observed, reason: `${label}_missing_observation` };
  }
  if (observedValue < low || observedValue > high) {
    return {
      ok: false,
      expected,
      observed,
      reason: `${label}_out_of_band: ${observedValue} outside [${low}, ${high}]`,
    };
  }
  return { ok: true, expected, observed };
}

function evaluateOrphanGate(probe: OrphanSentinelProbe): CalibrationGateOutcome {
  const expected = "reaper clean === false (orphan detected)";
  const observed = `clean=${String(probe.clean)}${probe.residueCount !== undefined ? ` residue=${probe.residueCount}` : ""}`;
  if (probe.clean) {
    return {
      ok: false,
      expected,
      observed,
      reason: "orphan_sentinel_missed: reaper reported clean despite orphan",
    };
  }
  return { ok: true, expected, observed };
}

function evaluateCorruptionGate(probe: CorruptionSentinelProbe): CalibrationGateOutcome {
  const expected = "corruptMode === true and ledger.verifySample.ok === false";
  const observed = `corruptMode=${String(probe.corruptMode)} ok=${String(probe.verification.ok)}`;
  if (!probe.corruptMode) {
    return { ok: false, expected, observed, reason: "corruption_sentinel_disabled: corruptMode was false" };
  }
  if (probe.verification.ok) {
    return {
      ok: false,
      expected,
      observed,
      reason: "corruption_sentinel_missed: ledger verifier accepted corrupted sample",
    };
  }
  return { ok: true, expected, observed };
}

export function verifyCalibrationSentinels(probes: CalibrationProbes): CalibrationReport {
  const aaNull = evaluateAaNullGate(probes.aaNull);
  const delayObserved =
    probes.delaySentinel.observedDeltaMs ??
    (probes.delaySentinel.delayedMedianMs !== undefined && probes.delaySentinel.baselineMedianMs !== undefined
      ? probes.delaySentinel.delayedMedianMs - probes.delaySentinel.baselineMedianMs
      : Number.NaN);
  const delaySentinel = evaluateBandGate(
    "delay_sentinel",
    probes.delaySentinel.expectedDelayMs,
    delayObserved,
    probes.delaySentinel.tolerancePct ?? DEFAULT_SENTINEL_TOLERANCE_PCT,
    "ms",
  );

  const allocObserved =
    probes.allocSentinel.observedDeltaBytes ??
    (probes.allocSentinel.afterBytes !== undefined && probes.allocSentinel.beforeBytes !== undefined
      ? probes.allocSentinel.afterBytes - probes.allocSentinel.beforeBytes
      : Number.NaN);
  const allocSentinel = evaluateBandGate(
    "alloc_sentinel",
    probes.allocSentinel.expectedAllocBytes,
    allocObserved,
    probes.allocSentinel.tolerancePct ?? DEFAULT_SENTINEL_TOLERANCE_PCT,
    "bytes",
  );

  const orphanSentinel = evaluateOrphanGate(probes.orphanSentinel);
  const corruptionSentinel = evaluateCorruptionGate(probes.corruptionSentinel);
  const gates = { aaNull, delaySentinel, allocSentinel, orphanSentinel, corruptionSentinel };
  const failureReasons = Object.values(gates)
    .filter((gate) => !gate.ok && gate.reason !== undefined)
    .map((gate) => gate.reason as string);

  const sentinelsValid = delaySentinel.ok && allocSentinel.ok && orphanSentinel.ok && corruptionSentinel.ok;
  const verdict: RulerVerdict = !sentinelsValid ? "INVALID" : !aaNull.ok ? "EXPLORATORY" : "CALIBRATED";
  return { verdict, claimable: verdict === "CALIBRATED", gates, failureReasons };
}

function resolveArtifactSha256(label: string, input: ArtifactHashInput): string {
  if (input.sha256 !== undefined) {
    if (!/^[0-9a-f]{64}$/i.test(input.sha256)) {
      throw new Error(`${label}.sha256 must be a 64-character hex digest`);
    }
    return input.sha256.toLowerCase();
  }
  if (input.content !== undefined) return sha256Bytes(input.content);
  if (input.path !== undefined) return sha256Bytes(readFileSync(input.path));
  throw new Error(`${label} requires one of sha256, content, or path`);
}

export function buildRulerReceipt(input: RulerReceiptInput): RulerReceipt {
  const sortedHashes: Record<string, string> = {};
  for (const key of Object.keys(input.fixtureHashes).sort()) {
    const val = input.fixtureHashes[key];
    if (val !== undefined) sortedHashes[key] = val;
  }
  const manifestHash = sha256Bytes(canonicalJson(sortedHashes));
  const rawNdjsonSha256 = resolveArtifactSha256("rawNdjson", input.rawNdjson);
  const cgroupSamplesSha256 = resolveArtifactSha256("cgroupSamples", input.cgroupSamples);

  const generatorSaturated = input.campaignChecks?.generatorSaturated ?? false;
  const reaperClean = input.campaignChecks?.reaperClean ?? true;
  const unverifiedSamples = input.campaignChecks?.unverifiedSamples ?? 0;

  const invalidationReasons: string[] = [...input.calibration.failureReasons];
  if (generatorSaturated) invalidationReasons.push("generator_saturated");
  if (!reaperClean) invalidationReasons.push("reaper_residue_detected");
  if (unverifiedSamples > 0) invalidationReasons.push(`unverified_samples:${unverifiedSamples}`);

  const campaignInvalid = generatorSaturated || !reaperClean || unverifiedSamples > 0;
  const verdict: RulerVerdict = campaignInvalid ? "INVALID" : input.calibration.verdict;

  const body: RulerReceiptBody = {
    schemaVersion: "belljar-ruler-receipt/v1",
    runId: input.runId,
    generatedAtIso: input.generatedAtIso ?? new Date().toISOString(),
    sutCommit: input.sutCommit ?? null,
    chromeDigest: input.chromeDigest ?? null,
    cacheState: input.cacheState,
    netemConfig: input.netemConfig ?? null,
    hostFingerprint: input.hostFingerprint ?? null,
    fixtureManifest: { hashes: sortedHashes, manifestHash },
    artifacts: {
      rawNdjsonPath: input.rawNdjson.path ?? null,
      rawNdjsonSha256,
      cgroupSamplesPath: input.cgroupSamples.path ?? null,
      cgroupSamplesSha256,
      ledgerEntryCount: input.ledger ? input.ledger.count() : null,
      ledgerSha256: input.ledger ? input.ledger.digestSha256() : null,
    },
    calibration: input.calibration,
    campaignChecks: { generatorSaturated, reaperClean, unverifiedSamples },
    kpiSummary: input.kpiSummary ?? null,
    invalidationReasons,
    verdict,
  };
  return { ...body, receiptHash: sha256Bytes(canonicalJson(body)) };
}

export function verifyRulerReceiptHash(receipt: RulerReceipt): boolean {
  const { receiptHash, ...body } = receipt;
  return sha256Bytes(canonicalJson(body)) === receiptHash;
}

export async function measureSampleWithOuterClock<T>(options: {
  readonly sampleId: string;
  readonly expectedWrites: number;
  readonly expectedTarget?: string;
  readonly ledger: WriteLedger;
  readonly wireMeter: WireMeter;
  readonly action: () => Promise<{ value: T; innerPhasesMs?: Record<string, number> }>;
}): Promise<OuterClockSampleResult<T>> {
  options.wireMeter.beginSample();
  const t0 = performance.now();
  let completed = false;
  try {
    const actionResult = await options.action();
    const outerMs = Math.max(0, performance.now() - t0);
    const wire = options.wireMeter.endSample();
    completed = true;
    const innerPhasesMs = actionResult.innerPhasesMs ?? {};
    const innerTotalMs = Object.values(innerPhasesMs).reduce((sum, ms) => sum + ms, 0);
    const unattributedMs = Math.max(0, outerMs - innerTotalMs);
    const ledgerVerification = options.ledger.verifySample(
      options.sampleId,
      options.expectedWrites,
      options.expectedTarget,
    );
    return {
      sampleId: options.sampleId,
      value: actionResult.value,
      outerMs,
      innerPhasesMs,
      innerTotalMs,
      unattributedMs,
      wire,
      ledgerVerification,
      ok: ledgerVerification.ok,
    };
  } finally {
    if (!completed) options.wireMeter.endSample();
  }
}
