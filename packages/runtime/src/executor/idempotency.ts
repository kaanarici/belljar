import { createHash, randomUUID } from "node:crypto";
import type { ActionStep, ActReceipt, BatchActionReceipt, BrowserControl } from "@belljar/contracts";

export interface IdempotencyLedgerEntry {
  readonly key: string;
  readonly kind: "act" | "batch";
  readonly payloadHash: string;
  status: "in_flight" | "completed";
  promise?: Promise<ActReceipt | BatchActionReceipt>;
  receipt?: ActReceipt | BatchActionReceipt;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      out[key] = canonicalizeValue(v);
    }
  }
  return out;
}

export function computeActionPayloadHash(payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeValue(payload)), "utf8")
    .digest("hex");
}

export class IdempotencyLedger {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, IdempotencyLedgerEntry>();

  constructor(maxEntries = 512) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): IdempotencyLedgerEntry | undefined {
    return this.entries.get(key);
  }

  reserve(
    key: string,
    kind: "act" | "batch",
    payloadHash: string,
    promise: Promise<ActReceipt | BatchActionReceipt>,
  ): IdempotencyLedgerEntry | null {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      let evicted = false;
      for (const [candidateKey, candidate] of this.entries) {
        if (candidate.status === "completed") {
          this.entries.delete(candidateKey);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        return null;
      }
    }
    const entry: IdempotencyLedgerEntry = {
      key,
      kind,
      payloadHash,
      status: "in_flight",
      promise,
    };
    this.entries.set(key, entry);
    return entry;
  }

  complete(
    key: string,
    expectedEntry: IdempotencyLedgerEntry,
    receipt: ActReceipt | BatchActionReceipt,
  ): boolean {
    if (this.entries.get(key) !== expectedEntry) {
      return false;
    }
    expectedEntry.status = "completed";
    expectedEntry.receipt = receipt;
    expectedEntry.promise = undefined;
    return true;
  }

  abort(key: string, expectedEntry: IdempotencyLedgerEntry): void {
    if (this.entries.get(key) === expectedEntry) {
      this.entries.delete(key);
    }
  }
}

const controlIdempotencyLedgers = new WeakMap<BrowserControl, IdempotencyLedger>();

export function resolveIdempotencyLedger(
  control: BrowserControl,
  ctx: { idempotencyLedger?: IdempotencyLedger },
): IdempotencyLedger {
  if (ctx.idempotencyLedger) return ctx.idempotencyLedger;
  let ledger = controlIdempotencyLedgers.get(control);
  if (!ledger) {
    ledger = new IdempotencyLedger();
    controlIdempotencyLedgers.set(control, ledger);
  }
  return ledger;
}

export type IdempotencyRefusalReason = "idempotency_conflict" | "idempotency_ledger_full";

export function buildBatchIdempotencyRefusalReceipt(
  control: BrowserControl,
  firstStep: ActionStep | undefined,
  firstTarget: string | undefined,
  idempotencyKey: string,
  reason: IdempotencyRefusalReason,
  detail: string,
): BatchActionReceipt {
  const now = Date.now();
  return {
    actionId: randomUUID(),
    leaseId: control.leaseId,
    generation: control.generation,
    verb: "batch",
    ok: false,
    startedAtMs: now,
    durationMs: 0,
    totalMs: 0,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    idempotencyKey,
    idempotentReplay: false,
    url: "",
    title: "",
    detail,
    steps: firstStep
      ? [
          {
            index: 0,
            op: firstStep.op,
            ...(firstTarget !== undefined ? { target: firstTarget } : {}),
            durationMs: 0,
            ok: false,
            outcome: "action_failed",
            effect: "refused",
            evidence: { reason },
            error: detail,
          },
        ]
      : [],
    networkReceipts: [],
    apiExchanges: [],
  };
}

export function buildActIdempotencyRefusalReceipt(
  control: BrowserControl,
  step: ActionStep,
  target: string | undefined,
  snapshotId: number | undefined,
  idempotencyKey: string,
  reason: IdempotencyRefusalReason,
  detail: string,
): ActReceipt {
  return {
    actionId: randomUUID(),
    leaseId: control.leaseId,
    generation: control.generation,
    op: step.op,
    ...(target !== undefined ? { target } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    durationMs: 0,
    ok: false,
    outcome: "action_failed",
    effect: "refused",
    evidence: { reason },
    idempotencyKey,
    idempotentReplay: false,
    url: "",
    title: "",
    error: detail,
  };
}

export async function runIdempotent<T extends ActReceipt | BatchActionReceipt>(params: {
  ledger: IdempotencyLedger;
  key: string;
  kind: "act" | "batch";
  payloadHash: string;
  buildRefusal: (reason: IdempotencyRefusalReason, detail: string) => T;
  onLedgerFull?: (detail: string) => never;
  run: () => Promise<T>;
}): Promise<T> {
  const { ledger, key, kind, payloadHash, buildRefusal, onLedgerFull, run } = params;
  const existing = ledger.get(key);
  if (existing) {
    if (existing.kind !== kind || existing.payloadHash !== payloadHash) {
      return buildRefusal(
        "idempotency_conflict",
        `idempotency_conflict: key "${key}" was already used with a different payload`,
      );
    }
    if (existing.status === "completed" && existing.receipt) {
      return { ...(existing.receipt as T), idempotencyKey: key, idempotentReplay: true };
    }
    if (existing.promise) {
      const awaited = (await existing.promise) as T;
      return { ...awaited, idempotencyKey: key, idempotentReplay: true };
    }
  }

  let resolvePending!: (receipt: T) => void;
  let rejectPending!: (error: unknown) => void;
  const pendingPromise = new Promise<T>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  // Prevent unhandled rejection noise if no concurrent waiter attached before rejection.
  pendingPromise.catch(() => {});

  // Persist call ledger entry BEFORE dispatching any mutating input!
  const reserved = ledger.reserve(key, kind, payloadHash, pendingPromise);
  if (!reserved) {
    const detail = `idempotency_ledger_full: all ledger slots are currently in-flight; refusing new key "${key}"`;
    if (onLedgerFull) {
      onLedgerFull(detail);
    }
    return buildRefusal("idempotency_ledger_full", detail);
  }
  try {
    const receipt = await run();
    ledger.complete(key, reserved, receipt);
    resolvePending(receipt);
    return receipt;
  } catch (error) {
    ledger.abort(key, reserved);
    rejectPending(error);
    throw error;
  }
}
