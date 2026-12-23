// SPDX-License-Identifier: Apache-2.0
// The Chrome DevTools Protocol, spoken quietly: nothing a page could notice is ever switched on.
import { AsyncLocalStorage } from "node:async_hooks";
import { availableParallelism, loadavg } from "node:os";
import type { Readable, Writable } from "node:stream";
import { BelljarError, ignored, PageNotRespondingError, settlesWithin } from "@belljar/contracts";
import { assertBoundWriterLive } from "./writer-gate.ts";

/** Half of this without an answer, and a page is asked whether it still runs; the other half is for saying so. */
const PATIENCE_MS = 15_000;
/** With more than twice as much work as processors, everything takes longer, and so may a page. */
const strainNow = (): number => Math.max(1, (loadavg()[0] ?? 0) / availableParallelism() / 2);
/** For one that was silent the last time. */
const AGAIN_MS = 500;
/** A page that draws nothing yet takes no mouse and no keys, but it answers. */
const INPUT_MS = 10_000;
/** Whoever answers dialogs gets this long, and the page stands still meanwhile. */
const DIALOG_MS = 6_000;
const patience = new AsyncLocalStorage<number>();
/** What `work` asks of a page may take this long while the page is silent. As long as it answers, there is no limit. */
export const withPatience = <T>(ms: number, work: () => T): T => patience.run(ms, work);

export class CdpTimeoutError extends Error {
  override readonly name = "CdpTimeoutError";
}

export type CdpConnectionClosedReason = "pipe_closed" | "transport_closed" | "client_closed" | "wait_closed";
export type Params = Record<string, unknown>;

export class QuietCdpViolationError extends BelljarError {
  readonly code = "QUIET_CDP_VIOLATION";
  constructor(method: string) {
    super(
      `Quiet CDP forbids calling "${method}". Use Page.createIsolatedWorld + Runtime.evaluate to avoid main-world inspector leaks.`,
    );
    this.name = "QuietCdpViolationError";
  }
}

export class CdpConnectionClosedError extends BelljarError {
  readonly code = "CDP_CONNECTION_CLOSED" as const;
  constructor(
    readonly reason: CdpConnectionClosedReason = "transport_closed",
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? `CDP connection closed (${reason})`, options);
    this.name = "CdpConnectionClosedError";
  }
}

export class CdpProtocolError extends BelljarError {
  readonly code = "CDP_PROTOCOL_ERROR" as const;
  constructor(
    readonly method: string,
    readonly cdpCode: number,
    message: string,
  ) {
    super(`CDP ${method} failed (${cdpCode}): ${message}`);
    this.name = "CdpProtocolError";
  }
}

