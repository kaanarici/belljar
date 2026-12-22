// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { NetworkCapture } from "./network-capture.ts";
import { TraceRecorder } from "./trace.ts";
import type { SignedTrace } from "./trace-format.ts";

export interface SessionTraceOptions {
  traceId?: string;
  redact?: (text: string) => string;
  recordCredentialedGets?: boolean;
}

export interface SessionTraceHandle {
  readonly traceId: string;
  readonly startedAtMs: number;
  /** Local in-process `TraceRecorder`; `undefined` on remote daemon recordings. */
  readonly recorder?: TraceRecorder;
  /** Resolves once a remote daemon has confirmed `POST /traces/start` (undefined for synchronous local handles). */
  readonly ready?: Promise<void>;
  /** Number of HTTP exchanges evicted past the trace cursor before flush. */
  readonly droppedExchanges: number;
  /** Ends recording, captures settled read-only JSON GETs, and signs (ephemeral key when none is given). */
  stop(privateKeyPem?: string): Promise<SignedTrace>;
}

export interface ActiveSessionTraceInfo {
  readonly traceId: string;
  readonly startedAtMs: number;
  readonly droppedExchanges: number;
  readonly recordCredentialedGets: boolean;
}

/**
 * JSON GETs are the only exchanges `compileTrace` can graduate to direct HTTP replay; credentialed ones only
 * when the recording opted in (they replay only with the live session's cookies).
 */
function isReplayableExchange(exchange: Contracts.CapturedApiExchange, credentialed: boolean): boolean {
  return (
    exchange.method.toUpperCase() === "GET" &&
    (credentialed || !exchange.authRequired) &&
    /json/i.test(exchange.contentType)
  );
}

type Tracing = {
  recorder: TraceRecorder;
  startedAtMs: number;
  exchangeCursor: number;
  droppedExchanges: number;
  credentialed: boolean;
  stop: (privateKeyPem?: string) => Promise<SignedTrace>;
};

/** The session's one active trace recording, if any. */
export class SessionTracer {
  #tracing?: Tracing;
  constructor(private readonly capture: NetworkCapture) {}

  get recorder(): TraceRecorder | undefined {
    return this.#tracing?.recorder;
  }

  get active(): ActiveSessionTraceInfo | undefined {
    const t = this.#tracing;
    if (!t) return undefined;
    return {
      traceId: t.recorder.header.traceId,
      startedAtMs: t.startedAtMs,
      droppedExchanges: t.droppedExchanges,
      recordCredentialedGets: t.credentialed,
    };
  }

  stopActive(privateKeyPem?: string): Promise<SignedTrace | null> {
    return this.#tracing ? this.#tracing.stop(privateKeyPem) : Promise.resolve(null);
  }

  start(
    options: SessionTraceOptions,
    base: {
      principalId: string;
      startUrl: string;
      vault?: Contracts.SecretResolver;
      withTurn: <T>(fn: () => Promise<T>) => Promise<T>;
    },
  ): SessionTraceHandle {
    if (this.#tracing) throw new Error("A trace recording is already active on this session");
    const { vault } = base;
    const extra = options.redact;
    const startedAtMs = Date.now();
    const recorder = new TraceRecorder({
      principalId: base.principalId,
      startUrl: base.startUrl,
      ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
      redact: (text) => {
        const vaulted = vault ? vault.redact(text) : text;
        return extra ? extra(vaulted) : vaulted;
      },
    });
    const stop = (privateKeyPem?: string): Promise<SignedTrace> =>
      base.withTurn(async () => {
        if (this.#tracing !== tracing) throw new Error("Trace recording already stopped");
        await this.capture.waitForInFlightApiRequests(2_000);
        this.flush();
        this.#tracing = undefined;
        return recorder.finalize(privateKeyPem);
      });
    const tracing: Tracing = {
      recorder,
      startedAtMs,
      exchangeCursor: this.capture.getExchangeCount(),
      droppedExchanges: 0,
      credentialed: options.recordCredentialedGets === true,
      stop,
    };
    this.#tracing = tracing;
    return {
      traceId: recorder.header.traceId,
      startedAtMs,
      recorder,
      get droppedExchanges(): number {
        return tracing.droppedExchanges;
      },
      stop,
    };
  }

  /** Records exchanges captured since the last call, after the step that caused them. */
  flush(): { recorded: number; dropped: number } {
    const tracing = this.#tracing;
    if (!tracing) return { recorded: 0, dropped: 0 };
    const { exchanges, nextCursor, dropped } = this.capture.getApiExchangesSince(tracing.exchangeCursor);
    tracing.exchangeCursor = nextCursor;
    if (dropped > 0) {
      tracing.droppedExchanges += dropped;
      tracing.recorder.recordGap({ reason: "http_ring_overrun", dropped });
    }
    let recorded = 0;
    for (const exchange of exchanges) {
      if (!isReplayableExchange(exchange, tracing.credentialed)) continue;
      tracing.recorder.recordHttp({ ...exchange, ...(exchange.authRequired ? { credentialed: true } : {}) });
      recorded += 1;
    }
    return { recorded, dropped };
  }

  /** Records one executed step of a `run()` batch using its own captured URL (never a later step's URL). */
  recordBatchStep(
    step: Contracts.ActionStep,
    stepReceipt: Pick<Contracts.StepReceipt, "ok" | "effect" | "evidence" | "url">,
    fallbackUrl: string,
  ): void {
    const recorder = this.#tracing?.recorder;
    if (!recorder) return;
    const url = stepReceipt.url && stepReceipt.url.length > 0 ? stepReceipt.url : fallbackUrl;
    recorder.recordAction(step, {
      effect: stepReceipt.effect ?? (stepReceipt.ok ? "confirmed" : "refused"),
      url,
      evidence: stepReceipt.evidence ?? {},
    });
  }

  /** Returns a per-step hook for `executeBatch` while tracing is active, else `undefined`. */
  batchStepHook(
    getUrl: () => string,
    setUrl: (url: string) => void,
  ):
    | ((
        step: Contracts.ActionStep,
        stepReceipt: Pick<Contracts.StepReceipt, "ok" | "effect" | "evidence" | "url">,
      ) => void)
    | undefined {
    if (!this.#tracing) return undefined;
    return (step, stepReceipt) => {
      if (stepReceipt.url) setUrl(stepReceipt.url);
      this.recordBatchStep(step, stepReceipt, getUrl());
      this.flush();
    };
  }

  /** Records each executed step of a `run()` batch when per-step callbacks were not used. */
  recordBatch(
    steps: readonly Contracts.ActionStep[],
    receipt: Pick<Contracts.BatchActionReceipt, "steps" | "url">,
    fallbackUrl: string,
  ): void {
    const recorder = this.#tracing?.recorder;
    if (!recorder) return;
    const lastIndex = receipt.steps.length - 1;
    for (let i = 0; i < receipt.steps.length; i++) {
      const step = steps[i];
      const stepReceipt = receipt.steps[i];
      if (!step || !stepReceipt) continue;
      const stepUrl =
        stepReceipt.url && stepReceipt.url.length > 0
          ? stepReceipt.url
          : i === lastIndex && receipt.url && receipt.url.length > 0
            ? receipt.url
            : i === lastIndex
              ? fallbackUrl
              : "";
      this.recordBatchStep(step, { ...stepReceipt, url: stepUrl }, "");
    }
  }

  assertOff(op: string): void {
    if (this.#tracing) throw new Error(`${op}() is not recorded into traces; stop the trace recording first`);
  }
}
