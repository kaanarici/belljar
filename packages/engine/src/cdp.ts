import type { Readable, Writable } from "node:stream";
import { BelljarError } from "@belljar/contracts";

export class QuietCdpViolationError extends BelljarError {
  readonly code = "QUIET_CDP_VIOLATION";
  constructor(method: string) {
    super(
      `Quiet CDP forbids calling "${method}". Use Page.createIsolatedWorld + Runtime.evaluate to avoid main-world inspector leaks.`,
    );
    this.name = "QuietCdpViolationError";
  }
}

export type CdpConnectionClosedReason =
  | "pipe_closed"
  | "transport_closed"
  | "client_closed"
  | "wait_closed"
  /** The stream was swapped under a live client (memory snapshot); the call's reply was lost. Retryable. */
  | "stream_swapped";

export class CdpConnectionClosedError extends BelljarError {
  readonly code = "CDP_CONNECTION_CLOSED" as const;
  readonly reason: CdpConnectionClosedReason;

  constructor(
    reason: CdpConnectionClosedReason = "transport_closed",
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? `CDP connection closed (${reason})`, {
      ...options,
      retryable: reason === "stream_swapped",
    });
    this.name = "CdpConnectionClosedError";
    this.reason = reason;
  }
}

export class CdpProtocolError extends BelljarError {
  readonly code = "CDP_PROTOCOL_ERROR" as const;
  readonly method: string;
  readonly cdpCode: number;
  constructor(method: string, cdpCode: number, message: string) {
    super(`CDP ${method} failed (${cdpCode}): ${message}`);
    this.name = "CdpProtocolError";
    this.cdpCode = cdpCode;
    this.method = method;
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

export function createPipeTransport(writePipe: Writable, readPipe: Readable): CdpTransport {
  let closed = false;
  let messageHandler: ((payload: string) => void) | null = null;
  const closeHandlers = new Set<() => void>();
  let buffered: Buffer = Buffer.alloc(0);

  const emitClose = () => {
    if (closed) return;
    closed = true;
    for (const handler of closeHandlers) handler();
    closeHandlers.clear();
  };

  readPipe.on("data", (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    let zeroIdx = buffered.indexOf(0);
    while (zeroIdx !== -1) {
      const payload = buffered.subarray(0, zeroIdx).toString("utf8");
      buffered = buffered.subarray(zeroIdx + 1);
      if (payload.length > 0) {
        messageHandler?.(payload);
      }
      zeroIdx = buffered.indexOf(0);
    }
  });

  readPipe.on("close", emitClose);
  readPipe.on("end", emitClose);
  readPipe.on("error", emitClose);
  writePipe.on("error", emitClose);

  return {
    send(payload: string) {
      if (closed) {
        throw new CdpConnectionClosedError("pipe_closed", "CDP pipe transport is closed");
      }
      try {
        writePipe.write(`${payload}\0`);
      } catch (error) {
        emitClose();
        throw new CdpConnectionClosedError("pipe_closed", "CDP pipe transport write failed", {
          cause: error,
        });
      }
    },
    onMessage(handler) {
      messageHandler = handler;
    },
    onClose(handler) {
      if (closed) {
        handler();
        return;
      }
      closeHandlers.add(handler);
    },
    close() {
      emitClose();
      try {
        writePipe.destroy();
        readPipe.destroy();
      } catch {
        // ignore
      }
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
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface PendingEventWaiter {
  reject: (error: Error) => void;
  cleanup: () => void;
}

export interface QuietCdpClientOptions {
  /**
   * First message id (default 1). A client attached to a memory clone of another client's Chrome starts above
   * every id the source issued, so late replies to the source's in-flight calls can never resolve its calls.
   */
  initialMessageId?: number;
}

export class QuietCdpClient {
  private readonly transport: CdpTransport;
  private nextId: number;
  private closed = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly eventWaiters = new Set<PendingEventWaiter>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly anyListeners = new Set<AnyEventHandler>();
  private readonly isolatedWorlds = new Map<string, number>();

  constructor(transport: CdpTransport, options: QuietCdpClientOptions = {}) {
    this.transport = transport;
    this.nextId = options.initialMessageId ?? 1;
    this.transport.onMessage((raw) => this.handleMessage(raw));
    this.transport.onClose(() => this.handleClose());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** The id the next call will use; every id below it has been issued. */
  get nextMessageId(): number {
    return this.nextId;
  }

  /** Rejects every in-flight call (their replies are gone) while keeping the client open. */
  rejectPending(error: Error): void {
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      call.cleanup();
      call.reject(error);
    }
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
      if (msg.error) {
        call.reject(new CdpProtocolError(call.method, msg.error.code, msg.error.message));
      } else {
        call.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method) {
      // Drop cached isolated world when the main frame navigates.
      if (msg.method === "Page.frameNavigated" && msg.sessionId) {
        const frame = msg.params?.frame as { id?: string; parentId?: string } | undefined;
        if (frame?.id && !frame.parentId) {
          this.isolatedWorlds.delete(`${msg.sessionId}:${frame.id}`);
        }
      }
      const handlers = this.listeners.get(msg.method);
      if (handlers) {
        for (const handler of handlers) {
          handler(msg.params ?? {}, msg.sessionId);
        }
      }
      if (this.anyListeners.size > 0) {
        for (const handler of this.anyListeners) {
          handler(msg.method, msg.params ?? {}, msg.sessionId);
        }
      }
    }
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new CdpConnectionClosedError("transport_closed", "CDP connection closed");
    for (const call of this.pending.values()) {
      call.cleanup();
      call.reject(err);
    }
    this.pending.clear();
    const waiters = [...this.eventWaiters];
    this.eventWaiters.clear();
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(err);
    }
    this.listeners.clear();
    this.anyListeners.clear();
    this.isolatedWorlds.clear();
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

    const sessionId = resolvedOptions.sessionId;
    const timeoutMs = resolvedOptions.timeoutMs;
    const signal = resolvedOptions.signal;

    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : new Error(`CDP ${method} aborted`);
      return Promise.reject(reason);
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
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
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
          const reason = signal.reason instanceof Error ? signal.reason : new Error(`CDP ${method} aborted`);
          reject(reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        cleanup,
      });
      try {
        this.transport.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        if (error instanceof CdpConnectionClosedError) {
          reject(error);
        } else if (this.closed) {
          reject(
            new CdpConnectionClosedError("transport_closed", `CDP transport closed while sending ${method}`, {
              cause: error,
            }),
          );
        } else {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  on(method: string, handler: EventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.listeners.delete(method);
      }
    };
  }

  onAnyEvent(handler: AnyEventHandler): () => void {
    this.anyListeners.add(handler);
    return () => {
      this.anyListeners.delete(handler);
    };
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
      if (signal?.aborted) {
        reject(new Error(`Aborted waiting for CDP event ${method}`));
        return;
      }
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
      const waiter: PendingEventWaiter = {
        reject,
        cleanup,
      };
      this.eventWaiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async getMainFrameId(sessionId: string): Promise<string> {
    const tree = await this.send<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
      undefined,
      sessionId,
    );
    return tree.frameTree.frame.id;
  }

  async getOrCreateIsolatedWorld(sessionId: string, frameId?: string): Promise<number> {
    const resolvedFrameId = frameId ?? (await this.getMainFrameId(sessionId));
    const key = `${sessionId}:${resolvedFrameId}`;
    const cached = this.isolatedWorlds.get(key);
    if (cached !== undefined) return cached;

    const created = await this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      {
        frameId: resolvedFrameId,
        worldName: "belljar_isolated",
        grantUniveralAccess: false,
      },
      sessionId,
    );
    this.isolatedWorlds.set(key, created.executionContextId);
    return created.executionContextId;
  }

  clearIsolatedWorlds(sessionId: string): void {
    for (const key of this.isolatedWorlds.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        this.isolatedWorlds.delete(key);
      }
    }
  }

  async evaluateIsolated<T = unknown>(sessionId: string, expression: string, frameId?: string): Promise<T> {
    const attempt = async (freshWorld: boolean): Promise<T> => {
      const resolvedFrameId = frameId ?? (await this.getMainFrameId(sessionId));
      const key = `${sessionId}:${resolvedFrameId}`;
      if (freshWorld) this.isolatedWorlds.delete(key);
      const contextId = await this.getOrCreateIsolatedWorld(sessionId, resolvedFrameId);
      const response = await this.send<{
        result?: { value?: T; type?: string; description?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        {
          expression,
          contextId,
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId,
      );

      if (response.exceptionDetails) {
        const msg =
          response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Isolated evaluation failed";
        throw new Error(msg);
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
