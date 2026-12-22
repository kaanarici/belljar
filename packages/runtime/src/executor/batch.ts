import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import type { CdpSessionBridge } from "../cdp-bridge.ts";
import { detectHandoff } from "../handoff-detection.ts";
import type { NetworkCapture } from "../network-capture.ts";
import { resolveHumanizeConfig } from "./humanize.ts";
import * as Idempotency from "./idempotency.ts";
import { runReadOnlyProbe } from "./page-ops.ts";
import { type BatchProgress, executeStep, isInput } from "./step.ts";
import { ActionRefusalError, type ExecutorContext, getStepSnapshotId, getStepTarget } from "./target.ts";
/** Maps every string in plain data, object keys included: a page can put a secret in either. */
export function mapStrings<T>(value: T, fn: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return fn(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [fn(k), walk(item)]));
    }
    return v;
  };
  return walk(value) as T;
}

/** Deep-redacts every string in plain data (receipts, snapshots, exchanges) with the vault's redactor. */
export function redactSecrets<T>(value: T, vault: Contracts.SecretResolver | undefined): T {
  return vault && vault.size > 0 ? mapStrings(value, (text) => vault.redact(text)) : value;
}

interface NetworkReceiptCursor {
  readonly cursor: number;
  readonly hasDirectSlice: boolean;
}

function captureNetworkReceiptCursor(control: Contracts.BrowserControl): NetworkReceiptCursor {
  if (control.networkReceiptCursor && control.sliceNetworkReceipts) {
    return { cursor: control.networkReceiptCursor(), hasDirectSlice: true };
  }
  const dropped = control.egressMeteringStats?.()?.droppedReceipts ?? 0;
  return { cursor: dropped + control.networkReceipts().length, hasDirectSlice: false };
}

function sliceBatchNetworkReceipts(
  control: Contracts.BrowserControl,
  start: NetworkReceiptCursor,
): { receipts: Contracts.NetworkReceipt[]; dropped: number } {
  if (start.hasDirectSlice && control.sliceNetworkReceipts) {
    const { receipts, dropped } = control.sliceNetworkReceipts(start.cursor);
    return { receipts, dropped };
  }
  const all = control.networkReceipts();
  const droppedNow = control.egressMeteringStats?.()?.droppedReceipts ?? 0;
  const total = droppedNow + all.length;
  if (start.cursor < droppedNow) {
    return { receipts: all, dropped: droppedNow - start.cursor };
  }
  if (start.cursor > total) {
    return { receipts: all, dropped: start.cursor - total };
  }
  return { receipts: all.slice(start.cursor - droppedNow), dropped: 0 };
}

function buildActReceiptFromBatch(
  batch: Contracts.BatchActionReceipt,
  step: Contracts.ActionStep,
  options: Contracts.ActOptions,
  idempotencyKey?: string,
): Contracts.ActReceipt {
  const first = batch.steps[0];
  const target = getStepTarget(step);
  const snapshotId = getStepSnapshotId(step, options.snapshotId);
  return {
    actionId: batch.actionId,
    leaseId: batch.leaseId,
    generation: batch.generation,
    op: step.op,
    ...(target !== undefined ? { target } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    durationMs: first?.durationMs ?? batch.totalMs,
    ...(first?.settledMs !== undefined ? { settledMs: first.settledMs } : {}),
    ok: first?.ok ?? false,
    outcome: first?.outcome ?? batch.outcome,
    effect: first?.effect ?? "refused",
    evidence: first?.evidence ?? {},
    ...(first?.rerenderSurvived ? { rerenderSurvived: true } : {}),
    ...(idempotencyKey ? { idempotencyKey, idempotentReplay: false } : {}),
    url: batch.url ?? "",
    title: batch.title,
    ...(first?.value !== undefined ? { value: first.value } : {}),
    ...(first?.error ? { error: first.error } : {}),
    ...(batch.handoff ? { handoff: batch.handoff } : {}),
  };
}

export async function executeBatch(
  control: Contracts.BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  steps: readonly Contracts.ActionStep[],
  options: Contracts.BatchRunOptions = {},
  ctx: ExecutorContext = {},
): Promise<Contracts.BatchActionReceipt> {
  const idempotencyKey = options.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const ledger = Idempotency.resolveIdempotencyLedger(control, ctx);
    const payloadHash = Idempotency.computeActionPayloadHash({
      kind: "batch",
      steps,
      snapshotId: options.snapshotId ?? null,
      stopOnError: options.stopOnError ?? true,
    });
    const firstStep = steps[0];
    const firstTarget = firstStep ? getStepTarget(firstStep) : undefined;
    return Idempotency.runIdempotent({
      ledger,
      key: idempotencyKey,
      kind: "batch",
      payloadHash,
      buildRefusal: (reason, detail) =>
        Idempotency.buildBatchIdempotencyRefusalReceipt(
          control,
          firstStep,
          firstTarget,
          idempotencyKey,
          reason,
          detail,
        ),
      ...(options.throwOnRefusal
        ? {
            onLedgerFull: (detail: string): never => {
              throw new ActionRefusalError("idempotency_ledger_full", detail);
            },
          }
        : {}),
      run: () => executeBatchCore(control, bridge, capture, steps, options, ctx, idempotencyKey),
    });
  }

  return executeBatchCore(control, bridge, capture, steps, options, ctx);
}

