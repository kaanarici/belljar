// SPDX-License-Identifier: Apache-2.0

interface Pending {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Waiter {
  readonly method: string;
  readonly sessionId?: string;
  readonly resolve: (params: Record<string, unknown>) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface WsWireStats {
  readonly txBytes: number;
  readonly rxBytes: number;
  readonly commandsSent: number;
  readonly eventsReceived: number;
}

/**
 * Multi-session WebSocket CDP client with explicit `sessionId` routing, persistent
 * event listeners (for screencast), and exact wire-byte counters.
 */
export class MultiSessionWsCdp {
  private readonly pending = new Map<number, Pending>();
  private readonly waiters = new Set<Waiter>();
  private readonly listeners = new Map<
    string,
    Set<(params: Record<string, unknown>, sessionId?: string) => void>
  >();
  private nextId = 1;
  private txBytes = 0;
  private rxBytes = 0;
  private commandsSent = 0;
  private eventsReceived = 0;
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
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
          const err = msg.error as { code?: number; message?: string };
          p.reject(new Error(`CDP error ${err.code ?? -1}: ${err.message ?? "unknown"}`));
        } else {
          p.resolve((msg.result as Record<string, unknown>) ?? {});
        }
        return;
      }
      if (typeof msg.method === "string") {
        this.eventsReceived += 1;
        const params = (msg.params as Record<string, unknown>) ?? {};
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
        for (const w of [...this.waiters]) {
          if (w.method === msg.method && (w.sessionId === undefined || w.sessionId === sid)) {
            this.waiters.delete(w);
            clearTimeout(w.timer);
            w.resolve(params);
          }
        }
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(params, sid);
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      this.closed = true;
      const err = new Error(`WS closed (code=${ev.code}, reason=${ev.reason || "none"})`);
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
    });
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<MultiSessionWsCdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`WS connect timeout (${url})`));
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
          reject(new Error(`WS error (${url})`));
        },
        { once: true },
      );
      ws.addEventListener(
        "close",
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`WS closed before open (code=${ev.code})`));
        },
        { once: true },
      );
    });
    return new MultiSessionWsCdp(ws);
  }

  onEvent(method: string, fn: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  waitForEvent(method: string, sessionId?: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        method,
        ...(sessionId !== undefined ? { sessionId } : {}),
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for ${method}`));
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
    if (this.closed) return Promise.reject(new Error("WS CDP client closed"));
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;
    const raw = JSON.stringify(payload);
    this.txBytes += Buffer.byteLength(raw, "utf8");
    this.commandsSent += 1;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: Record<string, unknown>) => void,
        reject,
        timer,
      });
      this.ws.send(raw);
    });
  }

  stats(): WsWireStats {
    return {
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
      commandsSent: this.commandsSent,
      eventsReceived: this.eventsReceived,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}
