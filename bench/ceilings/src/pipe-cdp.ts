// SPDX-License-Identifier: Apache-2.0
import type { Readable, Writable } from "node:stream";
import { decodeCdpCbor, encodeCdpCbor, extractCborFrames } from "./cbor.ts";

export type PipeEncoding = "json" | "cbor";

interface PendingCall {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface EventWaiter {
  readonly method: string;
  readonly predicate?: (params: Record<string, unknown>) => boolean;
  readonly resolve: (params: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface PipeWireStats {
  readonly txBytes: number;
  readonly rxBytes: number;
  readonly commandsSent: number;
  readonly eventsReceived: number;
}

/**
 * Raw CDP client over Chrome's `--remote-debugging-pipe` (fd 3 write, fd 4 read).
 * Supports both null-delimited JSON and Chromium crdtp::cbor binary framing.
 */
export class PipeCdpClient {
  private readonly pending = new Map<number, PendingCall>();
  private readonly waiters = new Set<EventWaiter>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private nextId = 1;
  private rxAccum: Buffer = Buffer.alloc(0);
  private txBytes = 0;
  private rxBytes = 0;
  private commandsSent = 0;
  private eventsReceived = 0;
  private closed = false;

  constructor(
    private readonly writer: Writable,
    private readonly reader: Readable,
    readonly encoding: PipeEncoding,
  ) {
    this.reader.on("data", (chunk: Buffer) => {
      this.onChunk(chunk);
    });
    this.reader.on("close", () => this.onClosed("pipe closed"));
    this.reader.on("error", (err: Error) => this.onClosed(`pipe error: ${err.message}`));
    this.writer.on("error", (err: Error) => this.onClosed(`pipe write error: ${err.message}`));
  }

  private onClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error(reason);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters.clear();
  }

  private onChunk(chunk: Buffer): void {
    this.rxAccum = this.rxAccum.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.rxAccum, chunk]);

    if (this.encoding === "json") {
      let start = 0;
      for (;;) {
        const nul = this.rxAccum.indexOf(0, start);
        if (nul === -1) break;
        const frameLen = nul - start + 1;
        this.rxBytes += frameLen;
        const text = this.rxAccum.subarray(start, nul).toString("utf8");
        start = nul + 1;
        try {
          const msg = JSON.parse(text) as Record<string, unknown>;
          this.dispatch(msg);
        } catch {
          // ignore malformed frame
        }
      }
      if (start > 0) {
        this.rxAccum = Buffer.from(this.rxAccum.subarray(start));
      }
      return;
    }

    const { frames, remainder } = extractCborFrames(this.rxAccum);
    this.rxAccum = remainder;
    for (const frame of frames) {
      this.rxBytes += frame.length;
      const msg = decodeCdpCbor(frame);
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error && typeof msg.error === "object") {
        const e = msg.error as { code?: number; message?: string };
        p.reject(new Error(`CDP error ${e.code ?? -1}: ${e.message ?? "unknown"}`));
      } else {
        p.resolve((msg.result as Record<string, unknown>) ?? {});
      }
      return;
    }
    if (typeof msg.method === "string") {
      this.eventsReceived += 1;
      const params = (msg.params as Record<string, unknown>) ?? {};
      for (const w of [...this.waiters]) {
        if (w.method === msg.method && (!w.predicate || w.predicate(params))) {
          this.waiters.delete(w);
          clearTimeout(w.timer);
          w.resolve(params);
        }
      }
      const listeners = this.eventListeners.get(msg.method);
      if (listeners) {
        for (const fn of listeners) fn(params);
      }
    }
  }

  onEvent(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  waitForEvent(
    method: string,
    timeoutMs = 10_000,
    predicate?: (params: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const waiter: EventWaiter = {
        method,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for CDP event ${method}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Pipe CDP client is closed"));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;

    const frame =
      this.encoding === "json"
        ? Buffer.concat([Buffer.from(JSON.stringify(payload), "utf8"), Buffer.from([0])])
        : encodeCdpCbor(payload);

    this.txBytes += frame.length;
    this.commandsSent += 1;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pipe CDP command timed out: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: Record<string, unknown>) => void,
        reject,
        timer,
      });
      this.writer.write(frame);
    });
  }

  stats(): PipeWireStats {
    return {
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
      commandsSent: this.commandsSent,
      eventsReceived: this.eventsReceived,
    };
  }

  close(): void {
    this.onClosed("closed by caller");
    try {
      this.writer.end();
    } catch {
      // ignore
    }
  }
}
