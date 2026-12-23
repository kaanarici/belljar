// SPDX-License-Identifier: Apache-2.0
// Runs a session's operations: those that change the page one at a time, and a repeated key only once. For
// actions the session itself keeps track of keys, or the log of durable actions does, and says what is a repeat.
import type * as Contracts from "@belljar/contracts";
import {
  ActionRefusalError,
  ActionUnknownAfterDispatchError,
  CatalogOpError,
  ControlAuthError,
  canonicalWireJson,
  EgressRefusedError,
  HttpError,
  ignored,
  isDnsFailure,
  LeaseExpiredError,
  PAUSED,
  REFUSAL_WORDS,
  SecretVaultError,
  StaleGenerationError,
  sha256Hex,
  TabError,
  TraceRefusedError,
  UNREVIEWED,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { CdpConnectionClosedError } from "@belljar/engine";
import { AUTOMATION } from "@belljar/engine/internal";
import type { RuntimeSession } from "@belljar/runtime";
import { exceeds } from "./auth.ts";
import { evidenceSince } from "./evidence.ts";
import type { Grant } from "./grants.ts";

const log = ignored("ops");

/** Not begun, and it never will be. */
const calledOff = () =>
  new HttpError(409, "action_cancelled", "cancelled_before_it_began", undefined, { retryable: true });
const isCalledOff = (error: unknown) => error instanceof HttpError && error.code === "action_cancelled";

/** Reasons whose words are ours, with at most the name of a file in them. */
const TOLD: ReadonlySet<string> = new Set(["no_download", "download_canceled"]);

export const leaseOver = () => new HttpError(410, "lease_expired", "lease_ended");

/** The HTTP answer to what a session threw. Its words may hold page contents, so only known reasons are sent. */
export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof CatalogOpError || error instanceof TraceRefusedError) {
    const retryable = error instanceof CatalogOpError && error.retryable;
    const message = error.reason && TOLD.has(error.reason) ? error.message : undefined;
    return new HttpError(error.status, error.code, error.reason, undefined, { retryable, message });
  }
  if (error instanceof StaleGenerationError)
    return new HttpError(409, "stale_generation", "generation_mismatch");
  if (error instanceof LeaseExpiredError)
    return new HttpError(410, "lease_expired", "lease_deadline_expired");
  if (error instanceof CdpConnectionClosedError)
    return new HttpError(410, "lease_expired", "cdp_connection_closed");
  if (error instanceof ControlAuthError) return new HttpError(403, "forbidden", error.reason);
  if (error instanceof ActionUnknownAfterDispatchError)
    return new HttpError(503, "action_unknown_after_dispatch", "action_outcome_uncertain");
  if (error instanceof EgressRefusedError) return new HttpError(403, "egress_refused", error.reason);
  if (error instanceof TabError)
    return error.reason === "tab_not_found"
      ? new HttpError(404, "not_found", error.reason)
      : new HttpError(409, "bad_request", error.reason);
  if (error instanceof SecretVaultError)
    return error.code === "secret_limit_exceeded"
      ? new HttpError(429, "operation_busy", error.code, undefined, { retryable: false })
      : new HttpError(400, "bad_request", error.code);
  // In whole words, as clients in other languages show what they are told.
  if (error instanceof ActionRefusalError && (isDnsFailure(error.reason) || error.reason === "invalid_url"))
    return new HttpError(409, "bad_request", error.detail);
  if (error instanceof ActionRefusalError)
    return new HttpError(409, "bad_request", `action_refused:${error.reason}`, undefined, {
      message: REFUSAL_WORDS[error.reason] ?? [PAUSED, UNREVIEWED].find((words) => words === error.detail),
    });
  return new HttpError(500, "internal_error", "operation_failed");
}

