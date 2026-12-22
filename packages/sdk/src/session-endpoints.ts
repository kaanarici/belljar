import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
// SPDX-License-Identifier: Apache-2.0
import { type CdpBridgeAuditEvent, type CdpBridgeServer, createCdpBridgeServer } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { WIRE_LIMITS } from "@belljar/contracts";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { createLiveViewServer, type LiveViewServer, LiveViewTokenStore } from "@belljar/runtime";
import { RemoteBrowserControl } from "./remote-control.ts";
import { RemoteLeaseProvider } from "./remote-provider.ts";
import type { SessionOpsFacade } from "./session-ops.ts";

export interface OpenCdpEndpointOptions {
  role?: Contracts.ControlRole;
  ttlMs?: number;
  /**
   * `playwright` lets an unmodified Playwright/Puppeteer client drive the owner endpoint (it enables raw
   * `Runtime.enable`, which pages can fingerprint); `quiet` (default) keeps the quiet-CDP guards. Owner only.
   */
  compatibility?: Contracts.CdpCompatibilityMode;
  allowRawRuntimeEnable?: boolean;
  allowedDownloadDir?: string;
  onAudit?: (event: CdpBridgeAuditEvent) => void;
}

export interface CdpBridgeEndpoint {
  readonly leaseId: string;
  readonly generation: number;
  readonly role: Contracts.ControlRole;
  readonly compatibility: Contracts.CdpCompatibilityMode;
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  /** Same as `wsUrl`; pass with `headers` to `chromium.connectOverCDP(wsEndpoint, { headers })`. */
  readonly wsEndpoint: string;
  /** `Authorization: Bearer <token>` for the CDP client; works for local and remote endpoints. */
  readonly headers: Readonly<Record<string, string>>;
  readonly tokenId: string;
  readonly token: string;
  /** Local endpoints only: remote grants never expose their hash. */
  readonly tokenHash?: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  /** Local endpoints only: the remote daemon does not report live connection counts. */
  readonly activeConnections?: number;
  revoke(reason?: string): void;
  close(): Promise<void>;
}

export interface OpenLiveViewOptions {
  /** `watch` (default) streams frames only; `interactive` also forwards clicks, scroll, and keys. */
  mode?: Contracts.LiveViewMode;
  /**
   * How long the link works. An `interactive` link defaults to 5 minutes and keeps the session alive for all
   * of it, or is refused when the session would pass its limit of 24 hours. A `watch` link never extends it.
   */
  ttlMs?: number;
  /** Per-viewer frame cap. */
  fps?: number;
  /** Local sessions only: screencast tuning for the first live view opened on the session. */
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
}

export interface LiveViewEndpoint {
  readonly leaseId: string;
  readonly generation: number;
  readonly mode: Contracts.LiveViewMode;
  /** Embeddable viewer (`<iframe src>`); the token rides in the URL fragment, never sent to servers. */
  readonly url: string;
  readonly streamUrl: string;
  readonly frameUrl: string;
  readonly inputUrl: string;
  readonly tokenId: string;
  readonly token: string;
  readonly expiresAtMs: number;
  readonly isClosed: boolean;
  /** Revokes this endpoint's token (or another local live-view token) and cuts its streams. */
  revokeToken(tokenIdOrHash?: string): boolean;
  close(): Promise<void>;
}

const bearerHeaders = (token: string): Readonly<Record<string, string>> =>
  Object.freeze({ Authorization: `Bearer ${token}` });

export function resolveCompatibility(
  role: Contracts.ControlRole,
  compatibility: Contracts.CdpCompatibilityMode | undefined,
) {
  const mode = compatibility ?? "quiet";
  if (mode === "playwright" && role !== "owner") {
    throw new TypeError('compatibility: "playwright" needs an owner endpoint (attach mode "exclusive")');
  }
  return mode;
}

export interface SessionBindings {
  lease: Contracts.ReadyLease;
  control: Contracts.BrowserControl;
  controlToken: Contracts.ScopedControlToken;
  runtime: SessionOpsFacade;
  provider: Contracts.LeaseProvider;
}
export class SessionEndpoints {
  constructor(
    private readonly lease: Contracts.ReadyLease,
    private readonly control: Contracts.BrowserControl,
    private readonly controlToken: Contracts.ScopedControlToken,
    private readonly provider: Contracts.LeaseProvider,
    private readonly runtime: SessionOpsFacade,
  ) {}

  readonly endpointClosers = new Set<() => Promise<void>>();
  private readonly liveViewTokenStore = new LiveViewTokenStore();
  private liveViewServer: LiveViewServer | null = null;

