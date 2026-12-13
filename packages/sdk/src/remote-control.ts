// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { createEmptyResourceByteMap } from "@belljar/contracts";

export class RemoteHttpError extends Error {
  readonly status: number;
  readonly code: Contracts.WireErrorCode | "network_error";
  readonly reason?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(params: {
    status: number;
    code: Contracts.WireErrorCode | "network_error";
    reason?: string;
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
    this.retryAfterMs = params.retryAfterMs;
    this.requestId = params.requestId;
  }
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
}
export interface IssueCall extends RemoteCall {
  request: Extract<Contracts.ControlRequest, { op: "issue" }>;
  idempotencyKey?: string;
}
export interface RevokeCall extends RemoteCall {
  grantId: string;
}
interface RemoteTransport {
  dispatchRemoteOp<K extends Contracts.OpName>(params: DispatchCall<K>): Promise<Contracts.OpReply<K>>;
  issueControlGrant(params: IssueCall): Promise<Contracts.ControlIssueReply>;
  revokeControlGrant(params: RevokeCall): Promise<void>;
}
export class RemoteBrowserControl implements Contracts.BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: Contracts.ControlCapability;
  readonly role: Contracts.ControlRole;
  readonly handle: string;
  readonly sessionGrant: Contracts.GrantWire;
  private readonly provider: RemoteTransport;
  private latestMeta: Contracts.SessionMetaDelta;
  private cachedStateView: Contracts.ControlStateView | null = null;
  private cachedStateViewSeq = -1;
  private lastActionReceipt: Contracts.ActionReceipt | null = null;
  private lastNavigateStatus: number | undefined;
  private closed = false;

  constructor(params: {
    leaseId: string;
    generation: number;
    capability: Contracts.ControlCapability;
    role: Contracts.ControlRole;
    handle: string;
    sessionGrant: Contracts.GrantWire;
    initialMeta: Contracts.SessionMetaDelta;
    provider: RemoteTransport;
  }) {
    this.leaseId = params.leaseId;
    this.generation = params.generation;
    this.capability = params.capability;
    this.role = params.role;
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
  async callOp<K extends Contracts.OpName>(
    op: K,
    args: Contracts.OpMap[K]["args"],
    idempotencyKey?: string,
  ): Promise<Contracts.OpReply<K>> {
    if (this.closed) throw new Error(`RemoteBrowserControl for lease ${this.leaseId} is closed`);
    const reply = await this.provider.dispatchRemoteOp({
      ...this.remoteCall(),
      op,
      args,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (reply.meta.seq >= this.latestMeta.seq) this.latestMeta = reply.meta;
    const view =
      reply.stateView ?? (op === "controlTrace" ? (reply.value as Contracts.ControlStateView) : undefined);
    if (view && reply.meta.seq >= this.cachedStateViewSeq) {
      this.cachedStateView = view;
      this.cachedStateViewSeq = reply.meta.seq;
    }
    return reply;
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

  async navigate(url: string, options?: Contracts.NavigateOptions): Promise<Contracts.NavigateResult> {
    const reply = await this.callOp("goto", { url, ...(options ? { options } : {}) }, randomUUID());
    this.lastActionReceipt = reply.value.receipt;
    this.lastNavigateStatus = reply.value.status;
    // Legacy daemons omit stateView: drop older evidence so a blocked nav never shows a prior "ok" trace.
    if (!reply.stateView && reply.meta.seq > this.cachedStateViewSeq) {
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
