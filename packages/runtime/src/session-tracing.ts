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
  readonly recorder: TraceRecorder;
  /** Number of HTTP exchanges evicted past the trace cursor before flush. */
  readonly droppedExchanges: number;
  /** Ends recording, captures settled read-only JSON GETs, and signs (ephemeral key when none is given). */
  stop(privateKeyPem?: string): Promise<SignedTrace>;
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
  exchangeCursor: number;
  droppedExchanges: number;
  credentialed: boolean;
};

/** The session's one active trace recording, if any. */
export class SessionTracer {
  #tracing?: Tracing;
  constructor(private readonly capture: NetworkCapture) {}

  get recorder(): TraceRecorder | undefined {
    return this.#tracing?.recorder;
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
    const recorder = new TraceRecorder({
      principalId: base.principalId,
      startUrl: base.startUrl,
      ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
      redact: (text) => {
        const vaulted = vault ? vault.redact(text) : text;
        return extra ? extra(vaulted) : vaulted;
      },
    });
    const tracing: Tracing = {
      recorder,
      exchangeCursor: this.capture.getExchangeCount(),
      droppedExchanges: 0,
      credentialed: options.recordCredentialedGets === true,
    };
    this.#tracing = tracing;
    return {
      recorder,
      get droppedExchanges(): number {
        return tracing.droppedExchanges;
      },
      stop: (privateKeyPem) =>
        base.withTurn(async () => {
          if (this.#tracing !== tracing) throw new Error("Trace recording already stopped");
          await this.capture.waitForInFlightApiRequests(2_000);
          this.flush();
          this.#tracing = undefined;
          return recorder.finalize(privateKeyPem);
        }),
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

  assertOff(op: string): void {
    if (this.#tracing) throw new Error(`${op}() is not recorded into traces; stop the trace recording first`);
  }
}
