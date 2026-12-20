// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const NANO_USD_PER_USD = 1_000_000_000n;

export type ErrorCode =
  | "budget_exhausted"
  | "budget_unavailable"
  | "model_unavailable"
  | "run_paused"
  | "run_stopped"
  | "request_cancelled";

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
}

export function createTraceContext(traceparentHeader?: string): TraceContext {
  if (traceparentHeader) {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(traceparentHeader.trim());
    if (match?.[1] && match[2]) {
      return { traceId: match[1], spanId: match[2], traceparent: traceparentHeader.trim() };
    }
  }
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
}

export interface JsonLogRecord {
  readonly ts_ms: number;
  readonly level: "info" | "warn" | "error";
  readonly trace_id: string;
  readonly traceparent: string;
  readonly session: string;
  readonly run: string;
  readonly project: string;
  readonly code: string;
  readonly detail?: Record<string, unknown>;
}

export interface RunEventRecord {
  readonly seq: number;
  readonly ts_ms: number;
  readonly type: string;
  readonly trace_id: string;
  readonly traceparent: string;
  readonly project: string;
  readonly run: string;
  readonly code?: string;
  readonly detail?: Record<string, unknown>;
}

export interface MetricErrorSample {
  readonly ts_ms: number;
  readonly code: ErrorCode;
  readonly project: string;
  readonly run: string;
  readonly trace_id: string;
}

/**
 * Three independent observability sinks (R53):
 * 1. Structured JSON logs (also optionally appended to an NDJSON file in scratch dir)
 * 2. Prometheus counters with per-error trace_id exemplars
 * 3. Append-only run event log
 */
export class ObservabilitySinks {
  readonly logs: JsonLogRecord[] = [];
  readonly events: RunEventRecord[] = [];
  readonly metricErrorSamples: MetricErrorSample[] = [];
  readonly errorCounters = new Map<string, number>();
  private seq = 0;
  private warningsTotal = 0;
  private refusalsTotal = 0;
  private readonly logFilePath: string | undefined;

  constructor(logFilePath?: string) {
    this.logFilePath = logFilePath;
    if (logFilePath) {
      writeFileSync(logFilePath, "", "utf8");
    }
  }

  recordError(params: {
    trace: TraceContext;
    project: string;
    run: string;
    session: string;
    code: ErrorCode;
    detail?: Record<string, unknown>;
  }): void {
    const ts_ms = Date.now();
    const logEntry: JsonLogRecord = {
      ts_ms,
      level: "error",
      trace_id: params.trace.traceId,
      traceparent: params.trace.traceparent,
      session: params.session,
      run: params.run,
      project: params.project,
      code: params.code,
      detail: params.detail,
    };
    this.logs.push(logEntry);
    if (this.logFilePath) {
      appendFileSync(this.logFilePath, `${JSON.stringify(logEntry)}\n`, "utf8");
    }

    const counterKey = `${params.code}|${params.project}|${params.run}`;
    this.errorCounters.set(counterKey, (this.errorCounters.get(counterKey) ?? 0) + 1);
    if (params.code === "budget_exhausted" || params.code === "budget_unavailable") {
      this.refusalsTotal += 1;
    }
    this.metricErrorSamples.push({
      ts_ms,
      code: params.code,
      project: params.project,
      run: params.run,
      trace_id: params.trace.traceId,
    });

    this.seq += 1;
    this.events.push({
      seq: this.seq,
      ts_ms,
      type: "op.error",
      trace_id: params.trace.traceId,
      traceparent: params.trace.traceparent,
      project: params.project,
      run: params.run,
      code: params.code,
      detail: params.detail,
    });
  }

