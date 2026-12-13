// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import {
  type AcquireResult,
  type ActionReceipt,
  ActionUnknownAfterDispatchError,
  attachInternalReadyToken,
  type BrowserControl,
  type CapturedApiExchange,
  type ControlAttachOptions,
  type ControlAttachReply,
  ControlAuthError,
  type ControlCapability,
  type ControlIssueReply,
  type ControlRequest,
  type ControlRole,
  type ControlStateView,
  type CreateLease,
  type CreateReply,
  createEmptyResourceByteMap,
  type FlightTrace,
  formatGenerationEtag,
  type GrantWire,
  HTTP_V1_ROUTES,
  type HumanizeOptions,
  hashScopedToken,
  LeaseExpiredError,
  type LeaseProvider,
  type LeaseStatus,
  type NavigateOptions,
  type NavigateResult,
  type NetworkReceipt,
  type OpMap,
  type OpName,
  type OpReply,
  type PendingLease,
  type ReadyLease,
  type ReadyResult,
  type ResolvedPersona,
  type ResourceType,
  type RetirementReason,
  type RetirementReceipt,
  type ScopedControlToken,
  type SessionMetaDelta,
  type SessionSpec,
  StaleGenerationError,
  TabError,
  type WireErrorBody,
  type WireErrorCode,
  wireJsonReplacer,
} from "@belljar/contracts";
import { isLoopbackIp } from "@belljar/engine";

