// SPDX-License-Identifier: Apache-2.0
import type { ScreencastFrame as LiveViewFrameEvent } from "@belljar/engine/internal";
import type { BelljarBrowser, BrowserSession, OpenSessionOptions } from "@belljar/sdk";
import type { EvalFixtureCluster } from "../fixtures.ts";

export const CDP_FORBIDDEN_ERROR_CODE = -32003;

export interface TortureContext {
  readonly browser: BelljarBrowser;
  readonly cluster: EvalFixtureCluster;
  readonly trackReapedPid: (pid?: number) => void;
  readonly withSession: <T>(
    options: OpenSessionOptions,
    fn: (session: BrowserSession) => Promise<T>,
  ) => Promise<T>;
}

export interface TortureScenario {
  readonly id: number;
  readonly name: string;
  readonly run: (ctx: TortureContext) => Promise<string>;
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export interface EvalWsClient {
  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>>;
  sendRaw(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }>;
  waitEvent(method: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

type BunWebSocketConstructor = new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;

export async function connectEvalCdpWs(url: string, headers?: Record<string, string>): Promise<EvalWsClient> {
  const WsCtor = WebSocket as unknown as BunWebSocketConstructor;
  const ws = headers ? new WsCtor(url, { headers }) : new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket upgrade failed")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<
    number,
    (msg: { result?: Record<string, unknown>; error?: { code: number; message: string } }) => void
  >();
  const eventQueue: Array<{ method: string; params: Record<string, unknown> }> = [];
  const eventWaiters: Array<{ method: string; resolve: (params: Record<string, unknown>) => void }> = [];

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
  });

  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (typeof parsed.id === "number") {
      const fn = pending.get(parsed.id);
      if (fn) {
        pending.delete(parsed.id);
        fn({
          ...(parsed.result ? { result: parsed.result } : {}),
          ...(parsed.error ? { error: parsed.error } : {}),
        });
      }
      return;
    }
    if (parsed.method) {
      const idx = eventWaiters.findIndex((w) => w.method === parsed.method);
      const waiter = idx !== -1 ? eventWaiters.splice(idx, 1)[0] : undefined;
      if (waiter) {
        waiter.resolve(parsed.params ?? {});
      } else {
        eventQueue.push({ method: parsed.method, params: parsed.params ?? {} });
      }
    }
  });

  const sendRaw = (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      const payload: Record<string, unknown> = { id, method };
      if (params) payload.params = params;
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  };

  return {
    sendRaw,
    async send(method, params, sessionId) {
      const res = await sendRaw(method, params, sessionId);
      if (res.error) throw new Error(`CDP ${method} failed (${res.error.code}): ${res.error.message}`);
      return res.result ?? {};
    },
    waitEvent(method, timeoutMs = 3_000) {
      const idx = eventQueue.findIndex((e) => e.method === method);
      const queued = idx !== -1 ? eventQueue.splice(idx, 1)[0] : undefined;
      if (queued) return Promise.resolve(queued.params);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = eventWaiters.findIndex((w) => w.resolve === wrapped);
          if (i !== -1) eventWaiters.splice(i, 1);
          reject(new Error(`Timed out waiting for CDP event ${method}`));
        }, timeoutMs);
        const wrapped = (params: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(params);
        };
        eventWaiters.push({ method, resolve: wrapped });
      });
    },
    closed,
    close() {
      ws.close();
    },
  };
}

export async function readFirstSseFrame(
  streamUrl: string,
  token: string,
  timeoutMs = 5_000,
): Promise<{
  frame: LiveViewFrameEvent;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  abort: () => void;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const res = await fetch(streamUrl, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert(res.status === 200, `Expected SSE 200, got ${res.status}`);
  assert(res.body, "SSE response missing readable body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("SSE stream closed before delivering a frame");
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine) {
          clearTimeout(timer);
          const frame = JSON.parse(dataLine.slice(6)) as LiveViewFrameEvent;
          return { frame, reader, abort: () => controller.abort() };
        }
      }
    }
  } catch (error) {
    clearTimeout(timer);
    controller.abort();
    throw error;
  }
}