  recordEvent(params: {
    trace: TraceContext;
    type: string;
    project: string;
    run: string;
    session?: string;
    code?: string;
    level?: "info" | "warn";
    detail?: Record<string, unknown>;
  }): void {
    const ts_ms = Date.now();
    if (params.type === "budget.warning") {
      this.warningsTotal += 1;
    }
    const logEntry: JsonLogRecord = {
      ts_ms,
      level: params.level ?? (params.type === "budget.warning" ? "warn" : "info"),
      trace_id: params.trace.traceId,
      traceparent: params.trace.traceparent,
      session: params.session ?? "s_local",
      run: params.run,
      project: params.project,
      code: params.code ?? params.type,
      detail: params.detail,
    };
    this.logs.push(logEntry);
    if (this.logFilePath) {
      appendFileSync(this.logFilePath, `${JSON.stringify(logEntry)}\n`, "utf8");
    }

    this.seq += 1;
    this.events.push({
      seq: this.seq,
      ts_ms,
      type: params.type,
      trace_id: params.trace.traceId,
      traceparent: params.trace.traceparent,
      project: params.project,
      run: params.run,
      code: params.code,
      detail: params.detail,
    });
  }

  renderPrometheus(): string {
    const lines: string[] = [
      "# HELP belljar_budget_warnings_total Total budget warning events emitted",
      "# TYPE belljar_budget_warnings_total counter",
      `belljar_budget_warnings_total ${this.warningsTotal}`,
      "# HELP belljar_budget_refusals_total Total budget refusals",
      "# TYPE belljar_budget_refusals_total counter",
      `belljar_budget_refusals_total ${this.refusalsTotal}`,
      "# HELP belljar_errors_total Errors by class with trace_id exemplar",
      "# TYPE belljar_errors_total counter",
    ];
    for (const [key, count] of this.errorCounters.entries()) {
      const [code, project, run] = key.split("|");
      const latest = [...this.metricErrorSamples]
        .reverse()
        .find((s) => s.code === code && s.project === project && s.run === run);
      const exemplar = latest ? ` # {trace_id="${latest.trace_id}"} 1` : "";
      lines.push(`belljar_errors_total{code="${code}",project="${project}",run="${run}"} ${count}${exemplar}`);
    }
    return `${lines.join("\n")}\n`;
  }

  verifyErrorTraceCorrelation(): {
    totalErrors: number;
    matchedAcrossAll3: number;
    mismatches: number;
  } {
    const errorLogs = this.logs.filter((l) => l.level === "error");
    const errorEvents = this.events.filter((e) => e.type === "op.error");

    const logCounts = new Map<string, number>();
    for (const l of errorLogs) {
      if (!l.trace_id) continue;
      const k = `${l.trace_id}|${l.code}`;
      logCounts.set(k, (logCounts.get(k) ?? 0) + 1);
    }
    const eventCounts = new Map<string, number>();
    for (const e of errorEvents) {
      if (!e.trace_id || !e.code) continue;
      const k = `${e.trace_id}|${e.code}`;
      eventCounts.set(k, (eventCounts.get(k) ?? 0) + 1);
    }
    const metricCounts = new Map<string, number>();
    for (const m of this.metricErrorSamples) {
      if (!m.trace_id) continue;
      const k = `${m.trace_id}|${m.code}`;
      metricCounts.set(k, (metricCounts.get(k) ?? 0) + 1);
    }

    const allKeys = new Set([...logCounts.keys(), ...eventCounts.keys(), ...metricCounts.keys()]);
    let totalErrors = 0;
    let matchedAcrossAll3 = 0;
    let mismatches = 0;
    for (const k of allKeys) {
      const lc = logCounts.get(k) ?? 0;
      const ec = eventCounts.get(k) ?? 0;
      const mc = metricCounts.get(k) ?? 0;
      const mx = Math.max(lc, ec, mc);
      totalErrors += mx;
      if (lc === ec && ec === mc && lc > 0) {
        matchedAcrossAll3 += lc;
      } else {
        mismatches += mx;
      }
    }
    return { totalErrors, matchedAcrossAll3, mismatches };
  }
}

export interface ModelRate {
  readonly inNanoUsdPerToken: bigint;
  readonly outNanoUsdPerToken: bigint;
}

export interface ProxyRate {
  readonly nanoUsdPerByte: bigint;
}

/**
 * Exact-key operator-owned pricing table (R54). Never prefix-matches model or proxy names.
 * Example: $1.00 / 1M tokens = 1,000 nano-USD / token (exact integer).
 */
export class PricingTable {
  private readonly models = new Map<string, ModelRate>();
  private readonly proxies = new Map<string, ProxyRate>();

