// SPDX-License-Identifier: Apache-2.0
// A session whose browser this process started.
import { randomUUID } from "node:crypto";
import { CdpGateway, serveCdp } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { CatalogOpError, ControlAuthError, SecretVaultError, WS_CLOSE_CODES } from "@belljar/contracts";
import type { LocalLeaseProvider, QuietBrowserControl, SecretVault } from "@belljar/engine";
import { LiveServer, RuntimeSession, type SessionRender } from "@belljar/runtime";
import type * as Backend from "./backend.ts";
import { type DownloadedLeaseTrace, type DownloadTraceOptions, openTraceFile } from "./remote-files.ts";

const DEFAULT_VIEW_MS = 60_000;

export interface LocalSessionOptions {
  readonly provider: LocalLeaseProvider;
  /** Secrets registered for every session of the browser. */
  readonly browserVault: SecretVault;
  readonly ready: Contracts.ReadyResult;
  readonly control: Contracts.BrowserControl;
  readonly render: SessionRender;
  readonly uploadRoots?: readonly string[];
  /** Removes what was unpacked for this session alone. */
  readonly cleanup: () => void;
}

export class LocalSession extends RuntimeSession implements Backend.SessionBackend {
  readonly isRemote = false;
  readonly lease: Contracts.ReadyWire;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly renderProfile: Contracts.RenderProfile;
  readonly capability: Contracts.ControlCapability;
  readonly secrets: Backend.SessionSecrets;
  readonly #live = new LiveServer(this, "Resume");

  constructor(private readonly own: LocalSessionOptions) {
    const { provider, ready, control, render, browserVault, uploadRoots } = own;
    super(control, {
      secretVault: provider.getLeaseSecretVault(ready.lease.leaseId) ?? browserVault,
      principalId: ready.lease.principalId,
      uploadRoots,
      humanize: render.humanize,
    });
    const { controlTokenHash: _, ...lease } = ready.lease;
    this.lease = lease;
    this.readiness = ready.receipt;
    this.persona = render.persona;
    this.renderProfile = render.renderProfile;
    this.capability = control.capability;
    this.secrets = this.#secrets();
  }

  #secrets(): Backend.SessionSecrets {
    const { provider, browserVault, control } = this.own;
    const { leaseId, principalId, generation } = this.lease;
    const vault = () => provider.leaseVault(leaseId, generation);
    const assertMayChange = () => {
      if (control.capability === "read")
        throw new ControlAuthError("capability_exceeded", leaseId, "read capability cannot change secrets");
    };
    return {
      async register(name, value, options) {
        assertMayChange();
        // Nothing may use it before every page is watched for it.
        const armed = () => (control as QuietBrowserControl).ensureSecretGuardsArmed();
        return vault().registerArmed(name, value, { ...options, principalId }, armed);
      },
      list: async () =>
        vault()
          .list()
          .filter((secret) => secret.principalId === undefined || secret.principalId === principalId),
      async delete(name) {
        assertMayChange();
        if (vault().delete(name)) return true;
        if (!browserVault.getHandle(name, principalId)) return false;
        const call = `browser.deleteSecret(${JSON.stringify(name)})`;
        throw new SecretVaultError("invalid_secret", `${name} belongs to the browser: call ${call} instead`);
      },
    };
  }

  setRequestHook(handler: Contracts.RequestHookHandler | null): Promise<void> {
    return (this.control as QuietBrowserControl).setRequestHook(handler);
  }

  async listTraces(): Promise<Contracts.ListLeaseTracesReply> {
    return {
      active: this.activeTraceRecording(),
      traces: this.tracer.finished.map(({ summary }) => summary),
    };
  }
  async downloadTrace(
    traceId: string,
    destPath?: string,
    options?: DownloadTraceOptions,
  ): Promise<DownloadedLeaseTrace> {
    const found = this.tracer.find(traceId);
    if (!found) throw new CatalogOpError("not_found", "trace_not_found");
    return openTraceFile(found.file, traceId, destPath, options);
  }

  async rotateProxy({
    proxy,
    closeActiveConnections,
  }: Contracts.RotateProxyRequest): Promise<Contracts.RotateProxyReply> {
    const { leaseId, generation } = this.lease;
    return this.own.provider.rotateLeaseProxy(leaseId, generation, proxy, { closeActiveConnections });
  }

  async openCdpEndpoint({
    role = "owner",
    ttlMs = Number.POSITIVE_INFINITY,
    compatibility = "quiet",
  }: Backend.OpenCdpEndpointOptions): Promise<Backend.CdpBridgeEndpoint> {
    const { lease, control, writers } = this;
    const writerId = `driver:${randomUUID()}`;
    const gateway = await CdpGateway.open({
      control,
      role,
      writerId,
      allowRawRuntimeEnable: compatibility === "playwright",
      allowedDownloadDir: this.downloadDirectory ?? undefined,
    });
    const { httpUrl, wsUrl, token, stop } = serveCdp(gateway, lease.leaseId);
    const expiresAtMs = Math.min(lease.deadlineMs, Date.now() + ttlMs);
    const cut = (reason: string) => {
      clearTimeout(expiry);
      gateway.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason);
      stop();
    };
    const expiry = setTimeout(() => cut("endpoint_expired"), Math.max(0, expiresAtMs - Date.now()));
    expiry.unref();
    return {
      role,
      compatibility,
      httpUrl,
      wsUrl,
      wsEndpoint: wsUrl,
      headers: { Authorization: `Bearer ${token}` },
      token,
      expiresAtMs,
      get isClosed() {
        return gateway.isClosed;
      },
      async close() {
        cut("endpoint_closed");
        // Closing your own endpoint gives control back. A driver that just went away does not.
        if (writers.interval?.writer.id === writerId) writers.takeBack({ reviewed: true });
      },
    };
  }

  async openLiveView({
    mode = "watch",
    ttlMs = DEFAULT_VIEW_MS,
    ...options
  }: Parameters<Backend.SessionBackend["openLiveView"]>[0]): Promise<Backend.LiveViewEndpoint> {
    const expiresAtMs = Math.min(this.lease.deadlineMs, Date.now() + ttlMs);
    const { url, token, close } = await this.#live.open({ ...options, mode, expiresAtMs });
    let isClosed = false;
    return {
      mode,
      url: `${url}#token=${token}`,
      streamUrl: `${url}/stream`,
      frameUrl: `${url}/frame`,
      inputUrl: `${url}/input`,
      token,
      expiresAtMs,
      get isClosed() {
        return isClosed || Date.now() > expiresAtMs;
      },
      async close() {
        isClosed = true;
        close();
      },
    };
  }

  async end(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    const { provider, cleanup } = this.own;
    const { leaseId, generation } = this.lease;
    this.tracer.releaseFinished();
    this.#live.close();
    let retirement: Contracts.RetirementReceipt;
    try {
      await this.close();
    } finally {
      retirement = await provider.end(leaseId, generation, reason);
      cleanup();
    }
    return retirement;
  }
}