export async function executeBatchCore(
  control: Contracts.BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  steps: readonly Contracts.ActionStep[],
  options: Contracts.BatchRunOptions = {},
  ctx: ExecutorContext = {},
  idempotencyKey?: string,
): Promise<Contracts.BatchActionReceipt> {
  const actionId = randomUUID();
  const startedAtMs = Date.now();
  const batchStartPerf = performance.now();
  const settleEnabled = options.settle ?? true;

  const stopOnError = options.stopOnError ?? true;
  const humanize = resolveHumanizeConfig(ctx.humanize, options.humanize);
  const env = { control, bridge, capture, options, ctx, humanize };

  await capture.ensureNetworkEnabled();
  const netStart = captureNetworkReceiptCursor(control);
  const apiStartIdx = capture.getExchangeCount();
  const stepReceipts: Contracts.StepReceipt[] = [];
  let extracted: Record<string, unknown> | undefined;
  const progress: BatchProgress = { outcome: "ok", lastHttpStatus: undefined, settledMeta: undefined };
  let failureDetail: string | undefined;
  for (const [index, step] of steps.entries()) {
    progress.settledMeta = undefined;
    if (options.signal?.aborted) {
      if (progress.outcome === "ok") progress.outcome = "action_failed";
      failureDetail = "action_aborted";
      break;
    }
    const receipt = await executeStep(env, progress, step, index, index === steps.length - 1);
    if (!receipt.url && (steps.length > 1 || ctx.onBatchStep !== undefined)) {
      const loc = await runReadOnlyProbe<{ url: string; title: string }>(control, bridge, {
        kind: "page_location",
      }).catch(() => ({ url: "", title: "" }));
      if (loc.url) {
        receipt.url = loc.url;
        progress.settledMeta ??= loc;
      }
    }
    stepReceipts.push(receipt);
    if (ctx.onBatchStep) {
      await capture.flushPendingBodies(100);
      await ctx.onBatchStep(step, redactSecrets(receipt, ctx.secretVault), index);
    }
    if (receipt.ok) {
      if (receipt.op === "extract") {
        extracted ??= {};
        extracted[`step_${index}`] = receipt.value;
      }
      continue;
    }
    failureDetail = receipt.error;
    // An uncertain write must stop even if the caller asked to continue on ordinary failures.
    if (receipt.outcome === "action_unknown_after_dispatch") {
      progress.outcome = receipt.outcome;
      break;
    }
    if (progress.outcome === "ok") progress.outcome = "action_failed";
    if (stopOnError) break;
  }
  let { outcome, lastHttpStatus, settledMeta } = progress;
  await capture.flushPendingBodies(300);

  if (settleEnabled && steps.some(isInput)) {
    await capture.disableNetworkIfIdle();
  }

  const pageMeta =
    settledMeta ??
    (await runReadOnlyProbe<{ url: string; title: string }>(control, bridge, {
      kind: "page_location",
    }).catch(() => ({ url: "", title: "" })));

  const liveMainStatus = control.getLastMainDocumentStatus?.() ?? bridge?.getLastMainDocumentStatus?.();
  if (liveMainStatus !== undefined) {
    lastHttpStatus = liveMainStatus;
  }

  let handoff: Contracts.HandoffDetection | undefined;
  if (options.checkHandoff) {
    handoff = await detectHandoff(control, lastHttpStatus, bridge);
    if (handoff.needed && handoff.outcome && outcome === "ok") {
      outcome = handoff.outcome;
    }
  }

  const totalMs = Math.max(1, Math.round(performance.now() - batchStartPerf));
  const { receipts: batchNetworkReceipts, dropped: droppedNetworkReceipts } = sliceBatchNetworkReceipts(
    control,
    netStart,
  );
  const { exchanges: batchApiExchanges, dropped: droppedApiExchanges } =
    capture.getApiExchangesSince(apiStartIdx);
  const evidenceGap =
    droppedNetworkReceipts > 0 || droppedApiExchanges > 0
      ? { droppedNetworkReceipts, droppedApiExchanges }
      : undefined;

  const last = stepReceipts.at(-1);
  const batchOk = outcome === "ok" && stepReceipts.every((s) => s.ok);
  const receipt: Contracts.BatchActionReceipt = {
    actionId,
    leaseId: control.leaseId,
    generation: control.generation,
    verb: "batch",
    ok: batchOk,
    startedAtMs,
    durationMs: totalMs,
    totalMs,
    outcome,
    ...(last?.effect ? { effect: last.effect } : {}),
    ...(last?.evidence ? { evidence: last.evidence } : {}),
    ...(idempotencyKey ? { idempotencyKey, idempotentReplay: false } : {}),
    url: pageMeta.url,
    title: pageMeta.title,
    ...(lastHttpStatus !== undefined ? { httpStatus: lastHttpStatus } : {}),
    ...(failureDetail ? { detail: failureDetail } : {}),
    steps: stepReceipts,
    networkReceipts: batchNetworkReceipts,
    apiExchanges: batchApiExchanges,
    ...(evidenceGap ? { evidenceGap } : {}),
    ...(extracted ? { extracted } : {}),
    ...(handoff ? { handoff } : {}),
  };
  // `redactSecrets` maps strings and plain containers only, so the receipt keeps its shape.
  return redactSecrets(receipt, ctx.secretVault);
}

