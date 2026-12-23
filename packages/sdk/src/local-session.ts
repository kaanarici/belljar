// SPDX-License-Identifier: Apache-2.0
// A session whose browser this process started.
import { randomUUID } from "node:crypto";
import { CdpGateway, serveCdp } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { CatalogOpError, ControlAuthError, defined, WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { LiveServer, LoginFolder, RuntimeSession, type SessionRender } from "@belljar/runtime";
import type * as Backend from "./backend.ts";
import { type DownloadedLeaseTrace, type DownloadTraceOptions, openTraceFile } from "./remote-files.ts";

const DEFAULT_VIEW_MS = 60_000;

type LocalBrowser = ReturnType<LocalLeaseProvider["acquire"]>;

export interface LocalSessionOptions {
  readonly browser: LocalBrowser;
  readonly ready: Awaited<LocalBrowser["ready"]>;
  readonly render: SessionRender;
  readonly profile?: Contracts.OpenedProfile;
}

export class LocalSession extends RuntimeSession implements Backend.SessionBackend {
  readonly isRemote = false;
  readonly lease: Contracts.ReadyLease;
  readonly profile?: Contracts.OpenedProfile;
  readonly readiness: Contracts.ReadinessReceipt;
  readonly persona?: Contracts.ResolvedPersona;
  readonly renderProfile: Contracts.RenderProfile;
  readonly capability: Contracts.ControlCapability;
  readonly secrets: Backend.SessionSecrets;
  readonly #live = new LiveServer(this, "Resume");

  constructor(private readonly own: LocalSessionOptions) {
    const { browser, ready, render } = own;
    const { control, lease, receipt } = ready;
    super(control, {
      secretVault: browser.vault,
      principalId: lease.principalId,
      humanize: render.humanize,
    });
    this.lease = lease;
    this.profile = own.profile;
    this.readiness = receipt;
    this.persona = render.persona;
    this.renderProfile = render.renderProfile;
    this.capability = control.capability;
    this.secrets = this.#secrets();
  }

  #secrets(): Backend.SessionSecrets {
    const { browser, ready } = this.own;
    const { control } = ready;
    const { leaseId, principalId } = this.lease;
    const vault = () => {
      browser.assertActive();
      return browser.vault as SecretVault;
    };
    const assertMayChange = () => {
      if (control.capability === "read")
        throw new ControlAuthError("capability_exceeded", leaseId, "read capability cannot change secrets");
    };
    return {
      async register(name, value, options) {
        assertMayChange();
        // Nothing may use it before every page is watched for it.
        return vault().registerArmed(name, value, { ...options, principalId }, () => control.guarded());
      },
      list: async () => vault().list(),
      async delete(name) {
        assertMayChange();
        return vault().delete(name);
      },
    };
  }

  async guards() {
    const { browser } = this.own;
    // Once it is over it has forgotten them.
    browser.assertActive();
    return { secrets: browser.vault?.contents() };
  }

  async saveProfile(
    profileId: string,
    { allowedOrigins, expectedVersion }: Backend.SaveProfileOptions,
  ): Promise<Contracts.EncryptedProfileMetadata> {
    const captured = await this.captureProfileData(allowedOrigins);
    const { principalId } = this.lease;
    return new LoginFolder().store.save({ principalId, profileId, expectedVersion, ...captured });
  }

  get endedBy(): Contracts.RetirementReason | undefined {
    return this.own.browser.endedBy;
  }
  touch(): void {
    this.control.use()();
  }
  async isOver(): Promise<boolean> {
    return this.endedBy !== undefined;
  }

  setRequestHook(handler: Contracts.RequestHookHandler | null): Promise<void> {
    return this.control.setRequestHook(handler);
  }

  async listTraces(): Promise<Contracts.ListLeaseTracesReply> {
    return defined({
      active: this.tracer.active,
      traces: this.tracer.finished.map(({ summary }) => summary),
    });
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
    const { browser } = this.own;
    browser.assertActive();
    return browser.machine.rotateProxy(proxy, { closeActiveConnections });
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
    ttlMs = mode === "watch" ? DEFAULT_VIEW_MS : WIRE_LIMITS.DEFAULT_REVIEW_MS,
    ...options
  }: Parameters<Backend.SessionBackend["openLiveView"]>[0]): Promise<Backend.LiveViewEndpoint> {
    const untilMs = Date.now() + ttlMs;
    if (mode === "interactive") this.own.browser.extendForReview(untilMs);
    const expiresAtMs = Math.min(this.lease.deadlineMs, untilMs);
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
    this.tracer.releaseFinished();
    this.#live.close();
    let retirement: Contracts.RetirementReceipt;
    try {
      await this.close();
    } finally {
      retirement = await this.own.browser.end(reason);
    }
    return retirement;
  }
}
