// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";

export interface WriteLedgerEntry {
  readonly seq: number;
  readonly runId: string;
  readonly sampleId: string;
  readonly tenantId: string;
  readonly target: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly tsMs: number;
}

export interface WriteLedgerRecordInput {
  readonly runId?: string;
  readonly sampleId: string;
  readonly tenantId?: string;
  readonly target: string;
  readonly payload?: Record<string, unknown>;
  readonly tsMs?: number;
}

export interface WriteLedgerOptions {
  readonly runId?: string;
  readonly corruptMode?: boolean;
  readonly now?: () => number;
}

export interface LedgerVerificationResult {
  readonly ok: boolean;
  readonly sampleId: string;
  readonly observedCount: number;
  readonly expectedCount: number;
  readonly expectedTarget?: string;
  readonly observedTargets: readonly string[];
  readonly reason?: string;
}

const CORRUPTED_TARGET_PREFIX = "corrupted:";

export function isCorruptEnvEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.BELLJAR_RULER_CORRUPT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function corruptWriteTarget(target: string): string {
  return target.startsWith(CORRUPTED_TARGET_PREFIX) ? target : `${CORRUPTED_TARGET_PREFIX}${target}`;
}

export class WriteLedger {
  readonly runId: string;
  private corruptMode: boolean;
  private readonly now: () => number;
  private readonly entries: WriteLedgerEntry[] = [];
  private readonly bySample = new Map<string, WriteLedgerEntry[]>();

  constructor(options: WriteLedgerOptions = {}) {
    this.runId = options.runId ?? "ruler-run";
    this.corruptMode = options.corruptMode ?? isCorruptEnvEnabled();
    this.now = options.now ?? (() => Date.now());
  }

  isCorruptMode(): boolean {
    return this.corruptMode;
  }

  setCorruptMode(enabled: boolean): void {
    this.corruptMode = enabled;
  }

  record(input: WriteLedgerRecordInput): WriteLedgerEntry {
    const rawTarget = input.target.trim();
    if (rawTarget.length === 0) throw new Error("WriteLedger.record requires a non-empty target");
    const sampleId = input.sampleId.trim();
    if (sampleId.length === 0) throw new Error("WriteLedger.record requires a non-empty sampleId");

    const recordedTarget = this.corruptMode ? corruptWriteTarget(rawTarget) : rawTarget;
    const basePayload = input.payload ? { ...input.payload } : {};
    if (this.corruptMode) {
      basePayload._corrupted = true;
      basePayload._originalTarget = rawTarget;
    }

    const entry: WriteLedgerEntry = {
      seq: this.entries.length + 1,
      runId: input.runId ?? this.runId,
      sampleId,
      tenantId: input.tenantId ?? "default",
      target: recordedTarget,
      payload: Object.freeze(basePayload),
      tsMs: input.tsMs ?? this.now(),
    };

    this.entries.push(entry);
    const bucket = this.bySample.get(sampleId);
    if (bucket) bucket.push(entry);
    else this.bySample.set(sampleId, [entry]);
    return entry;
  }

  verifySample(sampleId: string, expectedCount: number, expectedTarget?: string): LedgerVerificationResult {
    if (!Number.isInteger(expectedCount) || expectedCount < 0) {
      throw new Error(`expectedCount must be a non-negative integer, got ${expectedCount}`);
    }
    const matched = this.bySample.get(sampleId) ?? [];
    const observedCount = matched.length;
    const observedTargets = matched.map((entry) => entry.target);
    const base = { sampleId, observedCount, expectedCount, expectedTarget, observedTargets };

    if (observedCount < expectedCount) {
      return {
        ...base,
        ok: false,
        reason: `missing_write: expected ${expectedCount}, observed ${observedCount}`,
      };
    }
    if (observedCount > expectedCount) {
      return {
        ...base,
        ok: false,
        reason: `duplicate_write: expected ${expectedCount}, observed ${observedCount}`,
      };
    }
    if (expectedTarget !== undefined) {
      const mismatched = matched.find((entry) => entry.target !== expectedTarget);
      if (mismatched) {
        return {
          ...base,
          ok: false,
          reason: `target_mismatch: expected "${expectedTarget}", observed "${mismatched.target}"`,
        };
      }
    }
    const corrupted = matched.find(
      (entry) => entry.target.startsWith(CORRUPTED_TARGET_PREFIX) || entry.payload._corrupted === true,
    );
    if (corrupted) {
      return {
        ...base,
        ok: false,
        reason: `corrupted_write: observed corrupted target "${corrupted.target}"`,
      };
    }
    return { ...base, ok: true };
  }

  getSampleEntries(sampleId: string): readonly WriteLedgerEntry[] {
    return [...(this.bySample.get(sampleId) ?? [])];
  }

  getAllEntries(): readonly WriteLedgerEntry[] {
    return [...this.entries];
  }

  count(): number {
    return this.entries.length;
  }

  toNdjson(): string {
    return this.entries.map((entry) => JSON.stringify(entry)).join("\n");
  }

  digestSha256(): string {
    return createHash("sha256").update(this.toNdjson()).digest("hex");
  }

  clear(): void {
    this.entries.length = 0;
    this.bySample.clear();
  }
}
