// SPDX-License-Identifier: Apache-2.0

export interface WireMeterMetrics {
  readonly cdpCommands: number;
  readonly cdpBytesIn: number;
  readonly cdpBytesOut: number;
  readonly evalExpressionBytes: number;
  readonly httpRoundTrips: number;
  readonly httpBytesIn: number;
  readonly httpBytesOut: number;
}

export type CdpSendCallback = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
export type HttpFetchCallback = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const EMPTY_METRICS: WireMeterMetrics = Object.freeze({
  cdpCommands: 0,
  cdpBytesIn: 0,
  cdpBytesOut: 0,
  evalExpressionBytes: 0,
  httpRoundTrips: 0,
  httpBytesIn: 0,
  httpBytesOut: 0,
});

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function serializedByteLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return utf8ByteLength(value);
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof URLSearchParams) return utf8ByteLength(value.toString());
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 0 : utf8ByteLength(encoded);
}

function measureEvalExpressionBytes(method: string, params?: Record<string, unknown>): number {
  if (!params) return 0;
  if (method === "Runtime.evaluate" || method === "Runtime.compileScript") {
    return typeof params.expression === "string" ? utf8ByteLength(params.expression) : 0;
  }
  if (method === "Runtime.callFunctionOn") {
    return typeof params.functionDeclaration === "string" ? utf8ByteLength(params.functionDeclaration) : 0;
  }
  if (method === "Page.addScriptToEvaluateOnNewDocument") {
    return typeof params.source === "string" ? utf8ByteLength(params.source) : 0;
  }
  return 0;
}

async function measureRequestBytes(input: string | URL | Request, init?: RequestInit): Promise<number> {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  let bytes = utf8ByteLength(urlStr);

  if (init?.body !== undefined && init.body !== null) {
    if (init.body instanceof Blob) {
      bytes += init.body.size;
    } else {
      bytes += serializedByteLength(init.body);
    }
    return bytes;
  }

  if (input instanceof Request && input.body !== null) {
    const cloned = input.clone();
    const buf = await cloned.arrayBuffer();
    bytes += buf.byteLength;
  }
  return bytes;
}

async function measureResponseBytes(response: Response): Promise<number> {
  if (response.status === 204 || response.status === 304) return 0;
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsed = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  if (response.body === null) return 0;
  const cloned = response.clone();
  const buf = await cloned.arrayBuffer();
  return buf.byteLength;
}

function subtractMetrics(current: WireMeterMetrics, baseline: WireMeterMetrics): WireMeterMetrics {
  return {
    cdpCommands: current.cdpCommands - baseline.cdpCommands,
    cdpBytesIn: current.cdpBytesIn - baseline.cdpBytesIn,
    cdpBytesOut: current.cdpBytesOut - baseline.cdpBytesOut,
    evalExpressionBytes: current.evalExpressionBytes - baseline.evalExpressionBytes,
    httpRoundTrips: current.httpRoundTrips - baseline.httpRoundTrips,
    httpBytesIn: current.httpBytesIn - baseline.httpBytesIn,
    httpBytesOut: current.httpBytesOut - baseline.httpBytesOut,
  };
}

export class WireMeter {
  private cdpCommands = 0;
  private cdpBytesIn = 0;
  private cdpBytesOut = 0;
  private evalExpressionBytes = 0;
  private httpRoundTrips = 0;
  private httpBytesIn = 0;
  private httpBytesOut = 0;
  private sampleBaseline: WireMeterMetrics | null = null;

  snapshot(): WireMeterMetrics {
    return {
      cdpCommands: this.cdpCommands,
      cdpBytesIn: this.cdpBytesIn,
      cdpBytesOut: this.cdpBytesOut,
      evalExpressionBytes: this.evalExpressionBytes,
      httpRoundTrips: this.httpRoundTrips,
      httpBytesIn: this.httpBytesIn,
      httpBytesOut: this.httpBytesOut,
    };
  }

  beginSample(): WireMeterMetrics {
    const baseline = this.snapshot();
    this.sampleBaseline = baseline;
    return baseline;
  }

  endSample(): WireMeterMetrics {
    if (this.sampleBaseline === null) {
      throw new Error("WireMeter.endSample() called without an active beginSample()");
    }
    const delta = subtractMetrics(this.snapshot(), this.sampleBaseline);
    this.sampleBaseline = null;
    return delta;
  }

  diff(baseline: WireMeterMetrics, end?: WireMeterMetrics): WireMeterMetrics {
    return subtractMetrics(end ?? this.snapshot(), baseline);
  }

  recordCdp(method: string, params: Record<string, unknown> | undefined, response: unknown): void {
    this.cdpCommands += 1;
    this.cdpBytesOut += serializedByteLength(params === undefined ? { method } : { method, params });
    this.evalExpressionBytes += measureEvalExpressionBytes(method, params);
    this.cdpBytesIn += serializedByteLength(response);
  }

  recordHttp(bytesOut: number, bytesIn: number): void {
    this.httpRoundTrips += 1;
    this.httpBytesOut += Math.max(0, bytesOut);
    this.httpBytesIn += Math.max(0, bytesIn);
  }

  wrapCdpSend<TSend extends CdpSendCallback>(send: TSend): TSend {
    const wrapped = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      this.cdpCommands += 1;
      this.cdpBytesOut += serializedByteLength(params === undefined ? { method } : { method, params });
      this.evalExpressionBytes += measureEvalExpressionBytes(method, params);
      const response = await send(method, params);
      this.cdpBytesIn += serializedByteLength(response);
      return response;
    };
    return wrapped as TSend;
  }

  wrapFetch(fetchFn: HttpFetchCallback): HttpFetchCallback {
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      this.httpRoundTrips += 1;
      this.httpBytesOut += await measureRequestBytes(input, init);
      const response = await fetchFn(input, init);
      this.httpBytesIn += await measureResponseBytes(response);
      return response;
    };
  }

  reset(): void {
    this.cdpCommands = EMPTY_METRICS.cdpCommands;
    this.cdpBytesIn = EMPTY_METRICS.cdpBytesIn;
    this.cdpBytesOut = EMPTY_METRICS.cdpBytesOut;
    this.evalExpressionBytes = EMPTY_METRICS.evalExpressionBytes;
    this.httpRoundTrips = EMPTY_METRICS.httpRoundTrips;
    this.httpBytesIn = EMPTY_METRICS.httpBytesIn;
    this.httpBytesOut = EMPTY_METRICS.httpBytesOut;
    this.sampleBaseline = null;
  }
}