  #trackGrant(control: RemoteBrowserControl, grantId: string) {
    let pending: Promise<void> | undefined;
    const close = () => {
      pending ??= control
        .revokeControlGrant(grantId)
        .then(() => {
          this.endpointClosers.delete(close);
        })
        .catch((error) => {
          pending = undefined;
          throw error;
        });
      return pending;
    };
    this.endpointClosers.add(close);
    return { close, isClosed: () => !this.endpointClosers.has(close) };
  }

  async openCdpEndpoint(options: OpenCdpEndpointOptions = {}): Promise<CdpBridgeEndpoint> {
    const role: Contracts.ControlRole = options.role ?? "owner";
    const compatibility = resolveCompatibility(role, options.compatibility);
    if (this.control instanceof RemoteBrowserControl && this.provider instanceof RemoteLeaseProvider) {
      const remoteCtrl = this.control;
      const ttl = options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {};
      const issued = await remoteCtrl.issueControlGrant(
        role === "observer"
          ? { op: "issue", scope: "cdp_observer", ...ttl }
          : {
              op: "issue",
              scope: "cdp_owner",
              ...ttl,
              ...(options.compatibility ? { compatibility } : {}),
            },
      );
      if (issued.endpoint.scope !== "cdp_owner" && issued.endpoint.scope !== "cdp_observer") {
        throw new Error("Unexpected endpoint scope returned for CDP grant");
      }
      const base = new URL(this.provider.baseOrigin);
      const wsProto = base.protocol === "https:" ? "wss:" : "ws:";
      const httpUrl = `${base.origin}${issued.endpoint.discoveryPath}`;
      const wsUrl = `${wsProto}//${base.host}${issued.endpoint.wsPath}`;
      const tracked = this.#trackGrant(remoteCtrl, issued.grant.grantId);
      return {
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        role,
        compatibility,
        port: Number(base.port || (base.protocol === "https:" ? 443 : 80)),
        httpUrl,
        wsUrl,
        wsEndpoint: wsUrl,
        headers: bearerHeaders(issued.grant.token),
        tokenId: issued.grant.grantId,
        token: issued.grant.token,
        expiresAtMs: issued.grant.expiresAtMs,
        get isClosed(): boolean {
          return tracked.isClosed();
        },
        revoke(): void {
          void tracked
            .close()
            .catch(() => debuglog("belljar")("session-endpoints: Tracked endpoint cleanup failed"));
        },
        close: tracked.close,
      };
    }

    let targetControl: Contracts.BrowserControl;
    let token: Contracts.ScopedControlToken;
    let ownsControl = false;

    if (role === "owner") {
      targetControl = this.control;
      token = this.controlToken;
    } else {
      if (!this.provider.issueControlToken) {
        throw new Error("LeaseProvider does not support issuing observer tokens for CDP bridge");
      }
      token = this.provider.issueControlToken(this.lease.leaseId, this.lease.generation, {
        role: "observer",
        capability: "read",
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      });
      targetControl = await this.provider.openControl(this.lease, "read", {
        token: token.token,
        role: "observer",
      });
      ownsControl = true;
    }

    const closeTarget = async () => {
      if (ownsControl)
        await targetControl
          .close()
          .catch(() => debuglog("belljar")("session-endpoints: Target cleanup failed"));
    };
    const effectiveDeadline =
      options.ttlMs !== undefined
        ? Math.min(this.lease.deadlineMs, token.expiresAtMs, Date.now() + options.ttlMs)
        : Math.min(this.lease.deadlineMs, token.expiresAtMs);
    const allowedDownloadDir = options.allowedDownloadDir ?? this.runtime.downloadDirectory ?? undefined;

    const writerId = `driver:${token.tokenId ?? randomUUID()}`;
    let bridge: CdpBridgeServer;
    try {
      bridge = await createCdpBridgeServer({
        writerId,
        control: targetControl,
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        role,
        tokenHash: token.tokenHash,
        allowRawRuntimeEnable: Boolean(options.allowRawRuntimeEnable) || compatibility === "playwright",
        ...(allowedDownloadDir ? { allowedDownloadDir } : {}),
        deadlineMs: effectiveDeadline,
        ...(options.onAudit ? { onAudit: options.onAudit } : {}),
      });
    } catch (error) {
      await closeTarget();
      throw error;
    }

    const closeEndpoint = async (): Promise<void> => {
      this.endpointClosers.delete(closeEndpoint);
      await bridge.close();
      // The session owner closing its own endpoint is an explicit return, unlike a socket that just went away.
      const writers = getGuardedControlBridge(targetControl)?.writers;
      if (role === "owner" && writers?.interval?.writer.id === writerId) writers.takeBack({ reviewed: true });
      await closeTarget();
    };
    this.endpointClosers.add(closeEndpoint);

    return {
      leaseId: bridge.leaseId,
      generation: bridge.generation,
      role: bridge.role,
      compatibility,
      port: bridge.port,
      httpUrl: bridge.httpUrl,
      wsUrl: bridge.wsUrl,
      wsEndpoint: bridge.wsUrl,
      headers: bearerHeaders(token.token),
      tokenId: token.tokenId,
      token: token.token,
      tokenHash: token.tokenHash,
      expiresAtMs: effectiveDeadline,
      get isClosed(): boolean {
        return bridge.isClosed;
      },
      get activeConnections(): number {
        return bridge.activeConnections;
      },
      revoke(reason?: string): void {
        bridge.revoke(reason);
      },
      close: closeEndpoint,
    };
  }

  issueLiveViewToken(ttlMs?: number): Contracts.ScopedLiveViewToken {
    return this.liveViewTokenStore.issue(this.lease, ttlMs);
  }

  revokeLiveViewToken(tokenIdOrHash: string): boolean {
    if (this.liveViewServer) {
      return this.liveViewServer.revokeToken(tokenIdOrHash);
    }
    return this.liveViewTokenStore.revokeToken(this.lease.leaseId, tokenIdOrHash);
  }

  /** Keeps a local session alive for a review of `ttlMs`, or refuses it before anyone is shown the page. */
  extendForReview(ttlMs: number = WIRE_LIMITS.DEFAULT_REVIEW_MS): number {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError("ttlMs must be a positive finite number");
    const { leaseId, generation } = this.lease;
    const deadlineMs = this.provider.extendForReview?.(leaseId, generation, Date.now() + ttlMs);
    if (deadlineMs !== undefined) this.lease.deadlineMs = deadlineMs;
    else if (Date.now() + ttlMs > this.lease.deadlineMs)
      throw new RangeError("This browser provider cannot keep the session alive for the whole review");
    return ttlMs;
  }

  async openLiveView(options: OpenLiveViewOptions): Promise<LiveViewEndpoint> {
    const mode: Contracts.LiveViewMode = options.mode ?? "watch";
    if (this.control instanceof RemoteBrowserControl) {
      const remoteCtrl = this.control;
      const issued = await remoteCtrl.issueControlGrant({
        op: "issue",
        scope: "live_view",
        mode,
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.fps !== undefined ? { fps: options.fps } : {}),
      });
      const { endpoint, grant } = issued;
      // The server kept the session alive for the review.
      this.lease.deadlineMs = Math.max(this.lease.deadlineMs, grant.expiresAtMs);
      if (endpoint.scope !== "live_view") {
        throw new Error("Unexpected endpoint scope returned for live-view grant");
      }
      const origin = new URL(endpoint.url).origin;
      const tracked = this.#trackGrant(remoteCtrl, grant.grantId);
      return {
        leaseId: this.lease.leaseId,
        generation: this.lease.generation,
        mode: endpoint.mode,
        url: `${endpoint.url}#token=${encodeURIComponent(grant.token)}`,
        streamUrl: `${origin}${endpoint.streamPath}`,
        frameUrl: `${origin}${endpoint.framePath}`,
        inputUrl: `${origin}${endpoint.inputPath}`,
        tokenId: grant.grantId,
        token: grant.token,
        expiresAtMs: grant.expiresAtMs,
        get isClosed(): boolean {
          return tracked.isClosed();
        },
        revokeToken(tokenIdOrHash = grant.grantId): boolean {
          if (tokenIdOrHash !== grant.grantId) return false;
          void tracked
            .close()
            .catch(() => debuglog("belljar")("session-endpoints: Tracked endpoint cleanup failed"));
          return true;
        },
        close: tracked.close,
      };
    }

    const ttlMs = mode === "interactive" ? this.extendForReview(options.ttlMs) : options.ttlMs;
    if (!this.liveViewServer || this.liveViewServer.isClosed) {
      this.liveViewServer = await createLiveViewServer({
        control: this.control,
        lease: this.lease,
        tokenStore: this.liveViewTokenStore,
        onHumanInput: () => this.runtime.recordHumanInteraction(),
        ...(options.fps !== undefined ? { fps: options.fps } : {}),
        ...(options.quality !== undefined ? { quality: options.quality } : {}),
        ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
        ...(options.everyNthFrame !== undefined ? { everyNthFrame: options.everyNthFrame } : {}),
      });
    }
    const server = this.liveViewServer;
    const token = server.issueToken(ttlMs, mode);
    let revoked = false;
    const revoke = (tokenIdOrHash: string = token.tokenId): boolean => {
      const ok = server.revokeToken(tokenIdOrHash);
      if (ok && tokenIdOrHash === token.tokenId) revoked = true;
      return ok;
    };
    return {
      leaseId: server.leaseId,
      generation: server.generation,
      mode,
      url: `${server.pageUrl}#token=${encodeURIComponent(token.token)}`,
      streamUrl: server.streamUrl,
      frameUrl: server.frameUrl,
      inputUrl: server.inputUrl,
      tokenId: token.tokenId,
      token: token.token,
      expiresAtMs: token.expiresAtMs,
      get isClosed(): boolean {
        return revoked || server.isClosed;
      },
      revokeToken: revoke,
      async close(): Promise<void> {
        revoke();
      },
    };
  }
  async close() {
    await this.liveViewServer
      ?.close()
      .catch(() => debuglog("belljar")("session-endpoints: Live view cleanup failed"));
    this.liveViewServer = null;
    this.liveViewTokenStore.revokeLease(this.lease.leaseId);
  }
}
