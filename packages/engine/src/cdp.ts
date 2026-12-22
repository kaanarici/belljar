import type { Readable, Writable } from "node:stream";
import { BelljarError } from "@belljar/contracts";
import * as IsolatedLib from "./isolated-lib.ts";
import { assertBoundWriterLive } from "./writer-gate.ts";

export class QuietCdpViolationError extends BelljarError {
  readonly code = "QUIET_CDP_VIOLATION";
  constructor(method: string) {
    super(
      `Quiet CDP forbids calling "${method}". Use Page.createIsolatedWorld + Runtime.evaluate to avoid main-world inspector leaks.`,
    );
    this.name = "QuietCdpViolationError";
  }
}

export type CdpConnectionClosedReason = "pipe_closed" | "transport_closed" | "client_closed" | "wait_closed";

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

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: string };
}

export interface CdpTransport {
  send(payload: string): void;
  onMessage(handler: (payload: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

export const DEFAULT_MAX_CDP_PIPE_FRAME_BYTES = 64 * 1024 * 1024;

export interface DelimitedFrameDecoderOptions {
  delimiter: number;
  maxFrameBytes: number;
  maxBufferedBytes?: number;
  stripCr?: boolean;
  onFrame: (frame: string, byteLength: number) => void;
  onError: (error: Error) => void;
}

export class DelimitedFrameDecoder {
  private readonly chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private failed = false;
  private readonly maxBufferedBytes: number;

  constructor(private readonly opts: DelimitedFrameDecoderOptions) {
    this.maxBufferedBytes = opts.maxBufferedBytes ?? opts.maxFrameBytes * 4;
  }

  push(input: Buffer | string): void {
    if (this.failed) return;
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (chunk.length === 0) return;
    if (this.bufferedBytes + chunk.length > this.maxBufferedBytes) {
      this.fail(`Frame buffer exceeded ${this.maxBufferedBytes} bytes`);
      return;
    }
    const { delimiter, maxFrameBytes, stripCr } = this.opts;
    let offset = 0;
    while (offset < chunk.length && !this.failed) {
      const idx = chunk.indexOf(delimiter, offset);
      if (idx === -1) {
        const tailLen = chunk.length - offset;
        if (this.bufferedBytes + tailLen > maxFrameBytes) {
          this.fail(`Frame exceeded ${maxFrameBytes} bytes`);
          return;
        }
        const slice = offset === 0 ? chunk : chunk.subarray(offset);
        this.chunks.push(offset > 0 && tailLen < chunk.length / 2 ? Buffer.from(slice) : slice);
        this.bufferedBytes += tailLen;
        return;
      }
      const pieceLen = idx - offset;
      const frameLen = this.bufferedBytes + pieceLen;
      if (frameLen > maxFrameBytes) {
        this.fail(`Frame exceeded ${maxFrameBytes} bytes`);
        return;
      }
      let frame: string;
      if (this.chunks.length === 0) {
        const end = stripCr && idx > offset && chunk[idx - 1] === 0x0d ? idx - 1 : idx;
        frame = chunk.toString("utf8", offset, end);
      } else {
        if (pieceLen > 0) this.chunks.push(chunk.subarray(offset, idx));
        const first = this.chunks[0];
        const joined = this.chunks.length === 1 && first ? first : Buffer.concat(this.chunks, frameLen);
        this.reset();
        const end = stripCr && frameLen > 0 && joined[frameLen - 1] === 0x0d ? frameLen - 1 : frameLen;
        frame = joined.toString("utf8", 0, end);
      }
      offset = idx + 1;
      this.opts.onFrame(frame, frameLen);
    }
  }

  close(): void {
    this.failed = true;
    this.reset();
  }

  reset(): void {
    this.chunks.length = 0;
    this.bufferedBytes = 0;
  }

  private fail(message: string): void {
    this.close();
    this.opts.onError(new Error(message));
  }
}

export interface PipeTransportOptions {
  maxFrameBytes?: number;
  maxBufferedBytes?: number;
}

export function createPipeTransport(
  writePipe: Writable,
  readPipe: Readable,
  options?: PipeTransportOptions,
): CdpTransport {
  let closed = false;
  let messageHandler: ((payload: string) => void) | null = null;
  const closeHandlers = new Set<() => void>();
  const emitClose = () => {
    if (closed) return;
    closed = true;
    decoder.close();
    for (const handler of closeHandlers) handler();
    closeHandlers.clear();
  };
  const destroyPipes = (error?: Error) => {
    try {
      writePipe.destroy();
      readPipe.destroy(error);
    } catch {
      // ignore
    }
  };
  const decoder = new DelimitedFrameDecoder({
    delimiter: 0,
    maxFrameBytes: options?.maxFrameBytes ?? DEFAULT_MAX_CDP_PIPE_FRAME_BYTES,
    ...(options?.maxBufferedBytes !== undefined ? { maxBufferedBytes: options.maxBufferedBytes } : {}),
    onFrame: (payload) => {
      if (!closed && payload.length > 0) messageHandler?.(payload);
    },
    onError: (error) => {
      emitClose();
      destroyPipes(error);
    },
  });
  readPipe.on("data", (chunk: Buffer | string) => decoder.push(chunk));
  readPipe.on("close", emitClose);
  readPipe.on("end", emitClose);
  readPipe.on("error", emitClose);
  writePipe.on("error", emitClose);
  return {
    send(payload: string) {
      if (closed) throw new CdpConnectionClosedError("pipe_closed", "CDP pipe transport is closed");
      try {
        writePipe.write(`${payload}\0`);
      } catch (error) {
        emitClose();
        throw new CdpConnectionClosedError("pipe_closed", "CDP pipe transport write failed", {
          cause: error,
        });
      }
    },
    onMessage: (handler) => {
      messageHandler = handler;
    },
    onClose: (handler) => (closed ? handler() : void closeHandlers.add(handler)),
    close: () => {
      emitClose();
      destroyPipes();
    },
  };
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowRawRuntimeEnable?: boolean;
}

type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void;
type AnyEventHandler = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

interface PendingCall {
  method: string;
  sessionId?: string | undefined;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface PendingEventWaiter {
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class QuietCdpClient {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly eventWaiters = new Set<PendingEventWaiter>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly anyListeners = new Set<AnyEventHandler>();
  private readonly isolatedWorlds = new Map<string, Promise<number>>();

  constructor(private readonly transport: CdpTransport) {
    this.transport.onMessage((raw) => this.handleMessage(raw));
    this.transport.onClose(() => this.handleClose());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private handleMessage(raw: string): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      call.cleanup();
      if (msg.error) call.reject(new CdpProtocolError(call.method, msg.error.code, msg.error.message));
      else call.resolve(msg.result ?? {});
      return;
    }
    if (!msg.method) return;
    if (msg.method === "Page.frameNavigated" && msg.sessionId) {
      const frame = msg.params?.frame as { id?: string; parentId?: string } | undefined;
      if (frame?.id && !frame.parentId) this.clearIsolatedWorlds(msg.sessionId, frame.id);
    }
    const params = msg.params ?? {};
    if (msg.method === "Target.detachedFromTarget") this.failCallsTo(String(params.sessionId));
    for (const handler of this.listeners.get(msg.method) ?? []) handler(params, msg.sessionId);
    for (const handler of this.anyListeners) handler(msg.method, params, msg.sessionId);
  }

  /** Chrome never answers what was sent to a session that has ended. */
  private failCallsTo(sessionId: string): void {
    for (const [id, call] of this.pending) {
      if (call.sessionId !== sessionId) continue;
      this.pending.delete(id);
      call.cleanup();
      call.reject(new Error(`CDP ${call.method} was not answered: its session ended`));
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new CdpConnectionClosedError("transport_closed", "CDP connection closed");
    const pendingCalls = [...this.pending.values()];
    const waiters = [...this.eventWaiters];
    this.pending.clear();
    this.eventWaiters.clear();
    for (const item of [...pendingCalls, ...waiters]) {
      item.cleanup();
      item.reject(err);
    }
    this.listeners.clear();
    this.anyListeners.clear();
    this.isolatedWorlds.clear();
    IsolatedLib.clearAllIsolatedModules(this);
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionIdOrOptions?: string | CdpSendOptions,
    options?: CdpSendOptions,
  ): Promise<T> {
    const resolvedOptions: CdpSendOptions =
      typeof sessionIdOrOptions === "string"
        ? { ...options, sessionId: sessionIdOrOptions }
        : { ...sessionIdOrOptions, ...options };
    if (method === "Runtime.enable" && !resolvedOptions.allowRawRuntimeEnable) {
      return Promise.reject(new QuietCdpViolationError(method));
    }
    if (this.closed) {
      return Promise.reject(
        new CdpConnectionClosedError("client_closed", `CDP client is closed (cannot send ${method})`),
      );
    }

    const { sessionId, timeoutMs, signal } = resolvedOptions;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error(`CDP ${method} aborted`),
      );
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return Promise.reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      };

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          cleanup();
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      if (signal) {
        onAbort = () => {
          if (!this.pending.delete(id)) return;
          cleanup();
          reject(signal.reason instanceof Error ? signal.reason : new Error(`CDP ${method} aborted`));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, {
        method,
        sessionId,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        cleanup,
      });
      try {
        // A fenced writer's frame (stop, revoke, take-back) is refused here, before the pipe.
        assertBoundWriterLive(method);
        this.transport.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        if (error instanceof CdpConnectionClosedError) return reject(error);
        if (this.closed) {
          return reject(
            new CdpConnectionClosedError("transport_closed", `CDP transport closed while sending ${method}`, {
              cause: error,
            }),
          );
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(method: string, handler: EventHandler): () => void {
    const set = this.listeners.get(method) ?? new Set<EventHandler>();
    this.listeners.set(method, set);
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.listeners.delete(method);
    };
  }

  onAnyEvent(handler: AnyEventHandler): () => void {
    this.anyListeners.add(handler);
    return () => this.anyListeners.delete(handler);
  }

  waitForEvent(
    method: string,
    predicate: (params: Record<string, unknown>, sessionId?: string) => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(
        new CdpConnectionClosedError("wait_closed", `CDP connection closed (cannot wait for ${method})`),
      );
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error(`Aborted waiting for CDP event ${method}`));
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        this.eventWaiters.delete(waiter);
        clearTimeout(timer);
        off();
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(`Aborted waiting for CDP event ${method}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${method}`));
      }, timeoutMs);
      timer.unref?.();
      const off = this.on(method, (params, sessionId) => {
        if (!predicate(params, sessionId)) return;
        cleanup();
        resolve(params);
      });
      const waiter: PendingEventWaiter = { reject, cleanup };
      this.eventWaiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async getMainFrameId(sessionId: string): Promise<string> {
    type Tree = { frameTree: { frame: { id: string } } };
    return (await this.send<Tree>("Page.getFrameTree", undefined, sessionId)).frameTree.frame.id;
  }

  async getOrCreateIsolatedWorld(sessionId: string, frameId?: string): Promise<number> {
    const resolvedFrameId = frameId ?? (await this.getMainFrameId(sessionId));
    const key = `${sessionId}:${resolvedFrameId}`;
    const cached = this.isolatedWorlds.get(key);
    if (cached !== undefined) return cached;
    // Concurrent first callers share one world; a failed creation is forgotten so the next call retries.
    const created = this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId: resolvedFrameId, worldName: "belljar_isolated", grantUniveralAccess: false },
      sessionId,
    ).then((world) => world.executionContextId);
    this.isolatedWorlds.set(key, created);
    created.catch(() => this.isolatedWorlds.get(key) === created && this.isolatedWorlds.delete(key));
    return created;
  }

  /** Drops cached isolated worlds (and the modules installed in them) of one frame, or of the whole session. */
  clearIsolatedWorlds(sessionId: string, frameId?: string): void {
    const prefix = `${sessionId}:${frameId ?? ""}`;
    for (const key of this.isolatedWorlds.keys()) {
      if (frameId === undefined ? key.startsWith(prefix) : key === prefix) this.isolatedWorlds.delete(key);
    }
    if (frameId === undefined) IsolatedLib.clearIsolatedModulesForSession(this, sessionId);
    else IsolatedLib.clearIsolatedModulesForFrame(this, sessionId, frameId);
  }

  async evaluateIsolated<T = unknown>(sessionId: string, expression: string, frameId?: string): Promise<T> {
    const attempt = async (freshWorld: boolean): Promise<T> => {
      const resolvedFrameId = frameId ?? (await this.getMainFrameId(sessionId));
      if (freshWorld) this.clearIsolatedWorlds(sessionId, resolvedFrameId);
      const contextId = await this.getOrCreateIsolatedWorld(sessionId, resolvedFrameId);
      const response = await this.send<{
        result?: { value?: T; type?: string; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, sessionId);
      if (response.exceptionDetails) {
        throw new Error(
          response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text ??
            "Isolated evaluation failed",
        );
      }
      return response.result?.value as T;
    };
    try {
      return await attempt(false);
    } catch (error) {
      if (error instanceof CdpProtocolError && error.message.includes("Cannot find context")) {
        return attempt(true);
      }
      throw error;
    }
  }

  close(): void {
    this.transport.close();
    this.handleClose();
  }
}
