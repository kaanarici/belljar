// SPDX-License-Identifier: Apache-2.0
import { percentile } from "@belljar/engine/internal";
export type LiveSiteCategory = "docs" | "pricing" | "directory" | "news" | "ecommerce";

export type LiveVisitClassification =
  | "usable_content"
  | "challenge_gated"
  | "http_429_rate_limit"
  | "http_403_block"
  | "http_error"
  | "empty_hydration"
  | "error";

export interface LiveHandoffSummary {
  needed: boolean;
  kind?: string;
  reason?: string;
  signal?: string;
}

export interface LiveWebAttemptRecord {
  attempt: number;
  exitIndex?: number;
  exitLabel?: string;
  classification: LiveVisitClassification;
  httpStatus?: number;
  elapsedMs: number;
  billedBytes: number;
  ingressBytes: number;
  egressBytes: number;
  strippedRequests: number;
  error?: string;
}

export interface LiveWebVisitResult {
  siteId: string;
  category: LiveSiteCategory;
  url: string;
  finalUrl?: string;
  title?: string;
  assetStrip: boolean;
  classification: LiveVisitClassification;
  httpStatus?: number;
  visibleTextLength?: number;
  timeToUsableMs: number;
  billedBytes: number;
  totalBilledBytes?: number;
  totalElapsedMs?: number;
  ingressBytes: number;
  egressBytes: number;
  strippedRequests: number;
  snapshotTokens: number;
  snapshotNodes: number;
  exitIndex?: number;
  exitLabel?: string;
  exitsTried?: string[];
  allAttempts?: LiveWebAttemptRecord[];
  failoverRecovered?: boolean;
  proxyFailovers?: number;
  failoverTargetLabel?: string;
  failoverReasons?: string[];
  handoff?: LiveHandoffSummary;
  tlsProbeMatchedExit?: boolean;
  ja4?: string;
  httpProtocol?: string;
  error?: string;
}

interface FirstAttemptCounts {
  usable: number;
  visits: number;
  missing: number;
  attempts: number;
}

function countFirstAttempts(rows: ReadonlyMap<string, LiveWebVisitResult>): FirstAttemptCounts {
  const counts = { usable: 0, visits: rows.size, missing: 0, attempts: 0 };
  for (const row of rows.values()) {
    counts.attempts += row.allAttempts?.length ?? 0;
    const first = row.allAttempts?.[0];
    if (first?.attempt !== 1) counts.missing++;
    else if (first.classification === "usable_content") counts.usable++;
  }
  return counts;
}

function describeFirst(c: FirstAttemptCounts) {
  return `${c.usable}/${c.visits} usable on first try, ${c.missing} missing records, ${c.attempts} total attempts`;
}

export interface LiveWebAssetStripSavings {
  pairedSites: number;
  usablePairs: number;
  firstAttempt: { unstripped: FirstAttemptCounts; stripped: FirstAttemptCounts };
  unpairedSites: number;
  usableUnstripped: number;
  usableStripped: number;
  observedUsableRate: {
    unstripped: number;
    stripped: number;
  };
  medianBilledBytesUnstripped: number;
  medianBilledBytesStripped: number;
  meanBilledBytesUnstripped: number;
  meanBilledBytesStripped: number;
  savedBytesPerTaskMean: number;
  byteSavingsPct: number | null;
}

