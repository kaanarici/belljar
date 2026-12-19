// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { SuiteCdpClient } from "../../bench/arch-suite/src/cdp-client.ts";

export type ArmMode = "prepare-dispatch" | "terminal-only";
export type CutBoundary = "none" | "before_send" | "after_send" | "before_ack";
export type StepState = "prepared" | "confirmed" | "needs_settlement" | "settled";

export interface StepRecord {
  readonly seq: number;
  readonly key: string;
  readonly argsDigest: string;
  readonly fence: string;
  readonly target: string;
  readonly state: StepState;
  readonly effectKey?: string;
  readonly receiptId?: string;
  readonly destinationApplied?: boolean;
  readonly proof?: string;
  readonly reason?: string;
  readonly ts: number;
}

interface HeadManifest {
  readonly version: 1;
  readonly seq: number;
  readonly records: Record<string, StepRecord>;
}

export interface StepRequest {
  readonly key: string;
  readonly argsDigest: string;
  readonly fence: string;
  readonly target: string;
  readonly sid: string;
  readonly stepNo: number;
  readonly nonce: string;
  readonly note: string;
  readonly mode: string;
  readonly expectedEffectKey: string;
  readonly cdpUrl: string;
  readonly origin: string;
  readonly verifyTimeoutMs?: number;
}

export type StepOutcomeKind =
  | "confirmed"
  | "needs_settlement"
  | "settled"
  | "key_conflict"
  | "storage_unavailable"
  | "dispatch_failed";

export interface StepTiming {
  readonly prepareMs: number;
  readonly dispatchVerifyMs: number;
  readonly commitMs: number;
  readonly nonPageMs: number;
  readonly totalMs: number;
}

export interface StepResult {
  readonly outcome: StepOutcomeKind;
  readonly cached: boolean;
  readonly dispatched: boolean;
  readonly retryable: boolean;
  readonly receipt?: StepRecord;
  readonly error?: string;
  readonly timing: StepTiming;
}

export function computeArgsDigest(fields: {
  readonly sid: string;
  readonly stepNo: number;
  readonly nonce: string;
  readonly note: string;
  readonly mode: string;
  readonly target: string;
}): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 24);
}

function errMsg(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

function fsyncDirectory(dirPath: string): void {
  const dfd = openSync(dirPath, "r");
  try {
    fsyncSync(dfd);
  } finally {
    closeSync(dfd);
  }
}

/**
 * Local single-linearization-point durable journal (Invariant I4):
 * append audit record to journal.jsonl (write + fsync), then publish head.json
 * atomically (temp file + fsync + rename + directory fsync).
 * head.json is the single linearization point: any record not yet linked by head.json
 * is uncommitted (so ENOSPC during head publication never leaks an uncommitted state).
 */
export class DurableEffectJournal {
  private readonly dir: string;
  private readonly logPath: string;
  private readonly headPath: string;
  private seq = 0;
  private readonly records = new Map<string, StepRecord>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.logPath = join(dir, "journal.jsonl");
    this.headPath = join(dir, "head.json");
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    this.seq = 0;
    this.records.clear();

    if (!existsSync(this.headPath)) {
      return;
    }
    const raw = readFileSync(this.headPath, "utf8");
    const parsed = JSON.parse(raw) as HeadManifest;
    if (parsed && parsed.version === 1 && typeof parsed.seq === "number" && parsed.records) {
      this.seq = parsed.seq;
      for (const [k, rec] of Object.entries(parsed.records)) {
        this.records.set(k, rec);
      }
    }
  }

  get(key: string): StepRecord | undefined {
    return this.records.get(key);
  }

  allRecords(): StepRecord[] {
    return [...this.records.values()];
  }

  append(input: Omit<StepRecord, "seq" | "ts">): StepRecord {
    const nextSeq = this.seq + 1;
    const record: StepRecord = {
      ...input,
      seq: nextSeq,
      ts: Date.now(),
    };

    const line = `${JSON.stringify(record)}\n`;
    const logFd = openSync(this.logPath, "a", 0o600);
    try {
      const buf = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buf.byteLength) {
        offset += writeSync(logFd, buf, offset, buf.byteLength - offset);
      }
      fsyncSync(logFd);
    } finally {
      closeSync(logFd);
    }

    const nextMap: Record<string, StepRecord> = {};
    for (const [k, v] of this.records.entries()) {
      nextMap[k] = v;
    }
    nextMap[record.key] = record;

    const manifest: HeadManifest = {
      version: 1,
      seq: nextSeq,
      records: nextMap,
    };
    const tmpPath = join(this.dir, `head.${process.pid}.${nextSeq}.tmp`);
    const headFd = openSync(tmpPath, "w", 0o600);
    try {
      const headBuf = Buffer.from(JSON.stringify(manifest), "utf8");
      let offset = 0;
      while (offset < headBuf.byteLength) {
        offset += writeSync(headFd, headBuf, offset, headBuf.byteLength - offset);
      }
      fsyncSync(headFd);
    } catch (err) {
      closeSync(headFd);
      rmSync(tmpPath, { force: true });
      throw err;
    }
    closeSync(headFd);
    renameSync(tmpPath, this.headPath);
    fsyncDirectory(this.dir);

    this.seq = nextSeq;
    this.records.set(record.key, record);
    return record;
  }

  settle(key: string, destinationApplied: boolean, proof: string): StepRecord {
    const existing = this.records.get(key);
    if (!existing) {
      throw new Error(`cannot settle unknown key: ${key}`);
    }
    if (existing.state !== "prepared" && existing.state !== "needs_settlement") {
      return existing;
    }
    return this.append({
      key: existing.key,
      argsDigest: existing.argsDigest,
      fence: existing.fence,
      target: existing.target,
      state: "settled",
      ...(existing.effectKey ? { effectKey: existing.effectKey } : {}),
      destinationApplied,
      proof,
      reason: destinationApplied ? "reconciled_applied" : "reconciled_not_applied",
    });
  }
}

