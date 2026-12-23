// SPDX-License-Identifier: Apache-2.0
// The server's end of a WebSocket whose reader may be slow, or gone without saying so. Only so much waits for
// it, and a reader that takes nothing for a while is cut off, which frees what was waiting at once.
import { WIRE_LIMITS, WS_CLOSE_CODES } from "./http-types.ts";

const RECLAIM_EVERY_BYTES = 1024 * 1024;
let bytesSinceReclaim = 0;
let isReclaiming = false;

/** Large frames pile up outside the heap, where the garbage collector does not notice them. */
function reclaim(bytes: number): void {
  if (bytes < WIRE_LIMITS.STREAM_CHUNK_BYTES) return;
  bytesSinceReclaim += bytes;
  if (bytesSinceReclaim < RECLAIM_EVERY_BYTES || isReclaiming) return;
  bytesSinceReclaim = 0;
  isReclaiming = true;
  setTimeout(() => {
    isReclaiming = false;
    Bun.gc(false);
  }, 0).unref();
}

export interface RawSocket {
  /** 0 when the message was dropped. */
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  getBufferedAmount(): number;
}

export interface BoundedSocketOptions {
  readonly maxBufferedBytes?: number;
  readonly maxStallMs?: number;
  /** The reader is about to be cut off. */
  readonly onShed?: (code: number, reason: string) => void;
}

export class BoundedSocket {
  readonly #maxBuffered: number;
  readonly #maxStallMs: number;
  #isOver = false;
  #isShed = false;
  #sent = 0;
  #taken = 0;
  #lastTakenAtMs = 0;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: RawSocket,
    private readonly options: BoundedSocketOptions = {},
  ) {
    // Room for the largest frame there is: no single answer may cut off a reader that keeps up.
    const largest = WIRE_LIMITS.MAX_CDP_FRAME_BYTES + WIRE_LIMITS.STREAM_CHUNK_BYTES;
    this.#maxBuffered = Math.max(largest, options.maxBufferedBytes ?? WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES);
    this.#maxStallMs = options.maxStallMs ?? WIRE_LIMITS.MAX_WS_STALL_MS;
  }

  get isShed(): boolean {
    return this.#isShed;
  }
  get bufferedBytes(): number {
    return this.ws.getBufferedAmount();
  }

  /** Throws when the reader is, or thereby becomes, cut off. */
  send(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    const waiting = this.bufferedBytes;
    const fits = waiting === 0 || waiting + bytes <= this.#maxBuffered;
    if (this.#isOver || !fits || this.ws.send(data) === 0) {
      this.#shed("backpressure");
      throw new Error("backpressure");
    }
    this.#sent += bytes;
    reclaim(bytes);
    this.watch();
  }

  /** Call when the socket drains. Until it has, looks again on its own whether the reader takes anything. */
  readonly watch = (): void => {
    clearTimeout(this.#timer);
    const waiting = this.bufferedBytes;
    if (this.#isOver) return;
    const now = Date.now();
    const taken = this.#sent - waiting;
    if (waiting === 0 || taken > this.#taken || !this.#lastTakenAtMs) {
      this.#taken = taken;
      this.#lastTakenAtMs = waiting && now;
    }
    if (waiting === 0) return;
    const leftMs = this.#lastTakenAtMs + this.#maxStallMs - now;
    if (leftMs <= 0) this.#shed("stall_timeout");
    else this.#timer = setTimeout(this.watch, Math.min(leftMs, 100)).unref();
  };

  #shed(reason: string): void {
    if (this.#isOver) return;
    this.#isShed = true;
    this.gone();
    this.options.onShed?.(WS_CLOSE_CODES.BACKPRESSURE, reason);
    this.#cut();
  }
  #cut(): void {
    this.ws.terminate();
    reclaim(RECLAIM_EVERY_BYTES);
  }

  close(code = 1000, reason?: string): void {
    if (this.#isOver) return;
    this.gone();
    if (code === WS_CLOSE_CODES.BACKPRESSURE && this.bufferedBytes > 0) {
      this.#cut();
      return;
    }
    // Answers already sent arrive before the close does, unless the reader never takes them.
    this.ws.close(code, reason);
    if (this.bufferedBytes > 0) this.#timer = setTimeout(() => this.#cut(), this.#maxStallMs).unref();
  }

  /** The connection is closed: nothing is left to watch. */
  gone(): void {
    this.#isOver = true;
    clearTimeout(this.#timer);
  }
}