  setModelRate(exactModelId: string, rate: ModelRate): void {
    this.models.set(exactModelId, rate);
  }

  setProxyRate(exactProxyName: string, rate: ProxyRate): void {
    this.proxies.set(exactProxyName, rate);
  }

  priceModel(
    exactModelId: string,
    promptTokens: number,
    completionTokens: number,
  ): { costNanoUsd: bigint; unpriced: boolean } {
    const rate = this.models.get(exactModelId);
    if (!rate) return { costNanoUsd: 0n, unpriced: true };
    const cost =
      BigInt(promptTokens) * rate.inNanoUsdPerToken + BigInt(completionTokens) * rate.outNanoUsdPerToken;
    return { costNanoUsd: cost, unpriced: false };
  }

  priceProxy(exactProxyName: string, bytes: number): { costNanoUsd: bigint; unpriced: boolean } {
    const rate = this.proxies.get(exactProxyName);
    if (!rate) return { costNanoUsd: 0n, unpriced: true };
    return { costNanoUsd: BigInt(bytes) * rate.nanoUsdPerByte, unpriced: false };
  }
}

export interface ModelStubStats {
  readonly name: string;
  readonly totalRequests: number;
  readonly committedRequests: number;
  readonly abortedRequests: number;
  readonly probeRequests: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly byModel: Record<string, { requests: number; promptTokens: number; completionTokens: number }>;
}

interface ChatCompletionRequest {
  model: string;
  max_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  delay_ms?: number;
  messages?: Array<{ role: string; content: string }>;
}

/**
 * Local OpenAI-compatible stub endpoint with authoritative counters and abort handling.
 * Supports GET /v1/models (capability probe) and POST /v1/chat/completions.
 */
export class ModelStubServer {
  private server: Server | null = null;
  private port = 0;
  private totalRequests = 0;
  private committedRequests = 0;
  private abortedRequests = 0;
  private probeRequests = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private readonly byModel = new Map<string, { requests: number; promptTokens: number; completionTokens: number }>();
  private readonly receipts = new Map<string, { promptTokens: number; completionTokens: number }>();
  private defaultDelayMs = 0;

  constructor(
    readonly name: string,
    private readonly advertisedModels: readonly string[],
  ) {}

  setDefaultDelayMs(ms: number): void {
    this.defaultDelayMs = ms;
  }

  async start(): Promise<{ origin: string; port: number }> {
    if (this.server) return { origin: this.origin, port: this.port };
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr) {
          reject(new Error(`ModelStubServer(${this.name}) failed to bind`));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    this.server = server;
    return { origin: this.origin, port: this.port };
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  getStats(): ModelStubStats {
    const byModel: Record<string, { requests: number; promptTokens: number; completionTokens: number }> = {};
    for (const [k, v] of this.byModel.entries()) {
      byModel[k] = { ...v };
    }
    return {
      name: this.name,
      totalRequests: this.totalRequests,
      committedRequests: this.committedRequests,
      abortedRequests: this.abortedRequests,
      probeRequests: this.probeRequests,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.promptTokens + this.completionTokens,
      byModel,
    };
  }

  resetCounters(): void {
    this.totalRequests = 0;
    this.committedRequests = 0;
    this.abortedRequests = 0;
    this.probeRequests = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.byModel.clear();
    this.receipts.clear();
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/v1/models") {
      this.probeRequests += 1;
      const body = JSON.stringify({
        object: "list",
        data: this.advertisedModels.map((id) => ({ id, object: "model", owned_by: this.name })),
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (req.method === "POST" && url === "/v1/chat/completions") {
      this.totalRequests += 1;
      let aborted = false;
      const onClose = () => {
        if (!res.writableEnded) {
          aborted = true;
        }
      };
      res.once("close", onClose);

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      if (aborted) {
        this.abortedRequests += 1;
        return;
      }

      let parsed: ChatCompletionRequest;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatCompletionRequest;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }

      const delayMs = parsed.delay_ms ?? this.defaultDelayMs;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const onDelayAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            res.off("close", onDelayAbort);
            resolve();
          }, delayMs);
          res.once("close", onDelayAbort);
        });
      }

      if (aborted || res.destroyed) {
        this.abortedRequests += 1;
        return;
      }

      const idemKey = String(req.headers["idempotency-key"] ?? "");
      const model = parsed.model || this.advertisedModels[0] || "unknown";
      const promptTokens = parsed.prompt_tokens ?? 40;
      const maxTokens = parsed.max_tokens ?? 60;
      const completionTokens = Math.min(parsed.completion_tokens ?? maxTokens, maxTokens);

      const existing = idemKey ? this.receipts.get(idemKey) : undefined;
      let finalPrompt = promptTokens;
      let finalCompletion = completionTokens;
      if (existing) {
        finalPrompt = existing.promptTokens;
        finalCompletion = existing.completionTokens;
      } else {
        this.committedRequests += 1;
        this.promptTokens += promptTokens;
        this.completionTokens += completionTokens;
        const entry = this.byModel.get(model) ?? { requests: 0, promptTokens: 0, completionTokens: 0 };
        entry.requests += 1;
        entry.promptTokens += promptTokens;
        entry.completionTokens += completionTokens;
        this.byModel.set(model, entry);
        if (idemKey) {
          this.receipts.set(idemKey, { promptTokens, completionTokens });
        }
      }

      const payload = JSON.stringify({
        id: `chatcmpl_${this.name}_${this.committedRequests}`,
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: finalPrompt,
          completion_tokens: finalCompletion,
          total_tokens: finalPrompt + finalCompletion,
        },
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  }
}