export async function dispatchClickAndVerify(
  cdp: SuiteCdpClient,
  step: StepRequest,
): Promise<{ verified: boolean; observedStatus: string }> {
  const box = await cdp.evaluate<{ x: number; y: number }>(
    `(() => {
      const inp = document.getElementById("note-input");
      const sel = document.getElementById("mode-select");
      const btn = document.getElementById("commit-btn");
      if (!inp || !sel || !btn) throw new Error("flow controls missing");
      inp.value = ${JSON.stringify(step.note)};
      sel.value = ${JSON.stringify(step.mode)};
      btn.dataset.step = ${JSON.stringify(String(step.stepNo))};
      btn.dataset.nonce = ${JSON.stringify(step.nonce)};
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`,
    false,
    10_000,
  );

  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1,
  });

  const timeoutMs = step.verifyTimeoutMs ?? 4_000;
  const result = await cdp.evaluate<{ verified: boolean; observedStatus: string }>(
    `new Promise((resolve) => {
      const target = ${JSON.stringify(`ok:${step.expectedEffectKey}:`)};
      const el = document.getElementById("last-status");
      const deadline = Date.now() + ${timeoutMs};
      const poll = () => {
        const text = (el && el.textContent) || "";
        if (text.startsWith(target)) {
          resolve({ verified: true, observedStatus: text });
          return;
        }
        if (text.startsWith("err:") && text.includes(${JSON.stringify(step.nonce)})) {
          resolve({ verified: false, observedStatus: text });
          return;
        }
        if (Date.now() > deadline) {
          resolve({ verified: false, observedStatus: text });
          return;
        }
        setTimeout(poll, 5);
      };
      poll();
    })`,
    true,
    timeoutMs + 2_000,
  );
  return result;
}

export interface ExecuteStepOptions {
  readonly cdp?: SuiteCdpClient;
  readonly cutAt?: CutBoundary;
  readonly onCutReady?: (boundary: Exclude<CutBoundary, "none">) => Promise<void>;
}

/**
 * Executes one write step under either:
 * - prepare-dispatch (Arm A): durable prepared record BEFORE dispatch; any prepared record
 *   without a terminal receipt is held in needs_settlement and NEVER automatically retried.
 * - terminal-only (Arm B, negative control): writes a durable receipt only AFTER verification;
 *   crashes before commit leave no record, so recovery cannot tell before_send from after_send.
 */