type Ops = {
  readonly [K in Contracts.OpName]: (
    runtime: RuntimeSession,
    args: Contracts.OpMap[K]["args"],
    request: { idempotencyKey?: string; since?: Contracts.EvidenceCursor },
  ) => unknown;
};
const OPS: Ops = {
  snapshot: (runtime, args) => runtime.snapshot(args),
  watch: (runtime, args) => runtime.watchPoll(args),
  goto: (runtime, { url, options }) => runtime.goto(url, options),
  act: (runtime, { step, options }, { idempotencyKey }) => runtime.act(step, { idempotencyKey, ...options }),
  run: (runtime, { steps, options }, { idempotencyKey }) =>
    runtime.run(steps, { idempotencyKey, ...options }),
  exportApiSpec: async (runtime) => {
    const { version, generatedAt, sourceUrl, endpoints, redactedFields } = await runtime.exportApiSpec();
    return { version, generatedAt, sourceUrl, endpoints, redactedFields };
  },
  prepareReceipt: (runtime, args) => runtime.prepareReceiptEvidence(args),
  handoffDetect: (runtime) => runtime.detectHandoff(),
  handoffPause: (runtime, { reason, review }) => runtime.handoff().pause(reason, { review }),
  handoffResume: (runtime, args) => runtime.takeBack(args),
  handoffStop: (runtime) => ({ turn: runtime.writers.stop().turn, state: runtime.handoff().state }),
  handoffCancel: (runtime) => runtime.handoff().cancel(),
  handoffExport: (runtime) => runtime.handoff().exportState(),
  handoffImport: (runtime, { state }) => runtime.handoff().importState(state),
  controlEvaluateIsolated: async (runtime, { expression }) => {
    using _turn = runtime.writers.enter(AUTOMATION);
    return await runtime.control.evaluateIsolated(expression);
  },
  controlWaitForSelector: ({ control }, { selector, timeoutMs }) =>
    control.waitForSelector(selector, timeoutMs),
  controlQueryText: ({ control }, { selector }) => control.queryText(selector),
  controlScreenshot: async ({ control }) => ({
    base64: Buffer.from(await control.screenshot()).toString("base64"),
  }),
  controlPdf: (runtime, args) => runtime.pdf(args),
  waitForDownload: (runtime, { timeoutMs }) => runtime.waitForDownload(timeoutMs),
  controlTrace: (runtime, _args, { since }) => evidenceSince(runtime, since, MAX_TRACE_BYTES),
  tabList: (runtime) => runtime.tabs(),
  tabOpen: (runtime, { url }) => runtime.openTab(url),
  tabSwitch: (runtime, { targetId }) => runtime.switchTab(targetId),
  tabClose: (runtime, { targetId }) => runtime.closeTab(targetId),
  dialogs: (runtime) => runtime.dialogs(),
  setDialogPolicy: (runtime, { policy }) => runtime.setDialogPolicy(policy),
};

const READS: ReadonlySet<Contracts.OpName> = new Set([
  "snapshot",
  "watch",
  "exportApiSpec",
  "prepareReceipt",
  "handoffDetect",
  "handoffExport",
  "controlQueryText",
  "controlWaitForSelector",
  "controlScreenshot",
  "controlPdf",
  "waitForDownload",
  "controlTrace",
  "tabList",
]);
/** These wait for each other. Reads and a reviewer's stop do not. */
const ONE_AT_A_TIME: ReadonlySet<Contracts.OpName> = new Set([
  "goto",
  "snapshot",
  "act",
  "run",
  "handoffPause",
  "handoffResume",
  "handoffCancel",
  "handoffImport",
  "controlEvaluateIsolated",
  "tabOpen",
  "tabSwitch",
  "tabClose",
]);
/** Their replies carry what happened on the network meanwhile. */
const WITH_EVIDENCE: ReadonlySet<Contracts.OpName> = new Set([
  "goto",
  "act",
  "run",
  "tabOpen",
  "tabSwitch",
  "tabClose",
]);
const KNOWS_ITS_KEYS: ReadonlySet<Contracts.OpName> = new Set(["act", "run"]);
const MAX_INLINE_BYTES = 2 * 1024 * 1024;
const MAX_TRACE_BYTES = 6 * 1024 * 1024;
const MAX_KEPT_BYTES = 16 * 1024 * 1024;

function needs({ op, args }: Contracts.OpRequest): Contracts.ControlCapability {
  const steps = op === "act" ? [args.step] : op === "run" ? args.steps : [];
  if (op === "controlEvaluateIsolated" || steps.some((step) => step.op === "eval")) return "full";
  return READS.has(op) ? "read" : "interact";
}

/** A reply with the JSON it is sent as, so a repeated request costs no second encoding. */
export interface OpAnswer {
  readonly reply: Contracts.OpReply;
  readonly json: string;
}

export interface OpCall {
  readonly runtime: RuntimeSession;
  readonly grant: Grant;
  readonly request: Contracts.OpRequest;
  readonly idempotencyKey?: string;
  /** Runs instead of the operation itself; its own records decide about repeats. */
  readonly durable?: () => Promise<unknown>;
  /** Throws once the caller may no longer use the session. */
  readonly recheck: () => void;
  /** Over once nobody waits for the answer. */
  readonly signal?: AbortSignal;
  /** The caller's name for this request, to call it off by. */
  readonly attempt?: string;
}
/** A request is called off right after it was sent, if at all, so older ones may be forgotten. */
const MAX_ATTEMPTS = 4_096;

export class OpLane {
  readonly #kept = new Map<string, { args: string; answer: Promise<OpAnswer>; bytes: number }>();
  readonly #attempts = new Map<string, "begun" | "called off">();
  #waiting = 0;
  #tail: Promise<unknown> = Promise.resolve();
  #seq = 0;
  #isClosed = false;

  close(): void {
    this.#isClosed = true;
    this.#kept.clear();
  }