export interface OriginStubStats {
  readonly requests: number;
  readonly servedBytes: number;
}

/** Local deterministic origin server for proxy byte-metering tests. */
export class OriginStubServer {
  private server: Server | null = null;
  private port = 0;
  private requests = 0;
  private servedBytes = 0;

  async start(): Promise<{ origin: string; port: number }> {
    const server = createServer((req, res) => {
      this.requests += 1;
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const n = Math.max(0, Number(u.searchParams.get("n") ?? "1024"));
      const delayMs = Math.max(0, Number(u.searchParams.get("delay_ms") ?? "0"));
      const blockSize = 1024;
      const payload = Buffer.alloc(n, 0x61);

      let aborted = false;
      const onClose = () => {
        if (!res.writableEnded) aborted = true;
      };
      res.once("close", onClose);

      const send = () => {
        if (aborted || res.destroyed) return;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(n),
        });
        let offset = 0;
        const pump = () => {
          while (offset < n && !aborted && !res.destroyed) {
            const slice = payload.subarray(offset, Math.min(offset + blockSize, n));
            offset += slice.byteLength;
            this.servedBytes += slice.byteLength;
            if (!res.write(slice)) {
              res.once("drain", pump);
              return;
            }
          }
          if (!aborted && !res.destroyed) {
            res.end();
          }
        };
        pump();
      };

      if (delayMs > 0) {
        const timer = setTimeout(send, delayMs);
        res.once("close", () => clearTimeout(timer));
      } else {
        send();
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr) {
          reject(new Error("OriginStubServer failed to bind"));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    this.server = server;
    return { origin: this.origin, port: this.port };
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  getStats(): OriginStubStats {
    return { requests: this.requests, servedBytes: this.servedBytes };
  }

  resetCounters(): void {
    this.requests = 0;
    this.servedBytes = 0;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface ProxyMeterStats {
  readonly requests: number;
  readonly forwardedBytes: number;
  readonly refusedBlocks: number;
  readonly abortedRequests: number;
}

export type ProxyBlockGate = (params: {
  idempotencyKey: string;
  project: string;
  run: string;
  session: string;
  proxyName: string;
  bytes: number;
  trace: TraceContext;
}) => Promise<{ ok: true; commit: (actualBytes: number) => Promise<void> } | { ok: false; code: ErrorCode }>;

/**
 * Local metered HTTP proxy. Before forwarding each response chunk, checks the budget gate
 * (R55: checked before spending, never after). Tracks exact forwarded bytes independently.
 */
export class MeteredProxyServer {
  private server: Server | null = null;
  private port = 0;
  private requests = 0;
  private forwardedBytes = 0;
  private refusedBlocks = 0;
  private abortedRequests = 0;
  private gate: ProxyBlockGate | null = null;

  constructor(readonly proxyName: string) {}

  setGate(gate: ProxyBlockGate): void {
    this.gate = gate;
  }

  async start(): Promise<{ origin: string; port: number }> {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr) {
          reject(new Error("MeteredProxyServer failed to bind"));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    this.server = server;
    return { origin: this.origin, port: this.port };
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  getStats(): ProxyMeterStats {
    return {
      requests: this.requests,
      forwardedBytes: this.forwardedBytes,
      refusedBlocks: this.refusedBlocks,
      abortedRequests: this.abortedRequests,
    };
  }

  resetCounters(): void {
    this.requests = 0;
    this.forwardedBytes = 0;
    this.refusedBlocks = 0;
    this.abortedRequests = 0;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.requests += 1;
    const gate = this.gate;
    if (!gate) {
      res.writeHead(500);
      res.end("missing gate");
      return;
    }

    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const target = u.searchParams.get("target");
    const project = String(req.headers["x-project-id"] ?? "default");
    const run = String(req.headers["x-run-id"] ?? "r_default");
    const session = String(req.headers["x-session-id"] ?? "s_default");
    const idemBase = String(req.headers["idempotency-key"] ?? randomBytes(8).toString("hex"));
    const trace = createTraceContext(
      typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
    );

    if (!target) {
      res.writeHead(400);
      res.end("missing target");
      return;
    }

    const upstreamAbort = new AbortController();
    let clientClosed = false;
    res.once("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        upstreamAbort.abort();
      }
    });

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(target, { signal: upstreamAbort.signal });
    } catch {
      this.abortedRequests += 1;
      if (!res.headersSent) {
        res.writeHead(502);
        res.end("upstream_error");
      }
      return;
    }

    const reader = upstreamRes.body?.getReader();
    if (!reader) {
      res.writeHead(upstreamRes.status);
      res.end();
      return;
    }

    let headersSent = false;
    let blockIndex = 0;
    try {
      while (true) {
        if (clientClosed || res.destroyed) {
          this.abortedRequests += 1;
          await reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const blockKey = `${idemBase}:blk:${blockIndex}`;
        blockIndex += 1;
        const decision = await gate({
          idempotencyKey: blockKey,
          project,
          run,
          session,
          proxyName: this.proxyName,
          bytes: value.byteLength,
          trace,
        });

        if (!decision.ok) {
          this.refusedBlocks += 1;
          await reader.cancel().catch(() => {});
          if (!headersSent) {
            res.writeHead(402, {
              "content-type": "application/json",
              "x-error-code": decision.code,
              "x-trace-id": trace.traceId,
            });
            res.end(JSON.stringify({ error: decision.code, trace_id: trace.traceId }));
          } else {
            res.destroy();
          }
          return;
        }

        if (clientClosed || res.destroyed) {
          this.abortedRequests += 1;
          await decision.commit(0);
          await reader.cancel().catch(() => {});
          return;
        }

        if (!headersSent) {
          res.writeHead(upstreamRes.status, {
            "content-type": upstreamRes.headers.get("content-type") ?? "application/octet-stream",
            "x-trace-id": trace.traceId,
          });
          headersSent = true;
        }

        await new Promise<void>((resolve) => {
          const ok = res.write(value, () => resolve());
          if (!ok) res.once("drain", resolve);
        });
        this.forwardedBytes += value.byteLength;
        await decision.commit(value.byteLength);
      }
      if (!headersSent) {
        res.writeHead(upstreamRes.status, { "x-trace-id": trace.traceId });
      }
      res.end();
    } catch {
      this.abortedRequests += 1;
      await reader.cancel().catch(() => {});
      if (!res.destroyed) res.destroy();
    }
  }
}

export interface PercentileStats {
  readonly n: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
}

export function computePercentiles(samples: readonly number[]): PercentileStats {
  if (samples.length === 0) {
    return { n: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return {
    n: sorted.length,
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(pick(0.5)),
    p95Ms: round(pick(0.95)),
    p99Ms: round(pick(0.99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    meanMs: round(sum / sorted.length),
  };
}