export async function executeAction(
  control: Contracts.BrowserControl,
  bridge: CdpSessionBridge | null,
  capture: NetworkCapture,
  step: Contracts.ActionStep,
  options: Contracts.ActOptions = {},
  ctx: ExecutorContext = {},
): Promise<Contracts.ActReceipt> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error("action_aborted"), { code: "aborted" });
  }
  const idempotencyKey = options.idempotencyKey?.trim() || undefined;
  if (idempotencyKey) {
    const ledger = Idempotency.resolveIdempotencyLedger(control, ctx);
    const payloadHash = Idempotency.computeActionPayloadHash({
      kind: "act",
      step,
      snapshotId: options.snapshotId ?? null,
    });
    const target = getStepTarget(step);
    const snapshotId = getStepSnapshotId(step, options.snapshotId);
    return Idempotency.runIdempotent({
      ledger,
      key: idempotencyKey,
      kind: "act",
      payloadHash,
      buildRefusal: (reason, detail) =>
        Idempotency.buildActIdempotencyRefusalReceipt(
          control,
          step,
          target,
          snapshotId,
          idempotencyKey,
          reason,
          detail,
        ),
      ...(options.throwOnRefusal
        ? {
            onLedgerFull: (detail: string): never => {
              throw new ActionRefusalError("idempotency_ledger_full", detail);
            },
          }
        : {}),
      run: async () => {
        const innerOptions: Contracts.ActOptions = { ...options };
        delete innerOptions.idempotencyKey;
        const batch = await executeBatchCore(
          control,
          bridge,
          capture,
          [withExpect(step, options.expect)],
          innerOptions,
          ctx,
        );
        return buildActReceiptFromBatch(batch, step, options, idempotencyKey);
      },
    });
  }

  const batch = await executeBatchCore(
    control,
    bridge,
    capture,
    [withExpect(step, options.expect)],
    options,
    ctx,
  );
  return buildActReceiptFromBatch(batch, step, options);
}

/** The step as it runs: an `expect` of the options fills in where the step takes one and has none. */
export function withExpect(
  step: Contracts.ActionStep,
  expect: Contracts.ActOptions["expect"],
): Contracts.ActionStep {
  if (!expect) return step;
  switch (step.op) {
    case "click":
    case "upload":
    case "fill":
    case "type":
    case "press":
    case "select":
      return step.expect ? step : { ...step, expect };
    default:
      return step;
  }
}