export function summarizeLiveWebSavings(attempts: readonly LiveWebVisitResult[]): LiveWebAssetStripSavings {
  const unstrippedBySite = new Map<string, LiveWebVisitResult>();
  const strippedBySite = new Map<string, LiveWebVisitResult>();
  for (const row of attempts) {
    const bySite = row.assetStrip ? strippedBySite : unstrippedBySite;
    if (bySite.has(row.siteId))
      throw new Error(`Duplicate visit for ${row.siteId}, record retries in allAttempts`);
    bySite.set(row.siteId, row);
  }

  const allSiteIds = new Set<string>([...unstrippedBySite.keys(), ...strippedBySite.keys()]);
  const unstrippedBytes: number[] = [];
  const strippedBytes: number[] = [];
  let usableUnstripped = 0;
  let usableStripped = 0;
  let pairedSites = 0;
  let unpairedSites = 0;

  for (const u of unstrippedBySite.values()) {
    if (u.classification === "usable_content") usableUnstripped += 1;
  }
  for (const s of strippedBySite.values()) {
    if (s.classification === "usable_content") usableStripped += 1;
  }

  for (const siteId of allSiteIds) {
    const u = unstrippedBySite.get(siteId);
    const s = strippedBySite.get(siteId);
    if (!u || !s) {
      unpairedSites += 1;
      continue;
    }
    const uBytes = u.totalBilledBytes ?? u.billedBytes;
    const sBytes = s.totalBilledBytes ?? s.billedBytes;
    const sameRoute = (u.exitLabel ?? "direct") === (s.exitLabel ?? "direct");
    if (
      sameRoute &&
      u.url === s.url &&
      Number.isSafeInteger(uBytes) &&
      Number.isSafeInteger(sBytes) &&
      uBytes > 0 &&
      sBytes > 0
    ) {
      pairedSites += 1;
      if (u.classification !== "usable_content" || s.classification !== "usable_content") continue;
      unstrippedBytes.push(uBytes);
      strippedBytes.push(sBytes);
    } else {
      unpairedSites += 1;
    }
  }

  const mean = (arr: readonly number[]) =>
    arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

  const meanUnstripped = mean(unstrippedBytes);
  const meanStripped = mean(strippedBytes);
  const savedBytesMean = meanUnstripped - meanStripped;
  const byteSavingsPct =
    meanUnstripped > 0 ? Number(((savedBytesMean / meanUnstripped) * 100).toFixed(2)) : null;

  const totalUnstripped = unstrippedBySite.size;
  const totalStripped = strippedBySite.size;
  const usableRateUnstripped =
    totalUnstripped > 0 ? Number((usableUnstripped / totalUnstripped).toFixed(4)) : 0;
  const usableRateStripped = totalStripped > 0 ? Number((usableStripped / totalStripped).toFixed(4)) : 0;

  return {
    pairedSites,
    usablePairs: unstrippedBytes.length,
    firstAttempt: {
      unstripped: countFirstAttempts(unstrippedBySite),
      stripped: countFirstAttempts(strippedBySite),
    },
    unpairedSites,
    usableUnstripped,
    usableStripped,
    observedUsableRate: {
      unstripped: usableRateUnstripped,
      stripped: usableRateStripped,
    },
    medianBilledBytesUnstripped: percentile(unstrippedBytes, 50),
    medianBilledBytesStripped: percentile(strippedBytes, 50),
    meanBilledBytesUnstripped: Math.round(meanUnstripped),
    meanBilledBytesStripped: Math.round(meanStripped),
    savedBytesPerTaskMean: Math.round(savedBytesMean),
    byteSavingsPct,
  };
}

export function formatSavings(sav: LiveWebAssetStripSavings) {
  return [
    `## Asset Stripping Savings (${sav.usablePairs} usable of ${sav.pairedSites} paired sites, ${sav.unpairedSites} unpaired)`,
    `- Unstripped: ${describeFirst(sav.firstAttempt.unstripped)}`,
    `- Stripped: ${describeFirst(sav.firstAttempt.stripped)}`,
    `- Observed usable rate after retries: ${(sav.observedUsableRate.unstripped * 100).toFixed(1)}% (unstripped) | ${(sav.observedUsableRate.stripped * 100).toFixed(1)}% (stripped)`,
    ...(sav.byteSavingsPct === null
      ? ["- Mean billed bytes/task: unmeasured (no usable pairs)", "- Median billed bytes/task: unmeasured"]
      : [
          `- Mean billed bytes/task: **${sav.meanBilledBytesUnstripped}** (unstripped) -> **${sav.meanBilledBytesStripped}** (stripped) | **${sav.byteSavingsPct}% saved** (${sav.savedBytesPerTaskMean} B/task)`,
          `- Median billed bytes/task: **${sav.medianBilledBytesUnstripped}** (unstripped) -> **${sav.medianBilledBytesStripped}** (stripped)`,
        ]),
  ];
}