  #note(attempt: string, state: "begun" | "called off"): void {
    this.#attempts.set(attempt, state);
    const [oldest = ""] = this.#attempts.keys();
    if (this.#attempts.size > MAX_ATTEMPTS) this.#attempts.delete(oldest);
  }
  /** Whether a request had begun. One that had not never will, also when it is still on its way here. */
  callOff(attempt: string): boolean {
    const isBegun = this.#attempts.get(attempt) === "begun";
    if (!isBegun) this.#note(attempt, "called off");
    return isBegun;
  }
  /** The last moment at which it can still be left undone. */
  #begin({ attempt, signal }: OpCall): void {
    if (signal?.aborted || (attempt && this.#attempts.get(attempt) === "called off")) throw calledOff();
    if (attempt) this.#note(attempt, "begun");
  }

  meta(runtime: RuntimeSession): Contracts.SessionMetaDelta {
    const { writers } = runtime;
    const handoff = runtime.handoff();
    const events = handoff.events();
    this.#seq += 1;
    return {
      seq: this.#seq,
      latestSnapshotId: runtime.latestSnapshotId,
      humanInteractionSeq: runtime.humanInteractionSeq,
      handoffState: handoff.state,
      turn: writers.turn,
      writer: writers.interval?.writer.kind,
      recentHandoffEvents: events.length ? events.slice(-16) : undefined,
    };
  }

  async #inLine<T>(work: () => Promise<T>): Promise<T> {
    if (this.#waiting > WIRE_LIMITS.MAX_QUEUED_OPS_PER_LEASE)
      throw new HttpError(429, "operation_busy", "lease_op_queue_full", 250);
    this.#waiting += 1;
    const turn = this.#tail.then(() => {
      if (this.#isClosed) throw leaseOver();
      return work();
    });
    this.#tail = turn.catch(log);
    try {
      return await turn;
    } finally {
      this.#waiting -= 1;
    }
  }

  async #answer(call: OpCall): Promise<OpAnswer> {
    const { runtime, request, idempotencyKey, durable, recheck } = call;
    recheck();
    this.#begin(call);
    let value: unknown;
    try {
      const run = OPS[request.op] as Ops[Contracts.OpName];
      value = await (durable?.() ??
        run(runtime, request.args as never, { idempotencyKey, since: request.since }));
    } catch (error) {
      const refusal = toHttpError(error);
      // A session that is being ended fails in ways of its own: say that it ended instead.
      if (refusal.status === 500) recheck();
      throw refusal;
    }
    recheck();
    const reply = { value: value ?? null, meta: this.meta(runtime) } as Contracts.OpReply;
    const json = JSON.stringify(reply);
    const room = WIRE_LIMITS.MAX_JSON_OUTPUT_BYTES - Buffer.byteLength(json);
    if (room < 0) throw new HttpError(413, "payload_too_large", "operation_result_exceeds_limit");
    if (!request.since || !WITH_EVIDENCE.has(request.op)) return { reply, json };
    const evidence = evidenceSince(runtime, request.since, Math.min(MAX_INLINE_BYTES, room - 16));
    return {
      reply: { ...reply, evidence },
      json: `${json.slice(0, -1)},"evidence":${JSON.stringify(evidence)}}`,
    };
  }

  async dispatch(call: OpCall): Promise<OpAnswer> {
    const { grant, request, idempotencyKey } = call;
    call.recheck();
    const least = needs(request);
    if (exceeds(least, grant.capability)) {
      const who = { retryable: false, principalId: grant.principalId, credentialId: grant.grantId };
      const reason = least === "full" ? "capability_requires_full" : "capability_read_only";
      throw new HttpError(
        403,
        "forbidden",
        grant.capability === "read" ? "capability_read_only" : reason,
        undefined,
        who,
      );
    }
    // A reviewer's no must not wait behind the action it is meant to stop.
    const isNo = request.op === "handoffPause" && request.args.review === false;
    const run = () =>
      ONE_AT_A_TIME.has(request.op) && !isNo ? this.#inLine(() => this.#answer(call)) : this.#answer(call);
    if (!idempotencyKey || KNOWS_ITS_KEYS.has(request.op)) return run();

    const key = JSON.stringify([grant.grantId, request.op, idempotencyKey]);
    const args = sha256Hex(canonicalWireJson(request.args));
    const known = this.#kept.get(key);
    if (known) {
      if (known.args !== args) throw new HttpError(409, "idempotency_conflict", "op_args_mismatch");
      if (call.attempt) this.#note(call.attempt, "begun");
      const answer = await known.answer.catch((error: unknown) => {
        // Whoever came first no longer wants it. This caller does.
        if (isCalledOff(error) && !call.signal?.aborted) return this.dispatch(call);
        throw error;
      });
      call.recheck();
      return answer;
    }
    const entry = { args, answer: run(), bytes: 0 };
    this.#kept.set(key, entry);
    try {
      const answer = await entry.answer;
      entry.bytes = answer.json.length;
      this.#trim();
      return answer;
    } catch (error) {
      this.#kept.delete(key);
      throw error;
    }
  }

  /** Forgets the oldest finished replies once they take too much memory. */
  #trim(): void {
    let total = [...this.#kept.values()].reduce((sum, { bytes }) => sum + bytes, 0);
    for (const [key, { bytes }] of this.#kept) {
      if (total <= MAX_KEPT_BYTES) return;
      if (!bytes) continue;
      this.#kept.delete(key);
      total -= bytes;
    }
  }
}
