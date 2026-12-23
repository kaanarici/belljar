// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  ActionUnknownAfterDispatchError,
  attachInternalReadyToken,
  CATALOG_VERSION,
  CATALOG_VERSION_HEADER,
  CatalogOpError,
  ControlAuthError,
  decodeLabels,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  hashScopedToken,
  isCatalogOpName,
  LeaseExpiredError,
  StaleGenerationError,
  TabError,
  wireJsonReplacer,
} from "@belljar/contracts";
import { isLoopbackIp } from "@belljar/engine";
import { settleCreate } from "./create-retry.ts";
import * as GraduatedReads from "./graduated-reads.ts";
import { RemoteArtifactsClient } from "./remote-artifacts.ts";
import * as RemoteControl from "./remote-control.ts";
import { sendRemoteFetch, sendRotateProxy } from "./remote-proxy.ts";
import { RemoteWebhooks } from "./webhooks.ts";

export { RemoteBrowserControl } from "./remote-control.ts";

export interface RemoteLeaseProviderOptions {
  endpoint: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  allowInsecureLoopback?: boolean;
}

interface TrackedRemoteLease {
  handle: string;
  generation: number;
  cachedStatus?: Contracts.LeaseStatus;
  resolvedPersona?: Contracts.ResolvedPersona;
  resolvedHumanize?: boolean | Contracts.HumanizeOptions;
  ownerGrant?: Contracts.GrantWire;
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

/** For requests that are not about one lease. */
const NO_LEASE = { leaseId: "", generation: 0 };

function mapWireErrorToDomain(
  leaseId: string,
  generation: number,
  status: number,
  body: Contracts.WireErrorBody | null,
  retryAfterHeader?: string | null,
): Error {
  const code = body?.error?.code ?? "internal_error";
  const reason = body?.error?.reason;
  const retryAfterMs =
    body?.error?.retryAfterMs ??
    (retryAfterHeader && Number.isFinite(Number(retryAfterHeader))
      ? Number(retryAfterHeader) * 1000
      : undefined);

  if (code === "version_unsupported" || code === "invalid_argument" || code === "unknown_op")
    return new CatalogOpError(code, reason);
  if (code === "stale_generation") return new StaleGenerationError(leaseId, generation, -1);
  if (code === "lease_expired") return new LeaseExpiredError(leaseId, Date.now(), reason);
  if (code === "action_unknown_after_dispatch") {
    return new ActionUnknownAfterDispatchError(
      "remote_op",
      body?.error?.requestId ?? "unknown",
      reason ?? "Action outcome uncertain after dispatch",
    );
  }
  if (reason === "tab_not_found" || reason === "last_tab") return new TabError(reason);
  if (code === "forbidden")
    return new ControlAuthError("capability_exceeded", leaseId, reason ?? "forbidden");
  return new RemoteControl.RemoteHttpError({
    status,
    code,
    ...(reason ? { reason } : {}),
    ...(body?.error?.message ? { message: body.error.message } : {}),
    ...(body?.error?.retryable !== undefined ? { retryable: body.error.retryable } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(body?.error?.requestId ? { requestId: body.error.requestId } : {}),
  });
}

export class RemoteLeaseProvider implements Contracts.LeaseProvider, GraduatedReads.GraduatedReadClient {
  readonly webhooks = new RemoteWebhooks((path, method, body) =>
    this.requestJson(path, { method, body, bearer: this.apiKey }, NO_LEASE),
  );
  readonly baseOrigin: string;
  readonly #reads: GraduatedReads.RemoteGraduatedReads;
  private readonly apiKey: string;
  readonly fetchImpl: typeof globalThis.fetch;
  private readonly tracked = new Map<string, TrackedRemoteLease>();
  readonly artifacts: RemoteArtifactsClient;

  constructor(options: RemoteLeaseProviderOptions) {
    const url = validateRemoteEndpointUrl(options.endpoint, options.allowInsecureLoopback ?? true);
    this.baseOrigin = url.origin;
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new Error("RemoteLeaseProvider requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey.trim();
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#reads = new GraduatedReads.RemoteGraduatedReads(this.baseOrigin, this.apiKey, this.fetchImpl);
    this.artifacts = new RemoteArtifactsClient(this.baseOrigin, this.apiKey, this.fetchImpl, this);
  }
  /** Registers a qualified plan for pre-lease graduated reads; no browser lease is opened. */
  registerGraduatedRead(
    plan: Contracts.GraduatedReadPlan,
    options?: GraduatedReads.RegisterGraduatedReadOptions,
  ): Promise<Contracts.GraduatedReadPlanSummary> {
    return this.#reads.registerGraduatedRead(plan, options);
  }
  listGraduatedReads(): Promise<Contracts.GraduatedReadPlanSummary[]> {
    return this.#reads.listGraduatedReads();
  }
  /** Drift, egress and upstream failures resolve to `{ ok: false, ... }`; auth, 404 and transport errors throw. */
  executeGraduatedRead(
    planId: string,
    options?: GraduatedReads.ExecuteGraduatedReadCallOptions,
  ): Promise<Contracts.GraduatedReadExecutionResult> {
    return this.#reads.executeGraduatedRead(planId, options);
  }
  deleteGraduatedRead(planId: string): Promise<boolean> {
    return this.#reads.deleteGraduatedRead(planId);
  }

  registerWebhook(body: Contracts.CreateWebhook) {
    return this.webhooks.registerWebhook(body);
  }
  listWebhooks() {
    return this.webhooks.listWebhooks();
  }
  deleteWebhook(id: string) {
    return this.webhooks.deleteWebhook(id);
  }
  fetch(req: Contracts.RemoteFetchRequest, opts?: { signal?: AbortSignal }) {
    return sendRemoteFetch({
      baseOrigin: this.baseOrigin,
      fetchImpl: this.fetchImpl,
      apiKey: this.apiKey,
      request: req,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  }
  rotateProxy(p: RemoteControl.RotateProxyCall) {
    return sendRotateProxy({ baseOrigin: this.baseOrigin, fetchImpl: this.fetchImpl, ...p });
  }
  getHandleForLease(leaseId: string): string | undefined {
    return this.tracked.get(leaseId)?.handle;
  }
  getResolvedStealth(leaseId: string) {
    const e = this.tracked.get(leaseId);
    if (!e || (e.resolvedPersona === undefined && e.resolvedHumanize === undefined)) return undefined;
    return {
      ...(e.resolvedPersona ? { persona: e.resolvedPersona } : {}),
      ...(e.resolvedHumanize !== undefined ? { humanize: e.resolvedHumanize } : {}),
    };
  }

  private async requestJson<T>(
    path: string,
    init: { method: string; bearer: string; headers?: Record<string, string>; body?: unknown },
    leaseContext: { leaseId: string; generation: number },
    signal?: AbortSignal,
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${init.bearer}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    };
    const res = await this.fetchImpl(`${this.baseOrigin}${path}`, {
      method: init.method,
      headers,
      redirect: "error",
      ...(init.body !== undefined ? { body: JSON.stringify(init.body, wireJsonReplacer) } : {}),
      ...(signal ? { signal } : {}),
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
        parsed as Contracts.WireErrorBody | null,
        res.headers.get("retry-after"),
      );
    }
    return { status: res.status, data: parsed as T, headers: res.headers };
  }

  async acquire(
    spec: Contracts.SessionSpec &
      Pick<Contracts.CreateLease, "labels" | "workspaceId" | "extensionIds" | "engineLabel">,
    requestId: string,
    deadlineMs: number,
  ): Promise<Contracts.AcquireResult> {
    const ttlMs = Math.max(1_000, Math.floor(Math.min(spec.deadlineMs, deadlineMs) - Date.now()));
    const egress: Contracts.CreateLease["egress"] = {};
    const ep = spec.egressPolicy;
    if (ep.allowedOrigins?.length) egress.allowedOrigins = [...ep.allowedOrigins];
    if (ep.allowLoopbackOrigins?.length) egress.allowLoopbackOrigins = [...ep.allowLoopbackOrigins];
    if (ep.allowPublicInternet) egress.allowPublicInternet = true;
    if (ep.followOffsiteRedirects !== undefined) egress.followOffsiteRedirects = ep.followOffsiteRedirects;
    if (ep.stripResourceTypes?.length) egress.stripResourceTypes = [...ep.stripResourceTypes];
    if (ep.maxBytes !== undefined) egress.maxBytes = ep.maxBytes;
    if (ep.readOnly) egress.readOnly = true;

    const hasStealthPersona = spec.persona !== undefined || spec.stealth !== undefined;
    const includeRenderProfile = spec.explicitRenderProfile !== false || !hasStealthPersona;
    const payload: Contracts.CreateLease = {
      ttlMs,
      ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
      ...(spec.workspaceId !== undefined ? { workspaceId: spec.workspaceId } : {}),
      ...(spec.extensionIds?.length ? { extensionIds: [...spec.extensionIds] } : {}),
      ...(spec.engineLabel !== undefined ? { engineLabel: spec.engineLabel } : {}),
      ...(spec.engineDigest && spec.engineDigest !== "external" ? { engineDigest: spec.engineDigest } : {}),
      ...(includeRenderProfile ? { renderProfile: spec.renderProfile } : {}),
      ...(spec.persona !== undefined ? { persona: spec.persona } : {}),
      ...(spec.stealth !== undefined ? { stealth: spec.stealth } : {}),
      ...(spec.humanize !== undefined ? { humanize: spec.humanize } : {}),
      ...(Object.keys(egress).length > 0 ? { egress } : {}),
    };

    try {
      const headers = { "idempotency-key": requestId };
      const create = { method: "POST", bearer: this.apiKey, headers, body: payload };
      const path = `${HTTP_V1_ROUTES.leases}?waitMs=1000`;
      const { data } = await settleCreate((signal) =>
        this.requestJson<Contracts.CreateReply>(path, create, NO_LEASE, signal),
      );

      this.tracked.set(data.acquired.leaseId, {
        handle: data.handle,
        generation: data.status.generation,
        cachedStatus: data.status,
        ...(data.status.owner ? { ownerGrant: data.status.owner } : {}),
      });
      return data.acquired;
    } catch (error) {
      if (error instanceof RemoteControl.RemoteHttpError && error.code === "capacity_refused") {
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

  async listSessions(filter: { labels?: Record<string, string>; label?: string } = {}) {
    const query = new URLSearchParams();
    if (filter.label !== undefined) query.append("label", filter.label);
    const labels = decodeLabels(filter.labels === undefined ? {} : filter.labels);
    if (!labels.ok) throw new TypeError(labels.reason);
    for (const [k, v] of Object.entries(labels.value)) query.append("label", `${k}=${v}`);
    const path = HTTP_V1_ROUTES.leases + (query.size ? `?${query}` : "");
    const { data } = await this.requestJson<Contracts.ListLeasesReplyV1>(
      path,
      { method: "GET", bearer: this.apiKey },
      NO_LEASE,
    );
    return data.leases;
  }
  async attachSession(id: string) {
    const matches = (await this.listSessions()).filter((row) => row.handle === id || row.leaseId === id);
    const row = matches[0];
    if (!row || matches.length !== 1)
      throw new RemoteControl.RemoteHttpError({ status: 404, code: "not_found", reason: "lease_not_found" });
    const { leaseId, handle, generation, expiresAtMs: deadlineMs } = row;
    const entry: TrackedRemoteLease = { handle, generation };
    const ready = await this.resolveReady({ leaseId, deadlineMs }, entry);
    const capability = entry.cachedStatus?.attachedCapability ?? ready.controlToken.capability;
    this.tracked.set(leaseId, entry);
    const control = await this.openControl(ready.lease, capability);
    return { ...ready, control };
  }

  /**
   * Whether the server says it has ended this lease, asked without using it. False while it cannot be reached or
   * does not know the lease: a router also answers 404 for one on a host missing from its list.
   */
  async hasEnded(leaseId: string): Promise<boolean> {
    const handle = this.tracked.get(leaseId)?.handle;
    if (!handle) return true;
    try {
      const init = { method: "GET", bearer: this.apiKey };
      const { data } = await this.requestJson<Contracts.LeaseStatus>(
        HTTP_V1_ROUTES.lease(handle),
        init,
        NO_LEASE,
      );
      return data.state === "revoked" || data.state === "reaped";
    } catch (error) {
      return (
        error instanceof LeaseExpiredError ||
        (error instanceof RemoteControl.RemoteHttpError && error.status === 410)
      );
    }
  }

  async ready(lease: Contracts.PendingLease): Promise<Contracts.ReadyResult> {
    const entry = this.tracked.get(lease.leaseId);
    if (!entry) throw new Error(`Unknown remote lease: ${lease.leaseId}`);
    return this.resolveReady(lease, entry);
  }

  private async resolveReady(
    lease: Pick<Contracts.PendingLease, "leaseId" | "deadlineMs">,
    entry: TrackedRemoteLease,
  ) {
    let statusObj = entry.cachedStatus;
    while (
      (!statusObj?.ready || !statusObj.owner) &&
      !statusObj?.failureCode &&
      statusObj?.state !== "reaped" &&
      Date.now() < lease.deadlineMs
    ) {
      const waitMs = Math.min(2_000, Math.max(0, lease.deadlineMs - Date.now()));
      const { data } = await this.requestJson<Contracts.LeaseStatus>(
        `${HTTP_V1_ROUTES.lease(entry.handle)}?waitMs=${waitMs}&include=owner`,
        { method: "GET", bearer: this.apiKey },
        { leaseId: lease.leaseId, generation: entry.generation },
      );
      if (data.leaseId !== lease.leaseId) throw new Error("Remote lease identity mismatch");
      if (data.ready && !data.owner)
        throw new ControlAuthError("missing_control_token", lease.leaseId, "creating API key required");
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
    const controlToken: Contracts.ScopedControlToken = {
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

    const readyLease = attachInternalReadyToken(
      { ...statusObj.ready.lease, controlTokenHash: tokenHash },
      owner.token,
    );
    entry.generation = readyLease.generation;
    entry.ownerGrant = owner;
    if (statusObj.ready.persona) entry.resolvedPersona = statusObj.ready.persona;
    if (statusObj.ready.humanize !== undefined) entry.resolvedHumanize = statusObj.ready.humanize;
    return { lease: readyLease, receipt: statusObj.ready.receipt, controlToken };
  }
  async openControl(
    lease: Contracts.ReadyLease,
    capability: Contracts.ControlCapability,
    options: Contracts.ControlAttachOptions = {},
  ): Promise<RemoteControl.RemoteBrowserControl> {
    const entry = this.tracked.get(lease.leaseId);
    if (!entry) throw new Error(`Unknown remote lease: ${lease.leaseId}`);
    const bearer = options.token ?? entry.ownerGrant?.token;
    if (!bearer) {
      throw new ControlAuthError("missing_control_token", lease.leaseId, "missing owner bootstrap token");
    }
    const { data } = await this.requestJson<Contracts.ControlAttachReply>(
      HTTP_V1_ROUTES.leaseControl(entry.handle),
      {
        method: "POST",
        bearer,
        headers: { "if-match": formatGenerationEtag(lease.generation) },
        body: { op: "attach", capability } satisfies Contracts.ControlRequest,
      },
      { leaseId: lease.leaseId, generation: lease.generation },
    );
    entry.generation = data.grant.generation;
    return new RemoteControl.RemoteBrowserControl({
      leaseId: lease.leaseId,
      generation: data.grant.generation,
      capability: data.grant.capability,
      role: options.role ?? "owner",
      handle: entry.handle,
      sessionGrant: data.grant,
      initialMeta: data.meta,
      secretsSupported: data.secretsSupported === true,
      provider: this,
    });
  }

  async dispatchRemoteOp<K extends Contracts.OpName>(
    params: RemoteControl.DispatchCall<K>,
  ): Promise<Contracts.OpReply<K>> {
    const catalogVersion =
      params.catalogVersion ?? (isCatalogOpName(params.op) ? CATALOG_VERSION : undefined);
    const { data } = await this.requestJson<Contracts.OpReply<K>>(
      HTTP_V1_ROUTES.leaseOps(params.handle),
      {
        method: "POST",
        bearer: params.bearerToken,
        headers: {
          "if-match": formatGenerationEtag(params.generation),
          ...(params.idempotencyKey ? { "idempotency-key": params.idempotencyKey } : {}),
          ...(catalogVersion ? { [CATALOG_VERSION_HEADER]: catalogVersion } : {}),
        },
        body: {
          op: params.op,
          args: params.args,
          ...(params.stateCursor ? { stateCursor: params.stateCursor } : {}),
        },
      },
      { leaseId: params.leaseId, generation: params.generation },
    );
    return data;
  }

  async issueControlGrant(params: RemoteControl.IssueCall): Promise<Contracts.ControlIssueReply> {
    const { data } = await this.requestJson<Contracts.ControlIssueReply>(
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

  async revokeControlGrant(params: RemoteControl.RevokeCall): Promise<void> {
    await this.requestJson<undefined>(
      HTTP_V1_ROUTES.leaseControl(params.handle),
      {
        method: "POST",
        bearer: params.bearerToken,
        headers: { "if-match": formatGenerationEtag(params.generation) },
        body: { op: "revoke", grantId: params.grantId } satisfies Contracts.ControlRequest,
      },
      params,
    );
  }

  async end(
    leaseId: string,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    const entry = this.tracked.get(leaseId);
    const handle = entry?.handle ?? leaseId;
    const wireReason =
      reason === "deadline_expired" || reason === "egress_violation" ? "client_ended" : reason;

    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await this.requestJson<Contracts.RetirementReceipt>(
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
        this.artifacts.remember(leaseId, handle);
        return res.data;
      }
      const retrySec = Number(res.headers.get("retry-after") ?? "0.1");
      const sleepMs = Math.min(500, Math.max(25, Math.round(retrySec * 1000)));
      await new Promise((r) => setTimeout(r, sleepMs));
    }

    throw new RemoteControl.RemoteHttpError({
      status: 503,
      code: "service_unavailable",
      reason: "retirement_reap_timeout",
    });
  }
}
