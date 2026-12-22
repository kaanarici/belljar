// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { BelljarError, createEmptyResourceByteMap, formatGenerationEtag } from "@belljar/contracts";

export class RemoteHttpError extends Error {
  readonly status: number;
  readonly code: Contracts.WireErrorCode | "network_error";
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(params: {
    status: number;
    code: Contracts.WireErrorCode | "network_error";
    reason?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    requestId?: string;
    message?: string;
  }) {
    super(
      params.message ?? `${params.code}${params.reason ? `: ${params.reason}` : ""} (HTTP ${params.status})`,
    );
    this.name = "RemoteHttpError";
    this.status = params.status;
    this.code = params.code;
    this.reason = params.reason;
    this.retryable = params.retryable;
    this.retryAfterMs = params.retryAfterMs;
    this.requestId = params.requestId;
  }
}

/** A non-2xx daemon reply as `RemoteHttpError`; a body that is not a wire error keeps the HTTP status. */
async function remoteHttpError(res: Response): Promise<RemoteHttpError> {
  let wire: Partial<Contracts.WireErrorBody> | null = null;
  try {
    wire = JSON.parse(await res.text()) as Partial<Contracts.WireErrorBody> | null;
  } catch {
    wire = null;
  }
  const error = wire?.error;
  const retryAfter = Number(res.headers.get("retry-after") ?? Number.NaN);
  const retryAfterMs = error?.retryAfterMs ?? (Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined);
  return new RemoteHttpError({
    status: res.status,
    code: error?.code ?? "internal_error",
    ...(error?.reason ? { reason: error.reason } : {}),
    ...(error?.message ? { message: error.message } : {}),
    ...(error?.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(error?.requestId ? { requestId: error.requestId } : {}),
  });
}

export class UnsupportedRemoteOperationError extends Error {
  readonly code = "unsupported_remote_operation" as const;
  readonly operation: string;

  constructor(operation: string) {
    super(
      `Operation "${operation}" is not supported on remote browser sessions (unsupported_remote_operation)`,
    );
    this.name = "UnsupportedRemoteOperationError";
    this.operation = operation;
  }
}

interface RemoteCall {
  handle: string;
  leaseId: string;
  generation: number;
  bearerToken: string;
}
export interface DispatchCall<K extends Contracts.OpName> extends RemoteCall {
  op: K;
  args: Contracts.OpMap[K]["args"];
  idempotencyKey?: string;
  stateCursor?: Contracts.ControlStateCursor;
  catalogVersion?: string;
}
export interface IssueCall extends RemoteCall {
  request: Extract<Contracts.ControlRequest, { op: "issue" }>;
  idempotencyKey?: string;
}
export interface RevokeCall extends RemoteCall {
  grantId: string;
}
export interface RotateProxyCall extends RemoteCall {
  request: Contracts.RotateProxyRequest;
}
const STATE_VIEW_OPS = new Set<Contracts.OpName>(["goto", "act", "run", "tabOpen", "tabSwitch", "tabClose"]);

function cursorOf(view: Contracts.ControlStateView): Contracts.ControlStateCursor {
  return {
    actions: view.flightTrace.actions.length,
    networkReceipts: view.networkReceipts.length,
    flightNetwork: view.flightTrace.network.length,
    apiExchanges: view.apiExchanges?.length ?? 0,
  };
}

function cursorsEqual(a: Contracts.ControlStateCursor, b: Contracts.ControlStateCursor): boolean {
  return (
    a.actions === b.actions &&
    a.networkReceipts === b.networkReceipts &&
    a.flightNetwork === b.flightNetwork &&
    a.apiExchanges === b.apiExchanges
  );
}

function cloneEgressMeteringStats(stats: Contracts.EgressMeteringStats): Contracts.EgressMeteringStats {
  return {
    ...stats,
    bytesByResourceType: { ...stats.bytesByResourceType },
    ...(stats.failoverReasons ? { failoverReasons: [...stats.failoverReasons] } : {}),
  };
}

/** Appends a daemon tail delta onto a view whose lengths equal `delta.base`. */
function applyStateDelta(
  view: Contracts.ControlStateView,
  delta: Contracts.ControlStateDelta,
): Contracts.ControlStateView {
  const {
    lastMainDocumentStatus: _status,
    truncated: _truncated,
    egressMeteringStats: _egress,
    ...rest
  } = view;
  const egressMeteringStats = delta.egressMeteringStats ?? view.egressMeteringStats;
  const exchanges =
    view.apiExchanges || delta.apiExchanges
      ? [...(view.apiExchanges ?? []), ...(delta.apiExchanges ?? [])]
      : undefined;
  return {
    ...rest,
    networkReceipts: [...view.networkReceipts, ...delta.networkReceipts],
    bytesByResourceType: { ...delta.bytesByResourceType },
    ...(egressMeteringStats ? { egressMeteringStats: cloneEgressMeteringStats(egressMeteringStats) } : {}),
    ...(delta.lastMainDocumentStatus !== undefined
      ? { lastMainDocumentStatus: delta.lastMainDocumentStatus }
      : {}),
    flightTrace: {
      ...view.flightTrace,
      actions: [...view.flightTrace.actions, ...delta.actions],
      network: [...view.flightTrace.network, ...delta.flightNetwork],
      bytesByResourceType: { ...delta.bytesByResourceType },
      terminalOutcome: delta.terminalOutcome,
    },
    ...(exchanges ? { apiExchanges: exchanges } : {}),
    ...(delta.truncated ? { truncated: true } : {}),
  };
}

interface RemoteTransport {
  /** Daemon origin for the lease's plain HTTP routes (recording export streams bytes, not op JSON). */
  readonly baseOrigin?: string;
  /** The provider's injected fetch for those routes; global `fetch` when the provider exposes none. */
  readonly fetchImpl?: typeof globalThis.fetch;
  dispatchRemoteOp<K extends Contracts.OpName>(params: DispatchCall<K>): Promise<Contracts.OpReply<K>>;
  issueControlGrant(params: IssueCall): Promise<Contracts.ControlIssueReply>;
  revokeControlGrant(params: RevokeCall): Promise<void>;
  rotateProxy?(params: RotateProxyCall): Promise<Contracts.RotateProxyReply>;
}
export class RemoteBrowserControl implements Contracts.BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly role: Contracts.ControlRole;
  readonly secretsSupported: boolean;
  readonly handle: string;
  readonly sessionGrant: Contracts.GrantWire;
  private readonly provider: RemoteTransport;
  private latestMeta: Contracts.SessionMetaDelta;
  private cachedStateView: Contracts.ControlStateView | null = null;
  private cachedStateViewSeq = -1;
  /** False after a delta could not be applied: the next state op omits its cursor and resyncs a full view. */
  private cursorTrusted = true;
  /** False once the daemon rejected `stateCursor` (pre-delta daemons decode op bodies strictly). */
  private cursorSupported = true;
  private lastActionReceipt: Contracts.ActionReceipt | null = null;
  private lastNavigateStatus: number | undefined;
  private pendingTraceStart: Promise<unknown> | null = null;
  private closed = false;

  constructor(params: {
    leaseId: string;
    generation: number;
    capability: Contracts.ControlCapability;
    role: Contracts.ControlRole;
    handle: string;
    sessionGrant: Contracts.GrantWire;
    initialMeta: Contracts.SessionMetaDelta;
    secretsSupported?: boolean;
    provider: RemoteTransport;
  }) {
    this.leaseId = params.leaseId;
    this.generation = params.generation;
    this.capability = params.capability;
    this.role = params.role;
    this.secretsSupported = params.secretsSupported === true;
    this.handle = params.handle;
    this.sessionGrant = params.sessionGrant;
    this.latestMeta = params.initialMeta;
    this.provider = params.provider;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get meta(): Contracts.SessionMetaDelta {
    return this.latestMeta;
  }

  private remoteCall(): RemoteCall {
    return {
      handle: this.handle,
      leaseId: this.leaseId,
      generation: this.generation,
      bearerToken: this.sessionGrant.token,
    };
  }
  setPendingTraceStart(promise: Promise<unknown>): void {
    this.pendingTraceStart = promise;
  }

  async callOp<K extends Contracts.OpName>(
    op: K,
    args: Contracts.OpMap[K]["args"],
    idempotencyKey?: string,
    catalogVersion?: string,
  ): Promise<Contracts.OpReply<K>> {
    if (this.closed) throw new Error(`RemoteBrowserControl for lease ${this.leaseId} is closed`);
    const pending = this.pendingTraceStart;
    if (pending) {
      try {
        await pending;
      } catch (error) {
        if (error instanceof BelljarError) throw error;
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(`Trace recording failed to start before ${op}(): ${msg}`, { cause: error });
      } finally {
        if (this.pendingTraceStart === pending) this.pendingTraceStart = null;
      }
    }
    const cached = this.cachedStateView;
    const stateCursor =
      STATE_VIEW_OPS.has(op) && cached && !cached.truncated && this.cursorTrusted && this.cursorSupported
        ? cursorOf(cached)
        : undefined;
    const send = (cursor?: Contracts.ControlStateCursor) =>
      this.provider.dispatchRemoteOp({
        ...this.remoteCall(),
        op,
        args,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(cursor ? { stateCursor: cursor } : {}),
        ...(catalogVersion ? { catalogVersion } : {}),
      });
    let reply: Contracts.OpReply<K>;
    try {
      reply = await send(stateCursor);
    } catch (error) {
      // The daemon refused the body at decode time, before running the op, so resending without it is safe.
      if (
        !stateCursor ||
        !(error instanceof RemoteHttpError) ||
        error.reason !== "unknown_field:stateCursor"
      ) {
        throw error;
      }
      this.cursorSupported = false;
      reply = await send();
    }
    if (reply.meta.seq >= this.latestMeta.seq) this.latestMeta = reply.meta;
    this.absorbState(reply, op);
    return reply;
  }

  private absorbState<K extends Contracts.OpName>(reply: Contracts.OpReply<K>, op: K): void {
    if (reply.meta.seq < this.cachedStateViewSeq) return;
    const view =
      reply.stateView ?? (op === "controlTrace" ? (reply.value as Contracts.ControlStateView) : undefined);
    if (view) {
      this.cachedStateView = view;
      this.cachedStateViewSeq = reply.meta.seq;
      this.cursorTrusted = true;
      return;
    }
    const delta = reply.stateDelta;
    if (!delta) return;
    const cached = this.cachedStateView;
    if (cached && !cached.truncated && cursorsEqual(cursorOf(cached), delta.base)) {
      this.cachedStateView = applyStateDelta(cached, delta);
      this.cachedStateViewSeq = reply.meta.seq;
    } else {
      this.cursorTrusted = false;
    }
  }

  /** `/v1/leases/{handle}{subPath}` on the lease's daemon with the session grant; non-2xx throws `RemoteHttpError`. */
  async leaseRequest(
    subPath: string,
    init: {
      operation: string;
      method: "GET" | "POST" | "DELETE";
      headers?: Record<string, string>;
      body?: BodyInit;
    },
  ): Promise<Response> {
    const origin = this.provider.baseOrigin;
    if (!origin) throw new UnsupportedRemoteOperationError(init.operation);
    const fetchImpl = this.provider.fetchImpl ?? globalThis.fetch;
    const res = await fetchImpl(`${origin}/v1/leases/${encodeURIComponent(this.handle)}${subPath}`, {
      method: init.method,
      redirect: "error",
      headers: { authorization: `Bearer ${this.sessionGrant.token}`, ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    if (res.ok) return res;
    throw await remoteHttpError(res);
  }

  recordingRequest(subPath: string, method: "GET" | "POST", body?: object): Promise<Response> {
    return this.leaseRequest(`/live/recording${subPath}`, {
      operation: "recording",
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  }

  traceRequest(
    subPath: string,
    init: { method: "GET" | "POST"; body?: unknown; ifMatch?: boolean },
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.ifMatch) headers["if-match"] = formatGenerationEtag(this.generation);
    return this.leaseRequest(`/traces${subPath}`, {
      operation: "trace",
      method: init.method,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async issueControlGrant(
    request: Extract<Contracts.ControlRequest, { op: "issue" }>,
    idempotencyKey?: string,
  ): Promise<Contracts.ControlIssueReply> {
    return this.provider.issueControlGrant({
      ...this.remoteCall(),
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  async revokeControlGrant(grantId: string): Promise<void> {
    await this.provider.revokeControlGrant({
      ...this.remoteCall(),
      grantId,
    });
  }

  async rotateProxy(request: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply> {
    if (this.closed) throw new Error(`RemoteBrowserControl for lease ${this.leaseId} is closed`);
    if (!this.provider.rotateProxy) throw new UnsupportedRemoteOperationError("rotateProxy");
    return await this.provider.rotateProxy({ ...this.remoteCall(), request });
  }

  async navigate(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    const reply = await this.callOp("goto", { url, ...(options ? { options } : {}) }, randomUUID());
    this.lastActionReceipt = reply.value.receipt;
    this.lastNavigateStatus = reply.value.status;
    // Legacy daemons omit stateView: drop older evidence so a blocked nav never shows a prior "ok" trace.
    if (!reply.stateView && !reply.stateDelta && reply.meta.seq > this.cachedStateViewSeq) {
      this.cachedStateView = null;
      this.cachedStateViewSeq = reply.meta.seq;
    }
    return reply.value;
  }

  async evaluateIsolated<T = unknown>(expression: string): Promise<T> {
    const reply = await this.callOp("controlEvaluateIsolated", { expression });
    return reply.value as T;
  }

  async waitForSelector(selector: string, timeoutMs?: number): Promise<boolean> {
    const reply = await this.callOp("controlWaitForSelector", {
      selector,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return reply.value;
  }

  async queryText(selector: string): Promise<string | null> {
    const reply = await this.callOp("controlQueryText", { selector });
    return reply.value;
  }

  async screenshot(): Promise<Uint8Array> {
    const reply = await this.callOp("controlScreenshot", {});
    return new Uint8Array(Buffer.from(reply.value.base64, "base64"));
  }

  async refreshStateView(): Promise<Contracts.ControlStateView> {
    const reply = await this.callOp("controlTrace", {});
    return this.cachedStateView ?? reply.value;
  }

  networkReceipts(): Contracts.NetworkReceipt[] {
    return this.cachedStateView ? [...this.cachedStateView.networkReceipts] : [];
  }

  apiExchanges(): Contracts.CapturedApiExchange[] {
    return this.cachedStateView?.apiExchanges ? [...this.cachedStateView.apiExchanges] : [];
  }

  bytesByResourceType(): Record<Contracts.ResourceType, number> {
    return { ...(this.cachedStateView?.bytesByResourceType ?? createEmptyResourceByteMap()) };
  }

  getEgressMeteringStats(): Contracts.EgressMeteringStats | null {
    return this.cachedStateView?.egressMeteringStats
      ? cloneEgressMeteringStats(this.cachedStateView.egressMeteringStats)
      : null;
  }

  getLastMainDocumentStatus(): number | undefined {
    return this.cachedStateView?.lastMainDocumentStatus ?? this.lastNavigateStatus;
  }

  flightTrace(): Contracts.FlightTrace {
    if (this.cachedStateView) return this.cachedStateView.flightTrace;
    const last = this.lastActionReceipt;
    return {
      leaseId: this.leaseId,
      generation: this.generation,
      principalId: "",
      startedAtMs: last?.startedAtMs ?? 0,
      actions: last ? [last] : [],
      network: [],
      bytesByResourceType: createEmptyResourceByteMap(),
      terminalOutcome: last?.outcome ?? "ok",
    };
  }

  /** Closes the client adapter only; does NOT end the remote lease (end() is the retirement authority). */
  async close(): Promise<void> {
    this.closed = true;
  }
}
