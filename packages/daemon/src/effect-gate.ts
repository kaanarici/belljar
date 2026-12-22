// SPDX-License-Identifier: Apache-2.0
// A keyed action on a named run stream: prepare durably before the first input, recheck authority and target,
// confirm only on destination evidence, and hold every possible send that has no confirmation.
import { createHash } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { canonicalWireJson } from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import {
  type AppendContext,
  EffectStore,
  EffectStoreError,
  type EffectStream,
  envSyncTrace,
  type StepView,
} from "./effect-store.ts";
import { DaemonHttpError } from "./op-errors.ts";

export const EFFECT_RUN_HEADER = "x-belljar-effect-run";
const DURABLE_OPS = new Set<Contracts.ActionStep["op"]>([
  "click",
  "fill",
  "type",
  "press",
  "select",
  "upload",
]);

/** Only the local filesystem backend with a passing barrier is qualified; anything else refuses durable mode. */
export function openEffectStore(root: string): EffectStore {
  const backend = process.env.BELLJAR_EFFECT_STORE?.trim() || "local";
  if (backend !== "local") {
    throw new EffectStoreError("backend_unqualified", `effect store backend "${backend}" is not qualified`);
  }
  const trace = envSyncTrace();
  return new EffectStore({ root, ...(trace ? { trace } : {}) });
}

function failpoint(name: string): void {
  if ((process.env.BELLJAR_TEST_FAILPOINTS ?? "").split(",").includes(name))
    process.kill(process.pid, "SIGKILL");
}

const stepExpect = (step: Contracts.ActionStep) => ("expect" in step ? step.expect : undefined);

/** Digest of what the effect means: the step and its postcondition, never per-session cursors or timing. */
function durableArgDigest(step: Contracts.ActionStep, options: Contracts.ActOptions | undefined): string {
  const { snapshotId: _snapshotId, ...stable } = step as Contracts.ActionStep & { snapshotId?: number };
  return createHash("sha256")
    .update(canonicalWireJson({ step: stable, expect: options?.expect ?? null }))
    .digest("hex");
}

const hasControlChar = (s: string) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c === "\u007f");
/**
 * The one naming rule for durable runs and keys, shared by the act path and `/v1/effects`, so every key
 * an act accepts can be read and settled. Store paths hash the full tuple, so any other character is safe.
 */
export function assertEffectNames(run: string, key: string | undefined): void {
  const bad = (s: string, max: number) => s.length === 0 || s.length > max || hasControlChar(s);
  if (bad(run, 96)) throw new DaemonHttpError(400, "invalid_argument", "bad_effect_run");
  if (key !== undefined && bad(key, 256))
    throw new DaemonHttpError(400, "invalid_argument", "bad_effect_key");
}

const conflict = (reason: string) => new DaemonHttpError(409, "idempotency_conflict", reason);
const held = (reason: string) => new DaemonHttpError(409, "action_unknown_after_dispatch", reason);

/** Decides a key against its stream; returns the stored receipt, "fresh" or throws. */
function decide(
  steps: ReadonlyMap<string, StepView>,
  pendingKey: string | undefined,
  key: string,
  arg: string,
): { replay: Contracts.ActReceipt } | "fresh" {
  const existing = steps.get(key);
  if (existing && existing.arg !== arg) throw conflict("effect_key_reused_with_changed_inputs");
  if (existing?.state === "confirmed") {
    return {
      replay: { ...(existing.receipt as Contracts.ActReceipt), idempotencyKey: key, idempotentReplay: true },
    };
  }
  if (existing?.state === "pending") throw held("effect_pending:needs_settlement");
  if (existing?.state === "settled")
    throw conflict(`effect_settled:${existing.applied ? "applied" : "not_applied"}`);
  // One pending step per stream: a successor inherits the uncertainty and takes no new prepare.
  if (pendingKey !== undefined && pendingKey !== key) {
    throw new DaemonHttpError(409, "operation_busy", `effect_stream_blocked:${pendingKey}`);
  }
  return "fresh";
}