export async function executeStep(
  arm: ArmMode,
  journal: DurableEffectJournal,
  step: StepRequest,
  opts: ExecuteStepOptions = {},
): Promise<StepResult> {
  const tStart = performance.now();
  let prepareMs = 0;
  let dispatchVerifyMs = 0;
  let commitMs = 0;

  const existing = journal.get(step.key);
  if (existing) {
    if (existing.argsDigest !== step.argsDigest) {
      const totalMs = performance.now() - tStart;
      return {
        outcome: "key_conflict",
        cached: true,
        dispatched: false,
        retryable: false,
        receipt: existing,
        error: `idempotency key ${step.key} already bound to different argsDigest`,
        timing: { prepareMs: 0, dispatchVerifyMs: 0, commitMs: 0, nonPageMs: totalMs, totalMs },
      };
    }
    if (existing.state === "confirmed") {
      const totalMs = performance.now() - tStart;
      return {
        outcome: "confirmed",
        cached: true,
        dispatched: false,
        retryable: false,
        receipt: existing,
        timing: { prepareMs: 0, dispatchVerifyMs: 0, commitMs: 0, nonPageMs: totalMs, totalMs },
      };
    }
    if (existing.state === "settled") {
      const totalMs = performance.now() - tStart;
      return {
        outcome: "settled",
        cached: true,
        dispatched: false,
        retryable: false,
        receipt: existing,
        timing: { prepareMs: 0, dispatchVerifyMs: 0, commitMs: 0, nonPageMs: totalMs, totalMs },
      };
    }
    // prepared or needs_settlement -> Invariant I3: ambiguous write, NEVER auto-retry.
    let heldRecord = existing;
    if (existing.state === "prepared") {
      const tHold = performance.now();
      try {
        heldRecord = journal.append({
          key: existing.key,
          argsDigest: existing.argsDigest,
          fence: existing.fence,
          target: existing.target,
          state: "needs_settlement",
          reason: "ambiguous_prepared_without_terminal_receipt",
        });
      } catch {
        // Even if storage cannot append the needs_settlement marker, never dispatch!
      }
      commitMs += performance.now() - tHold;
    }
    const totalMs = performance.now() - tStart;
    return {
      outcome: "needs_settlement",
      cached: true,
      dispatched: false,
      retryable: false,
      receipt: heldRecord,
      error: "ambiguous prepared write held for operator or destination proof",
      timing: {
        prepareMs,
        dispatchVerifyMs: 0,
        commitMs,
        nonPageMs: prepareMs + commitMs,
        totalMs,
      },
    };
  }

  // Step 1: Durable prepare (Arm A only). Fails closed BEFORE dispatch on ENOSPC/storage error.
  if (arm === "prepare-dispatch") {
    const tPrep = performance.now();
    try {
      journal.append({
        key: step.key,
        argsDigest: step.argsDigest,
        fence: step.fence,
        target: step.target,
        state: "prepared",
      });
    } catch (err) {
      prepareMs = performance.now() - tPrep;
      const totalMs = performance.now() - tStart;
      return {
        outcome: "storage_unavailable",
        cached: false,
        dispatched: false,
        retryable: true,
        error: `prepare failed before dispatch: ${errMsg(err)}`,
        timing: { prepareMs, dispatchVerifyMs: 0, commitMs: 0, nonPageMs: prepareMs, totalMs },
      };
    }
    prepareMs = performance.now() - tPrep;
  }

  // Cut boundary 1: after prepare (Arm A) / admission (Arm B), before sending to Chrome/origin.
  if (opts.cutAt === "before_send" && opts.onCutReady) {
    await opts.onCutReady("before_send");
  }

  // Step 2: Dispatch click via real Chrome CDP and wait for exact positive DOM confirmation.
  let localCdp: SuiteCdpClient | undefined;
  const tDisp = performance.now();
  let verified = false;
  let observedStatus = "";
  let dispatchErr: string | undefined;

  try {
    const cdp = opts.cdp ?? (await SuiteCdpClient.connect(step.cdpUrl, undefined, 10_000));
    if (!opts.cdp) {
      localCdp = cdp;
      await cdp.attachPrimaryPage(10_000);
    }
    const res = await dispatchClickAndVerify(cdp, step);
    verified = res.verified;
    observedStatus = res.observedStatus;
  } catch (err) {
    dispatchErr = errMsg(err);
  } finally {
    localCdp?.close();
  }
  dispatchVerifyMs = performance.now() - tDisp;

  if (!verified) {
    const reason = dispatchErr
      ? `dispatch_error: ${dispatchErr}`
      : `unconfirmed_effect: observed=${observedStatus || "empty"}`;
    if (arm === "prepare-dispatch") {
      const tHold = performance.now();
      let heldRecord = journal.get(step.key);
      try {
        heldRecord = journal.append({
          key: step.key,
          argsDigest: step.argsDigest,
          fence: step.fence,
          target: step.target,
          state: "needs_settlement",
          reason,
        });
      } catch {
        // Keep prepared record on disk; still never confirm or auto-retry.
      }
      commitMs = performance.now() - tHold;
      const totalMs = performance.now() - tStart;
      return {
        outcome: "needs_settlement",
        cached: false,
        dispatched: true,
        retryable: false,
        ...(heldRecord ? { receipt: heldRecord } : {}),
        error: reason,
        timing: {
          prepareMs,
          dispatchVerifyMs,
          commitMs,
          nonPageMs: prepareMs + commitMs,
          totalMs,
        },
      };
    }

    // Arm B (terminal-only): no durable prepare record written on failure/crash.
    const totalMs = performance.now() - tStart;
    return {
      outcome: "dispatch_failed",
      cached: false,
      dispatched: true,
      retryable: true,
      error: reason,
      timing: { prepareMs: 0, dispatchVerifyMs, commitMs: 0, nonPageMs: 0, totalMs },
    };
  }

  // Step 3: Commit durable confirmed receipt.
  const tCommit = performance.now();
  let receipt: StepRecord;
  try {
    receipt = journal.append({
      key: step.key,
      argsDigest: step.argsDigest,
      fence: step.fence,
      target: step.target,
      state: "confirmed",
      effectKey: step.expectedEffectKey,
      receiptId: `rcpt-${randomUUID().slice(0, 12)}`,
    });
  } catch (err) {
    commitMs = performance.now() - tCommit;
    const totalMs = performance.now() - tStart;
    // Storage failed during commit (e.g. ENOSPC after dispatch): NEVER emit a false confirmation.
    const held = journal.get(step.key);
    return {
      outcome: arm === "prepare-dispatch" ? "needs_settlement" : "storage_unavailable",
      cached: false,
      dispatched: true,
      retryable: arm !== "prepare-dispatch",
      ...(held ? { receipt: held } : {}),
      error: `commit failed after dispatch: ${errMsg(err)}`,
      timing: {
        prepareMs,
        dispatchVerifyMs,
        commitMs,
        nonPageMs: prepareMs + commitMs,
        totalMs,
      },
    };
  }
  commitMs = performance.now() - tCommit;

  // Cut boundary 3: after durable terminal receipt is on disk, before acknowledgement returns to caller.
  if (opts.cutAt === "before_ack" && opts.onCutReady) {
    await opts.onCutReady("before_ack");
  }

  const totalMs = performance.now() - tStart;
  return {
    outcome: "confirmed",
    cached: false,
    dispatched: true,
    retryable: false,
    receipt,
    timing: {
      prepareMs,
      dispatchVerifyMs,
      commitMs,
      nonPageMs: prepareMs + commitMs,
      totalMs,
    },
  };
}

interface WorkerPayload {
  readonly arm: ArmMode;
  readonly journalDir: string;
  readonly cutAt: CutBoundary;
  readonly step: StepRequest;
}

async function runWorkerMain(): Promise<void> {
  const rawArg = process.argv[3];
  if (!rawArg) {
    process.stderr.write("missing worker JSON payload\n");
    process.exit(2);
  }
  const payload = JSON.parse(Buffer.from(rawArg, "base64").toString("utf8")) as WorkerPayload;
  const journal = new DurableEffectJournal(payload.journalDir);

  const result = await executeStep(payload.arm, journal, payload.step, {
    cutAt: payload.cutAt,
    onCutReady: async (boundary) => {
      process.stdout.write(`${JSON.stringify({ event: "CUT_READY", boundary })}\n`);
      // Stay parked until the parent harness delivers SIGKILL.
      await Bun.sleep(60_000);
    },
  });

  process.stdout.write(`${JSON.stringify({ event: "RESULT", result })}\n`);
}

if (import.meta.main && process.argv[2] === "--worker") {
  runWorkerMain().catch((err) => {
    process.stderr.write(`worker fatal: ${errMsg(err)}\n`);
    process.exit(1);
  });
}