export class RemoteHttpError extends Error {
  readonly status: number;
  readonly code: WireErrorCode | "network_error";
  readonly reason?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(params: {
    status: number;
    code: WireErrorCode | "network_error";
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

export interface RemoteLeaseProviderOptions {
  endpoint: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  allowInsecureLoopback?: boolean;
}

interface TrackedRemoteLease {
  handle: string;
  leaseId: string;
  pending: PendingLease;
  generation: number;
  cachedStatus?: LeaseStatus;
  resolvedPersona?: ResolvedPersona;
  resolvedHumanize?: boolean | HumanizeOptions;
  ownerGrant?: GrantWire;
  sessionGrant?: GrantWire;
  initialMeta?: SessionMetaDelta;
}

export function validateRemoteEndpointUrl(rawEndpoint: string, allowInsecureLoopback = true): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new Error(`Invalid remote endpoint URL: ${rawEndpoint}`);
  }
  if (parsed.protocol === "https:") return parsed;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const isLoopback = host === "localhost" || isLoopbackIp(host);
  if (parsed.protocol === "http:" && allowInsecureLoopback && isLoopback) return parsed;
  throw new Error(
    `Remote endpoint must use HTTPS for non-loopback origins (received ${parsed.protocol}//${parsed.host})`,
  );
}

function mapWireErrorToDomain(
  leaseId: string,
  generation: number,
  status: number,
  body: WireErrorBody | null,
  retryAfterHeader?: string | null,
): Error {
  const code = body?.error?.code ?? "internal_error";
  const reason = body?.error?.reason;
  const retryAfterMs =
    body?.error?.retryAfterMs ??
    (retryAfterHeader && Number.isFinite(Number(retryAfterHeader))
      ? Number(retryAfterHeader) * 1000
      : undefined);

  if (code === "stale_generation") return new StaleGenerationError(leaseId, generation, -1);
  if (code === "lease_expired") return new LeaseExpiredError(leaseId, Date.now());
  if (code === "action_unknown_after_dispatch") {
    return new ActionUnknownAfterDispatchError(
      "remote_op",
      body?.error?.requestId ?? "unknown",
      reason ?? "Action outcome uncertain after dispatch",
    );
  }
  if (reason === "tab_not_found" || reason === "last_tab") return new TabError(reason);
  if (code === "forbidden") {
    return new ControlAuthError("capability_exceeded", leaseId, reason ?? "forbidden");
  }
  return new RemoteHttpError({
    status,
    code,
    ...(reason ? { reason } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(body?.error?.requestId ? { requestId: body.error.requestId } : {}),
  });
}

export class RemoteBrowserControl implements BrowserControl {
  readonly leaseId: string;
  readonly generation: number;
  readonly capability: ControlCapability;
  readonly role: ControlRole;
  readonly handle: string;
  readonly sessionGrant: GrantWire;
  private readonly provider: RemoteLeaseProvider;
  private latestMeta: SessionMetaDelta;
  private cachedStateView: ControlStateView | null = null;
  private cachedStateViewSeq = -1;
  private lastActionReceipt: ActionReceipt | null = null;
  private lastNavigateStatus: number | undefined;
  private closed = false;

  constructor(params: {
    leaseId: string;
    generation: number;
    capability: ControlCapability;
    role: ControlRole;
    handle: string;
    sessionGrant: GrantWire;
    initialMeta: SessionMetaDelta;
    provider: RemoteLeaseProvider;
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

  get meta(): SessionMetaDelta {
    return this.latestMeta;
  }

  async callOp<K extends OpName>(
    op: K,
    args: OpMap[K]["args"],
    idempotencyKey?: string,
  ): Promise<OpReply<K>> {
    if (this.closed) throw new Error(`RemoteBrowserControl for lease ${this.leaseId} is closed`);
    const reply = await this.provider.dispatchRemoteOp({
      handle: this.handle,
      leaseId: this.leaseId,
      generation: this.generation,
      bearerToken: this.sessionGrant.token,
      op,
      args,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    if (reply.meta.seq >= this.latestMeta.seq) this.latestMeta = reply.meta;
    const view = reply.stateView ?? (op === "controlTrace" ? (reply.value as ControlStateView) : undefined);
    if (view && reply.meta.seq >= this.cachedStateViewSeq) {
      this.cachedStateView = view;
      this.cachedStateViewSeq = reply.meta.seq;
    }
    return reply;
  }

  async issueControlGrant(
    request: Extract<ControlRequest, { op: "issue" }>,
    idempotencyKey?: string,
  ): Promise<ControlIssueReply> {
    return this.provider.issueControlGrant({
      handle: this.handle,
      leaseId: this.leaseId,
      generation: this.generation,
      bearerToken: this.sessionGrant.token,
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  async revokeControlGrant(grantId: string): Promise<void> {
    await this.provider.revokeControlGrant({
      handle: this.handle,
      leaseId: this.leaseId,
      generation: this.generation,
      bearerToken: this.sessionGrant.token,
      grantId,
    });
  }

  async navigate(url: string, options?: NavigateOptions): Promise<NavigateResult> {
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

  async refreshStateView(): Promise<ControlStateView> {
    const reply = await this.callOp("controlTrace", {});
    return this.cachedStateView ?? reply.value;
  }

  networkReceipts(): NetworkReceipt[] {
    return this.cachedStateView ? [...this.cachedStateView.networkReceipts] : [];
  }

  apiExchanges(): CapturedApiExchange[] {
    return this.cachedStateView?.apiExchanges ? [...this.cachedStateView.apiExchanges] : [];
  }

  bytesByResourceType(): Record<ResourceType, number> {
    return { ...(this.cachedStateView?.bytesByResourceType ?? createEmptyResourceByteMap()) };
  }

  getLastMainDocumentStatus(): number | undefined {
    return this.cachedStateView?.lastMainDocumentStatus ?? this.lastNavigateStatus;
  }

  flightTrace(): FlightTrace {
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

export class RemoteLeaseProvider implements LeaseProvider {
  readonly baseOrigin: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly tracked = new Map<string, TrackedRemoteLease>();

  constructor(options: RemoteLeaseProviderOptions) {
    const url = validateRemoteEndpointUrl(options.endpoint, options.allowInsecureLoopback ?? true);
    this.baseOrigin = url.origin;
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new Error("RemoteLeaseProvider requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey.trim();
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  getHandleForLease(leaseId: string): string | undefined {
    return this.tracked.get(leaseId)?.handle;
  }

  getResolvedStealth(
    leaseId: string,
  ): { persona?: ResolvedPersona; humanize?: boolean | HumanizeOptions } | undefined {
    const entry = this.tracked.get(leaseId);
    if (!entry || (entry.resolvedPersona === undefined && entry.resolvedHumanize === undefined)) {
      return undefined;
    }
    return {
      ...(entry.resolvedPersona ? { persona: entry.resolvedPersona } : {}),
      ...(entry.resolvedHumanize !== undefined ? { humanize: entry.resolvedHumanize } : {}),
    };
  }

  private async requestJson<T>(
    path: string,
    init: {
      method: string;
      bearer: string;
      headers?: Record<string, string>;
      body?: unknown;
    },
    leaseContext: { leaseId: string; generation: number },
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${init.bearer}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    };
    const res = await this.fetchFn(`${this.baseOrigin}${path}`, {
      method: init.method,
      headers,
      redirect: "error",
      ...(init.body !== undefined ? { body: JSON.stringify(init.body, wireJsonReplacer) } : {}),
    });

    if (res.status === 204) return { status: 204, data: undefined as T, headers: res.headers };

    const rawText = await res.text();
    let parsed: unknown = null;
    try {
      if (rawText.length > 0) parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      throw mapWireErrorToDomain(
        leaseContext.leaseId,
        leaseContext.generation,
        res.status,
        parsed as WireErrorBody | null,
        res.headers.get("retry-after"),
      );
    }

    return { status: res.status, data: parsed as T, headers: res.headers };
  }

  async acquire(spec: SessionSpec, requestId: string, deadlineMs: number): Promise<AcquireResult> {
    const ttlMs = Math.max(1_000, Math.floor(Math.min(spec.deadlineMs, deadlineMs) - Date.now()));
    const egress: CreateLease["egress"] = {};
    if (spec.egressPolicy.allowedOrigins?.length)
      egress.allowedOrigins = [...spec.egressPolicy.allowedOrigins];
    if (spec.egressPolicy.allowLoopbackOrigins?.length) {
      egress.allowLoopbackOrigins = [...spec.egressPolicy.allowLoopbackOrigins];
    }
    if (spec.egressPolicy.allowPublicInternet) egress.allowPublicInternet = true;
    if (spec.egressPolicy.followOffsiteRedirects !== undefined) {
      egress.followOffsiteRedirects = spec.egressPolicy.followOffsiteRedirects;
    }
    if (spec.egressPolicy.stripResourceTypes?.length) {
      egress.stripResourceTypes = [...spec.egressPolicy.stripResourceTypes];
    }
    if (spec.egressPolicy.maxBytes !== undefined) egress.maxBytes = spec.egressPolicy.maxBytes;
    if (spec.egressPolicy.readOnly) egress.readOnly = true;

    const hasStealthPersona = spec.persona !== undefined || spec.stealth !== undefined;
    const includeRenderProfile = spec.explicitRenderProfile !== false || !hasStealthPersona;
    const payload: CreateLease = {
      ttlMs,
      ...(spec.engineDigest && spec.engineDigest !== "external" ? { engineDigest: spec.engineDigest } : {}),
      ...(includeRenderProfile ? { renderProfile: spec.renderProfile } : {}),
      ...(spec.persona !== undefined ? { persona: spec.persona } : {}),
      ...(spec.stealth !== undefined ? { stealth: spec.stealth } : {}),
      ...(spec.humanize !== undefined ? { humanize: spec.humanize } : {}),
      ...(Object.keys(egress).length > 0 ? { egress } : {}),
    };

    try {
      const { data } = await this.requestJson<CreateReply>(
        `${HTTP_V1_ROUTES.leases}?waitMs=1000`,
        {
          method: "POST",
          bearer: this.apiKey,
          headers: { "idempotency-key": requestId },
          body: payload,
        },
        { leaseId: "", generation: 0 },
      );

      this.tracked.set(data.acquired.leaseId, {
        handle: data.handle,
        leaseId: data.acquired.leaseId,
        pending: data.acquired,
        generation: data.status.generation,
        cachedStatus: data.status,
        ...(data.status.owner ? { ownerGrant: data.status.owner } : {}),
      });
      return data.acquired;
    } catch (error) {
      if (error instanceof RemoteHttpError && error.code === "capacity_refused") {
        return {
          ok: false,
          outcome: "capacity_refused",
          requestId,
          reason: error.reason ?? "capacity_refused",
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        };
      }
      throw error;
    }
  }

  async ready(lease: PendingLease): Promise<ReadyResult> {
    const entry = this.tracked.get(lease.leaseId);
    if (!entry) throw new Error(`Unknown remote lease: ${lease.leaseId}`);

    let statusObj = entry.cachedStatus;
    while (
      (!statusObj?.ready || !statusObj.owner) &&
      !statusObj?.failureCode &&
      statusObj?.state !== "reaped" &&
      Date.now() < lease.deadlineMs
    ) {
      const remaining = Math.max(0, lease.deadlineMs - Date.now());
      const waitMs = Math.min(2_000, remaining);
      const { data } = await this.requestJson<LeaseStatus>(
        `${HTTP_V1_ROUTES.lease(entry.handle)}?waitMs=${waitMs}&include=owner`,
        { method: "GET", bearer: this.apiKey },
        { leaseId: lease.leaseId, generation: entry.generation },
      );
      statusObj = data;
      entry.cachedStatus = data;
      entry.generation = data.generation;
      if (data.owner) entry.ownerGrant = data.owner;
    }

    if (!statusObj?.ready || !statusObj.owner) {
      if (statusObj?.failureCode) {
        throw new Error(`Remote lease readiness failed: ${statusObj.failureCode}`);
      }
      throw new LeaseExpiredError(lease.leaseId, lease.deadlineMs);
    }

    const owner = statusObj.owner;
    const tokenHash = hashScopedToken(owner.token);
    const controlToken: ScopedControlToken = {
      tokenId: owner.grantId,
      leaseId: statusObj.ready.lease.leaseId,
      generation: owner.generation,
      principalId: statusObj.ready.lease.principalId,
      role: "owner",
      capability: owner.capability,
      token: owner.token,
      tokenHash,
      issuedAtMs: statusObj.ready.lease.readyAtMs,
      expiresAtMs: owner.expiresAtMs,
    };

    const readyLease: ReadyLease = attachInternalReadyToken(
      {
        ...statusObj.ready.lease,
        controlTokenHash: tokenHash,
      },
      owner.token,
    );

    entry.generation = readyLease.generation;
    entry.ownerGrant = owner;
    if (statusObj.ready.persona) entry.resolvedPersona = statusObj.ready.persona;
    if (statusObj.ready.humanize !== undefined) entry.resolvedHumanize = statusObj.ready.humanize;

    return {
      lease: readyLease,
      receipt: statusObj.ready.receipt,
      controlToken,
    };
  }

  async openControl(
    lease: ReadyLease,
    capability: ControlCapability,
    options: ControlAttachOptions = {},
  ): Promise<RemoteBrowserControl> {
    const entry = this.tracked.get(lease.leaseId);
    if (!entry) throw new Error(`Unknown remote lease: ${lease.leaseId}`);
    const bearer = options.token ?? entry.ownerGrant?.token;
    if (!bearer) {
      throw new ControlAuthError("missing_control_token", lease.leaseId, "missing owner bootstrap token");
    }

    const { data } = await this.requestJson<ControlAttachReply>(
      HTTP_V1_ROUTES.leaseControl(entry.handle),
      {
        method: "POST",
        bearer,
        headers: { "if-match": formatGenerationEtag(lease.generation) },
        body: { op: "attach", capability } satisfies ControlRequest,
      },
      { leaseId: lease.leaseId, generation: lease.generation },
    );

    entry.sessionGrant = data.grant;
    entry.initialMeta = data.meta;
    entry.generation = data.grant.generation;

    return new RemoteBrowserControl({
      leaseId: lease.leaseId,
      generation: data.grant.generation,
      capability: data.grant.capability,
      role: options.role ?? "owner",
      handle: entry.handle,
      sessionGrant: data.grant,
      initialMeta: data.meta,
      provider: this,
    });
  }

  async dispatchRemoteOp<K extends OpName>(params: {
    handle: string;
    leaseId: string;
    generation: number;
    bearerToken: string;
    op: K;
    args: OpMap[K]["args"];
    idempotencyKey?: string;
  }): Promise<OpReply<K>> {
    const { data } = await this.requestJson<OpReply<K>>(
      HTTP_V1_ROUTES.leaseOps(params.handle),
      {
        method: "POST",
        bearer: params.bearerToken,
        headers: {
          "if-match": formatGenerationEtag(params.generation),
          ...(params.idempotencyKey ? { "idempotency-key": params.idempotencyKey } : {}),
        },
        body: { op: params.op, args: params.args },
      },
      { leaseId: params.leaseId, generation: params.generation },
    );
    return data;
  }

  async issueControlGrant(params: {
    handle: string;
    leaseId: string;
    generation: number;
    bearerToken: string;
    request: Extract<ControlRequest, { op: "issue" }>;
    idempotencyKey?: string;
  }): Promise<ControlIssueReply> {
    const { data } = await this.requestJson<ControlIssueReply>(
      HTTP_V1_ROUTES.leaseControl(params.handle),
      {
        method: "POST",
        bearer: params.bearerToken,
        headers: {
          "if-match": formatGenerationEtag(params.generation),
          "idempotency-key": params.idempotencyKey ?? randomUUID(),
        },
        body: params.request,
      },
      { leaseId: params.leaseId, generation: params.generation },
    );
    return data;
  }

  async revokeControlGrant(params: {
    handle: string;
    leaseId: string;
    generation: number;
    bearerToken: string;
    grantId: string;
  }): Promise<void> {
    await this.requestJson<undefined>(
      HTTP_V1_ROUTES.leaseControl(params.handle),
      {
        method: "POST",
        bearer: params.bearerToken,
        headers: { "if-match": formatGenerationEtag(params.generation) },
        body: { op: "revoke", grantId: params.grantId } satisfies ControlRequest,
      },
      { leaseId: params.leaseId, generation: params.generation },
    );
  }

  async end(leaseId: string, generation: number, reason: RetirementReason): Promise<RetirementReceipt> {
    const entry = this.tracked.get(leaseId);
    const handle = entry?.handle ?? leaseId;
    const wireReason =
      reason === "deadline_expired" || reason === "egress_violation" ? "client_ended" : reason;

    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await this.requestJson<RetirementReceipt>(
        `${HTTP_V1_ROUTES.lease(handle)}?reason=${encodeURIComponent(wireReason)}`,
        {
          method: "DELETE",
          bearer: this.apiKey,
          headers: { "if-match": formatGenerationEtag(generation) },
        },
        { leaseId, generation },
      );
      if (res.status === 200) {
        this.tracked.delete(leaseId);
        return res.data;
      }
      const retrySec = Number(res.headers.get("retry-after") ?? "0.1");
      const sleepMs = Math.min(500, Math.max(25, Math.round(retrySec * 1000)));
      await new Promise((r) => setTimeout(r, sleepMs));
    }

    throw new RemoteHttpError({
      status: 503,
      code: "service_unavailable",
      reason: "retirement_reap_timeout",
    });
  }
}