function compactReceipt(r: Contracts.ActReceipt): Contracts.ActReceipt {
  return {
    actionId: r.actionId,
    leaseId: r.leaseId,
    generation: r.generation,
    op: r.op,
    ...(r.target !== undefined ? { target: r.target } : {}),
    durationMs: r.durationMs,
    ...(r.settledMs !== undefined ? { settledMs: r.settledMs } : {}),
    ok: r.ok,
    outcome: r.outcome,
    effect: r.effect,
    evidence: r.evidence,
    url: r.url.slice(0, 2048),
    title: r.title.slice(0, 256),
    ...(r.error ? { error: r.error.slice(0, 512) } : {}),
  };
}

const storeError = (error: unknown) =>
  error instanceof DaemonHttpError
    ? error
    : new DaemonHttpError(
        503,
        "service_unavailable",
        `effect_prepare_failed:${error instanceof EffectStoreError ? error.code : "storage_unavailable"}`,
        undefined,
        { retryable: error instanceof EffectStoreError && error.code !== "backend_unqualified" },
      );

export interface DurableActParams {
  store: () => EffectStore;
  project: string;
  run: string;
  key: string;
  step: Contracts.ActionStep;
  options: Contracts.ActOptions | undefined;
  runtime: RuntimeSession;
  assertAuthorized: () => void;
  writer: AppendContext;
}

interface InFlight {
  arg: string;
  deliveries: number;
  promise: Promise<Contracts.ActReceipt>;
  /** Held from just before prepare until the act returns, so a settle cannot close a step still executing. */
  release?: () => void;
}
const inFlight = new Map<string, InFlight>();
/** Deliveries of a key already in flight in this process: a transport resend, counted and never re-run. */
export const durableCounters = { duplicateDeliveries: 0 };

export function runDurableAct(p: DurableActParams): Promise<Contracts.ActReceipt> {
  assertEffectNames(p.run, p.key);
  if (!DURABLE_OPS.has(p.step.op)) {
    throw new DaemonHttpError(400, "invalid_argument", `durable_op_unsupported:${p.step.op}`);
  }
  const expect = p.options?.expect ?? stepExpect(p.step);
  if (expect?.textContains === undefined && expect?.urlContains === undefined) {
    // A 2xx alone never confirms; confirmation must bind to what the destination rendered.
    throw new DaemonHttpError(400, "invalid_argument", "durable_requires_destination_expect");
  }
  let stream: EffectStream;
  try {
    stream = p.store().stream(p.project, p.run);
  } catch (error) {
    throw storeError(error);
  }
  const arg = durableArgDigest(p.step, p.options);
  const id = `${stream.dir}\0${p.key}`;
  const live = inFlight.get(id);
  if (live) {
    if (live.arg !== arg) throw conflict("effect_key_reused_with_changed_inputs");
    live.deliveries += 1;
    durableCounters.duplicateDeliveries += 1;
    return live.promise;
  }
  const entry: InFlight = { arg, deliveries: 1, promise: Promise.resolve(undefined as never) };
  entry.promise = execute(p, stream, arg, entry).finally(() => {
    entry.release?.();
    inFlight.delete(id);
  });
  inFlight.set(id, entry);
  return entry.promise;
}

type GateState = "not_reached" | "refused" | "prepare_failed" | "prepared" | "aborted" | "abort_uncertain";

