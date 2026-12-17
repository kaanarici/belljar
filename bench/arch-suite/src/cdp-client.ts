// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";

export interface CdpWireStats {
  readonly txBytes: number;
  readonly rxBytes: number;
  readonly commandsSent: number;
  readonly eventsReceived: number;
}

interface PendingCommand {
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

/**
 * Minimal, architecture-independent CDP over WebSocket client with exact wire-byte metering.
 */
export class SuiteCdpClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventWaiters = new Set<EventWaiter>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private nextId = 1;
  private txBytes = 0;
  private rxBytes = 0;
  private commandsSent = 0;
  private eventsReceived = 0;
  private closed = false;
  private closeCode: number | undefined;
  private closeReason: string | undefined;
  private sessionId: string | undefined;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const text =
        typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
      this.rxBytes += Buffer.byteLength(text, "utf8");
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as { code?: number; message?: string };
          p.reject(new Error(`CDP error ${errObj.code ?? -1}: ${errObj.message ?? "unknown"}`));
        } else {
          p.resolve((msg.result as Record<string, unknown>) ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        this.eventsReceived += 1;
        const params = (msg.params as Record<string, unknown>) ?? {};
        for (const waiter of [...this.eventWaiters]) {
          if (waiter.method === msg.method && (!waiter.predicate || waiter.predicate(params))) {
            this.eventWaiters.delete(waiter);
            clearTimeout(waiter.timer);
            waiter.resolve(params);
          }
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      this.closed = true;
      this.closeCode = ev.code;
      this.closeReason = ev.reason;
      const err = new Error(`CDP socket closed (code=${ev.code}, reason=${ev.reason || "none"})`);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const w of this.eventWaiters) {
        clearTimeout(w.timer);
        w.reject(err);
      }
      this.eventWaiters.clear();
      for (const fn of this.closeListeners) fn(ev.code, ev.reason);
      this.closeListeners.clear();
    });
  }

  static async connect(
    url: string,
    headers?: Readonly<Record<string, string>>,
    timeoutMs = 10_000,
  ): Promise<SuiteCdpClient> {
    const ws = new WebSocket(url, headers ? ({ headers } as unknown as string[]) : undefined);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms (${url})`));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket error connecting to ${url}`));
        },
        { once: true },
      );
      ws.addEventListener(
        "close",
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket closed before open (code=${ev.code}, reason=${ev.reason})`));
        },
        { once: true },
      );
    });
    return new SuiteCdpClient(ws);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get lastClose(): { code?: number; reason?: string } {
    return {
      ...(this.closeCode !== undefined ? { code: this.closeCode } : {}),
      ...(this.closeReason !== undefined ? { reason: this.closeReason } : {}),
    };
  }

  onClose(fn: (code: number, reason: string) => void): void {
    if (this.closed) {
      fn(this.closeCode ?? 1006, this.closeReason ?? "");
      return;
    }
    this.closeListeners.add(fn);
  }

  getStats(): CdpWireStats {
    return {
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
      commandsSent: this.commandsSent,
      eventsReceived: this.eventsReceived,
    };
  }

  /** Attach to the primary page target so flattened sessionId works across any standard CDP server. */
  async attachPrimaryPage(timeoutMs = 10_000): Promise<string | undefined> {
    try {
      const targets = await this.send<{
        targetInfos?: Array<{ targetId: string; type: string; url?: string }>;
      }>("Target.getTargets", undefined, timeoutMs, true);
      const page = targets.targetInfos?.find((t) => t.type === "page") ?? targets.targetInfos?.[0];
      if (page?.targetId) {
        const attached = await this.send<{ sessionId?: string }>(
          "Target.attachToTarget",
          { targetId: page.targetId, flatten: true },
          timeoutMs,
          true,
        );
        if (attached.sessionId) {
          this.sessionId = attached.sessionId;
          return this.sessionId;
        }
      }
    } catch {
      // Page-level endpoints (already bound to a target) do not require Target.attachToTarget.
    }
    return this.sessionId;
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
    browserScope = false,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP socket already closed before sending ${method}`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (!browserScope && this.sessionId) payload.sessionId = this.sessionId;
    const raw = JSON.stringify(payload);
    this.txBytes += Buffer.byteLength(raw, "utf8");
    this.commandsSent += 1;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: Record<string, unknown>) => void,
        reject,
        timer,
      });
      try {
        this.ws.send(raw);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitForEvent(
    method: string,
    timeoutMs = 15_000,
    predicate?: (params: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP socket closed before ${method}`));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.eventWaiters.delete(waiter);
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      const waiter: EventWaiter = { method, ...(predicate ? { predicate } : {}), resolve, reject, timer };
      this.eventWaiters.add(waiter);
    });
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = false, timeoutMs = 15_000): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; type?: string; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, timeoutMs);
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "exception";
      throw new Error(`Runtime.evaluate exception: ${detail}`);
    }
    return res.result?.value as T;
  }

  async navigateAndWait(url: string, timeoutMs = 20_000): Promise<void> {
    await this.send("Page.enable", undefined, timeoutMs);
    const loaded = this.waitForEvent("Page.loadEventFired", timeoutMs);
    await this.send("Page.navigate", { url }, timeoutMs);
    await loaded;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.ws.close(1000, "suite_done");
      } catch {
        // ignore
      }
    }
  }
}

function encodeClientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return Buffer.concat([header, masked]);
}

/**
 * Raw TCP WebSocket client that can call `pauseReading()` to genuinely stop draining the kernel
 * receive buffer, triggering real server-side WebSocket send backpressure.
 */
export class RawSlowWsClient {
  private readonly socket: Socket;
  private closed = false;
  private receivedBytes = 0;
  private closedAtMs: number | undefined;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.receivedBytes += chunk.byteLength;
    });
    socket.on("close", () => {
      this.closed = true;
      this.closedAtMs = performance.now();
    });
    socket.on("error", () => {
      this.closed = true;
      this.closedAtMs ??= performance.now();
    });
  }

  static async connect(
    wsUrl: string,
    headers?: Readonly<Record<string, string>>,
    timeoutMs = 10_000,
  ): Promise<RawSlowWsClient> {
    const parsed = new URL(wsUrl);
    const port = Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
    const host = parsed.hostname;
    const path = `${parsed.pathname}${parsed.search}`;
    const wsKey = randomBytes(16).toString("base64");

    const socket = createConnection({ host, port });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`RawSlowWsClient handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("latin1");
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onData);
        socket.off("error", onError);
        clearTimeout(timer);
        const statusLine = buf.slice(0, buf.indexOf("\r\n"));
        if (!statusLine.includes("101")) {
          socket.destroy();
          reject(new Error(`RawSlowWsClient upgrade rejected: ${statusLine}`));
          return;
        }
        resolve();
      };
      socket.once("error", onError);
      socket.on("data", onData);
      socket.once("connect", () => {
        const lines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${parsed.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
        ];
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            lines.push(`${k}: ${v}`);
          }
        }
        lines.push("", "");
        socket.write(lines.join("\r\n"));
      });
    });

    return new RawSlowWsClient(socket);
  }

  pauseReading(): void {
    this.socket.pause();
  }

  resumeReading(): void {
    this.socket.resume();
  }

  sendText(text: string): boolean {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeClientTextFrame(text));
      return true;
    } catch {
      return false;
    }
  }

  get isClosed(): boolean {
    return this.closed || this.socket.destroyed;
  }

  get bytesRead(): number {
    return this.receivedBytes;
  }

  get closeTimestampMs(): number | undefined {
    return this.closedAtMs;
  }

  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }
}