export interface CdpTransport {
  send(payload: string): void;
  onMessage(handler: (payload: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Chrome's debugging pipe: JSON messages, each ended by a NUL. */
export function createPipeTransport(
  writePipe: Writable,
  readPipe: Readable,
  { maxFrameBytes = MAX_FRAME_BYTES, end: ending = "\0" }: { maxFrameBytes?: number; end?: string } = {},
): CdpTransport {
  let isClosed = false;
  let onMessage: (payload: string) => void = () => {};
  const closeHandlers = new Set<() => void>();
  const parts: Buffer[] = [];
  let size = 0;
  const closed = () => {
    if (isClosed) return;
    isClosed = true;
    parts.length = 0;
    for (const handler of closeHandlers) handler();
    closeHandlers.clear();
  };
  const close = (error?: Error) => {
    closed();
    writePipe.destroy();
    readPipe.destroy(error);
  };
  readPipe.on("data", (data: Buffer | string) => {
    const chunk = Buffer.from(data as Buffer);
    for (let from = 0; from < chunk.length && !isClosed; ) {
      const end = chunk.indexOf(ending, from);
      const part = chunk.subarray(from, end === -1 ? undefined : end);
      size += part.length;
      if (size > maxFrameBytes) return close(new Error(`Frame exceeded ${maxFrameBytes} bytes`));
      parts.push(part);
      if (end === -1) return;
      const frame = parts.length === 1 ? part : Buffer.concat(parts);
      parts.length = size = 0;
      from = end + 1;
      if (frame.length) onMessage(frame.toString("utf8"));
    }
  });
  for (const event of ["close", "end", "error"]) readPipe.on(event, closed);
  writePipe.on("error", closed);
  return {
    send(payload) {
      if (isClosed) throw new CdpConnectionClosedError("pipe_closed", "CDP pipe transport is closed");
      writePipe.write(payload + ending);
    },
    onMessage(handler) {
      onMessage = handler;
    },
    onClose: (handler) => (isClosed ? handler() : void closeHandlers.add(handler)),
    close,
  };
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowRawRuntimeEnable?: boolean;
  /** Somebody else's own command: it is theirs to wait for. */
  isRaw?: boolean;
}
interface Asked {
  readonly heard: Promise<void>;
  isHeard: boolean;
  isLost: boolean;
}
interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Params;
  readonly sessionId?: string;
  readonly result?: Params;
  readonly error?: { readonly code: number; readonly message: string };
}
const parseMessage = (raw: string): Message => {
  try {
    return Object(JSON.parse(raw));
  } catch {
    return {};
  }
};
type EventHandler = (params: Params, sessionId?: string) => void;
type AnyEventHandler = (method: string, params: Params, sessionId?: string) => void;
interface Pending {
  readonly method: string;
  readonly sessionId?: string;
  resolve(value: Params): void;
  reject(error: Error): void;
}

export class QuietCdpClient {
  #nextId = 1;
  #isClosed = false;
  readonly #calls = new Map<number, Pending>();
  readonly #waits = new Set<Pending>();
  readonly #listeners = new Map<string, Set<EventHandler>>();
  readonly #anyListeners = new Set<AnyEventHandler>();
  /** Pages that were asked whether they still run, and have not answered yet. */
  readonly #asked = new Map<string, Asked>();
  /** When a page last opened a dialog that is still there. */
  readonly #dialogs = new Map<string, number>();

  constructor(
    private readonly transport: CdpTransport,
    private readonly strain = strainNow,
  ) {
    transport.onMessage((raw) => this.#onMessage(raw));
    transport.onClose(() => this.#onClosed());
    this.on("Page.javascriptDialogOpening", (_, id = "") => void this.#dialogs.set(id, Date.now()));
    this.on("Page.javascriptDialogClosed", (_, id = "") => void this.#dialogs.delete(id));
  }

  /** Whether a page did not answer when it was last asked. */
  isLost(sessionId: string): boolean {
    return this.#asked.get(sessionId)?.isLost === true;
  }

  /** Ends the script that keeps a page from answering. */
  async endScript(sessionId: string): Promise<void> {
    const options = { sessionId, timeoutMs: AGAIN_MS };
    await this.send("Runtime.terminateExecution", undefined, options).catch(ignored("cdp: stuck page"));
  }

  /** Whether a page runs its code. `ms` is how long it may take to say so. */
  async isAnswering(sessionId: string, ms: number): Promise<boolean> {
    const asked = this.#ask(sessionId);
    await settlesWithin(asked.heard, ms);
    return asked.isHeard;
  }

  #ask(sessionId: string): Asked {
    const known = this.#asked.get(sessionId);
    if (known) return known;
    const answer = this.send("Runtime.evaluate", { expression: "0" }, { sessionId, isRaw: true });
    // An error is an answer too.
    const hear = () => {
      asked.isHeard = true;
      this.#asked.delete(sessionId);
    };
    const asked: Asked = { heard: answer.then(hear, hear), isHeard: false, isLost: false };
    this.#asked.set(sessionId, asked);
    return asked;
  }

  /** Ends a command that nobody would ever answer. Returns how to stop watching over it. */
  #attend(id: number, method: string, sessionId: string): () => void {
    const limitMs = patience.getStore() ?? PATIENCE_MS;
    const startedAtMs = Date.now();
    const isInput = method.startsWith("Input.");
    const look = async () => {
      const asked = this.#ask(sessionId);
      if (asked.isLost) await settlesWithin(asked.heard, AGAIN_MS);
      else
        for (const askedAtMs = Date.now(); !asked.isHeard; ) {
          const leftMs = askedAtMs + (limitMs / 2) * this.strain() - Date.now();
          if (leftMs <= 0) break;
          // Not all at once: how busy the machine is shows only after a while.
          await settlesWithin(asked.heard, Math.min(leftMs, 1_000));
        }
      const call = this.#calls.get(id);
      if (!call) return;
      const isTalking = Date.now() - (this.#dialogs.get(sessionId) ?? 0) < DIALOG_MS;
      if (!asked.isHeard && !isTalking) {
        asked.isLost = true;
        call.reject(new PageNotRespondingError());
      } else if (isInput && !isTalking && Date.now() - startedAtMs >= Math.max(limitMs, INPUT_MS))
        call.reject(new PageNotRespondingError("page_not_ready"));
      else timer = setTimeout(look, limitMs / 2);
    };
    let timer = setTimeout(look, this.isLost(sessionId) ? 0 : limitMs / 2);
    return () => clearTimeout(timer);
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** Whatever is not a message is dropped: behind this connection may be a browser that is not on our side. */
  #onMessage(raw: string): void {
    const { id, method, params = {}, sessionId, result = {}, error } = parseMessage(raw);
    const call = this.#calls.get(id ?? 0);
    if (call && error) call.reject(new CdpProtocolError(call.method, error.code, error.message));
    else call?.resolve(result);
    if (typeof method !== "string") return;
    // Chrome never answers what was sent to a session that has ended.
    if (method === "Target.detachedFromTarget")
      for (const one of this.#calls.values())
        if (one.sessionId === params.sessionId)
          one.reject(new Error(`CDP ${one.method} was not answered: its session ended`));
    for (const handler of this.#listeners.get(method) ?? []) handler(params, sessionId);
    for (const handler of this.#anyListeners) handler(method, params, sessionId);
  }

  #onClosed(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    const error = new CdpConnectionClosedError("transport_closed", "CDP connection closed");
    for (const { reject } of [...this.#calls.values(), ...this.#waits]) reject(error);
    this.#listeners.clear();
    this.#anyListeners.clear();
  }

  /** A promise somebody else settles, unless time runs out or it is called off first. `forget` runs when it is over. */
  #pending<T>(
    method: string,
    what: string,
    { timeoutMs, signal, sessionId }: CdpSendOptions,
    start: (pending: Pending) => () => void,
  ): Promise<T> {
    if (signal?.aborted)
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(`${what} aborted`));
    if (timeoutMs !== undefined && timeoutMs <= 0)
      return Promise.reject(new Error(`${what} timed out after ${timeoutMs}ms`));
    const { promise, resolve, reject } = Promise.withResolvers<Params>();
    const abort = () =>
      over.reject(signal?.reason instanceof Error ? signal.reason : new Error(`${what} aborted`));
    const late = () => over.reject(new CdpTimeoutError(`${what} timed out after ${timeoutMs}ms`));
    const timer = timeoutMs === undefined ? undefined : setTimeout(late, timeoutMs);
    const settle =
      <A>(done: (value: A) => void) =>
      (value: A) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        forget();
        done(value);
      };
    const over: Pending = { method, sessionId, resolve: settle(resolve), reject: settle(reject) };
    signal?.addEventListener("abort", abort, { once: true });
    const forget = start(over);
    return promise as Promise<T>;
  }

  send<T extends object = Params>(
    method: string,
    params?: object,
    to: string | CdpSendOptions = {},
  ): Promise<T> {
    const options = typeof to === "string" ? { sessionId: to } : to;
    if (method === "Runtime.enable" && !options.allowRawRuntimeEnable)
      return Promise.reject(new QuietCdpViolationError(method));
    if (this.#isClosed)
      return Promise.reject(
        new CdpConnectionClosedError("client_closed", `CDP client is closed (cannot send ${method})`),
      );
    const id = this.#nextId++;
    const { sessionId, timeoutMs, isRaw = options.allowRawRuntimeEnable } = options;
    const sent = this.#pending<T>(method, `CDP ${method}`, options, (call) => {
      this.#calls.set(id, call);
      const isWatched = sessionId !== undefined && timeoutMs === undefined && !isRaw;
      const stop = isWatched ? this.#attend(id, method, sessionId) : undefined;
      return () => {
        this.#calls.delete(id);
        stop?.();
      };
    });
    const call = this.#calls.get(id);
    if (!call) return sent;
    try {
      // A fenced writer's frame (stop, revoke, take-back) is refused here, before the pipe.
      assertBoundWriterLive(method);
      this.transport.send(JSON.stringify({ id, method, params, sessionId }));
    } catch (error) {
      call.reject(error as Error);
    }
    return sent;
  }

  on(method: string, handler: EventHandler): () => void {
    const handlers = this.#listeners.get(method) ?? new Set();
    this.#listeners.set(method, handlers.add(handler));
    return () => handlers.delete(handler);
  }

  onAnyEvent(handler: AnyEventHandler): () => void {
    this.#anyListeners.add(handler);
    return () => this.#anyListeners.delete(handler);
  }

  /** The next `method` event of a session. */
  waitForEvent(
    method: string,
    sessionId: string,
    { timeoutMs, signal }: Pick<CdpSendOptions, "timeoutMs" | "signal">,
  ): Promise<Params> {
    if (this.#isClosed)
      return Promise.reject(
        new CdpConnectionClosedError("wait_closed", `CDP connection closed (cannot wait for ${method})`),
      );
    return this.#pending(method, `Waiting for ${method}`, { timeoutMs, signal }, (wait) => {
      this.#waits.add(wait);
      const off = this.on(method, (params, from) => from === sessionId && wait.resolve(params));
      return () => {
        this.#waits.delete(wait);
        off();
      };
    });
  }

  close(): void {
    this.transport.close();
    this.#onClosed();
  }
}