async function execute(
  p: DurableActParams,
  stream: EffectStream,
  arg: string,
  entry: InFlight,
): Promise<Contracts.ActReceipt> {
  const { key } = p;
  let first: ReturnType<typeof decide>;
  try {
    const steps = stream.refresh();
    first = decide(steps, stream.pending()?.key, key, arg);
  } catch (error) {
    throw storeError(error);
  }
  if (first !== "fresh") {
    p.assertAuthorized();
    return first.replay;
  }

  const gate: { state: GateState; failure?: unknown } = { state: "not_reached" };
  /** Records that a prepared step never reached the page, so it can be sent again without settling by hand. */
  const abort = async (reason: string) => {
    try {
      await stream.append(
        p.writer,
        (steps) => {
          if (steps.get(key)?.state !== "pending") throw new EffectStoreError("invalid_transition", key);
          return { kind: "aborted_before_dispatch", ref: { key } };
        },
        { reason: reason.slice(0, 300) },
      );
      gate.state = "aborted";
    } catch {
      gate.state = "abort_uncertain";
    }
  };
  const beforeEffect = async ({
    checkInterference,
    recheckTarget,
  }: {
    checkInterference: () => void;
    recheckTarget?: () => Promise<void>;
  }) => {
    if (gate.state !== "not_reached") return;
    try {
      entry.release = stream.tryClaimInFlight();
      if (!entry.release) throw new DaemonHttpError(409, "operation_busy", "effect_stream_in_flight");
      await stream.append(
        p.writer,
        (steps) => {
          const again = decide(steps, stream.pending()?.key, key, arg);
          if (again !== "fresh") throw conflict("effect_raced");
          return {
            kind: "prepare",
            prepare: { key, arg, delegation: { owner: p.writer.writer, inc: p.writer.inc } },
          };
        },
        { op: p.step.op, preparedAtMs: Date.now() },
      );
    } catch (error) {
      gate.state = error instanceof DaemonHttpError ? "refused" : "prepare_failed";
      gate.failure = error;
      throw error;
    }
    gate.state = "prepared";
    try {
      p.assertAuthorized();
      checkInterference();
      await recheckTarget?.();
    } catch (error) {
      await abort(error instanceof Error ? error.message : String(error));
      throw error;
    }
    failpoint("after_prepare");
  };

  const { idempotencyKey: _ignored, ...options } = p.options ?? {};
  let receipt: Contracts.ActReceipt;
  try {
    receipt = await p.runtime.act(p.step, { ...options, throwOnRefusal: false }, { beforeEffect });
  } catch (error) {
    // Once prepared, any failure may follow a send: the step stays pending and the caller is told so.
    if (gate.state === "prepared") throw held(`effect_pending:${(error as Error).name ?? "error"}`);
    throw error;
  }

  if (gate.state === "prepared" && receipt.effect === "refused" && receipt.evidence.notSent) {
    await abort(receipt.error ?? "the page never received the input");
  }
  switch (gate.state) {
    case "not_reached":
      if (receipt.effect !== "refused")
        throw new DaemonHttpError(500, "internal_error", "durable_gate_bypassed");
      return receipt;
    case "refused":
      throw gate.failure;
    case "prepare_failed":
      throw storeError(gate.failure);
    case "aborted":
      p.assertAuthorized();
      return receipt;
    case "abort_uncertain":
      throw held("effect_pending:abort_not_durable");
  }
  if (!(receipt.ok && receipt.effect === "confirmed")) {
    throw held(`effect_unconfirmed:${receipt.effect}:${receipt.evidence.reason ?? receipt.outcome}`);
  }
  const stored = { ...compactReceipt(receipt), idempotencyKey: key, idempotentReplay: false };
  try {
    await stream.append(
      p.writer,
      (steps) => {
        if (steps.get(key)?.state !== "pending") throw new EffectStoreError("invalid_transition", key);
        return {
          kind: "confirm",
          confirm: { key, outcome: createHash("sha256").update(JSON.stringify(stored)).digest("hex") },
        };
      },
      { receipt: stored, deliveries: entry.deliveries },
    );
  } catch (error) {
    const code = error instanceof EffectStoreError ? error.code : "storage_unavailable";
    throw held(`effect_pending:confirm_not_durable:${code}`);
  }
  failpoint("before_reply");
  return { ...receipt, idempotencyKey: key, idempotentReplay: false };
}

/** Explicit reconciliation of one pending step, by a person or tool that checked the destination. */
export function settleEffect(
  store: EffectStore,
  project: string,
  run: string,
  key: string,
  applied: boolean,
  proof: string,
  writer: AppendContext,
): Promise<StepView> {
  const stream = store.stream(project, run);
  return stream.append(
    writer,
    (steps) => {
      const s = steps.get(key);
      if (s?.state !== "pending")
        throw new EffectStoreError("invalid_transition", `${key} is ${s?.state ?? "absent"}`);
      // The act that prepared this step may still click; settling now would let the next key send again.
      if (stream.isInFlight()) throw new EffectStoreError("invalid_transition", `${key} is still in flight`);
      return { kind: "settle", settle: { key, applied } };
    },
    { proof: proof.slice(0, 2000), settledAtMs: Date.now() },
  );
}

export function readEffect(store: EffectStore, project: string, run: string, key?: string) {
  const stream = store.stream(project, run);
  const steps = stream.refresh();
  return {
    run,
    tip: stream.tip,
    inFlight: stream.tip > 0 && stream.isInFlight(),
    steps: key === undefined ? [...steps.values()] : [steps.get(key)].filter(Boolean),
  };
}
