import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import type * as Contracts from "@belljar/contracts";
import { createEmptyResourceByteMap } from "@belljar/contracts";
import { BrokerState, type HostEgressBrokerOptions } from "./broker-state.ts";
import { handleConnectRequest } from "./connect-tunnel.ts";
import { failProxyResponse } from "./exchange-streams.ts";
import { handleHttpProxyRequest } from "./http-forwarding.ts";
import { type PinnedProxyHostMap, parseProxyRoutes, parseUpstreamProxyConfig } from "./proxy-config.ts";
import type { SecretVaultLike } from "./vault-compose.ts";

const BYTES_PER_DECIMAL_GB = 1_000_000_000;

export class HostEgressBroker {
  readonly #state: BrokerState;
  private readonly server: http.Server;
  private _port = 0;

  private constructor(options: HostEgressBrokerOptions = {}) {
    this.#state = new BrokerState(options);
    this.server = http.createServer((req, res) => {
      void handleHttpProxyRequest(this.#state, req, res).catch(() => {
        failProxyResponse(res, "internal_proxy_error");
      });
    });
    this.server.on("connect", (req, clientSocket, head) => {
      void handleConnectRequest(this.#state, req, clientSocket as net.Socket, head).catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.destroy();
        }
      });
    });
    this.server.on("connection", (socket) => {
      this.#state.trackSocket(socket);
    });
  }

  static async start(options?: HostEgressBrokerOptions): Promise<HostEgressBroker> {
    const broker = new HostEgressBroker(options);
    broker.server.listen(0, "127.0.0.1");
    await once(broker.server, "listening");
    broker._port = (broker.server.address() as net.AddressInfo).port;
    return broker;
  }

  get port(): number {
    return this._port;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get hasUpstreamProxy(): boolean {
    return this.#state.upstreamProxy !== null;
  }

  bind(
    leaseId: string,
    generation: number,
    policy: Contracts.EgressPolicy,
    upstreamProxyOverride?: Contracts.UpstreamProxyConfig,
    leaseSecretVault?: SecretVaultLike,
    principalId?: string,
  ): void {
    const state = this.#state;
    if (state.binding !== null) {
      throw new Error(
        `HostEgressBroker is already bound to lease ${state.binding.leaseId} (generation ${state.binding.generation}); call revoke() before re-binding to ${leaseId} (generation ${generation})`,
      );
    }
    if (upstreamProxyOverride)
      state.applyUpstreamProxy(parseUpstreamProxyConfig(upstreamProxyOverride), undefined, true);
    else state.applyUpstreamProxy(state.defaultUpstreamProxy, state.defaultProxyRoutes, true);
    state.upstreamTimeoutMs = state.defaultUpstreamTimeoutMs;
    state.bindingEpoch += 1;
    state.binding = {
      leaseId,
      generation,
      epoch: state.bindingEpoch,
      policy,
      ...(leaseSecretVault ? { secretVault: leaseSecretVault } : {}),
      ...(principalId ? { principalId } : {}),
    };
    state.receipts.clear();
    state.byteTotals = createEmptyResourceByteMap();
    state.totalBytes = 0;
    state.ingressBytes = 0;
    state.egressBytes = 0;
    state.blockedRequests = 0;
    state.strippedRequests = 0;
    state.strippedBytesEstimate = 0;
    state.proxyFailovers = 0;
    state.proxyRotations = 0;
    state.failoverTargetLabel = undefined;
    state.failoverReasons = [];
  }

  /**
   * Switches upstream egress mid-session without revoking the binding. By default open sockets are closed
   * so Chrome reconnects through the new exit; pass `closeActiveConnections: false` to let them drain.
   */
  rotateProxy(
    nextProxy: Contracts.UpstreamProxyConfig | null,
    options: {
      closeActiveConnections?: boolean;
      proxyRoutes?: readonly Contracts.ProxyRouteRule[];
      pinnedProxyHosts?: PinnedProxyHostMap;
    } = {},
  ): Contracts.RotateProxyReply {
    const state = this.#state;
    const parsed = nextProxy ? parseUpstreamProxyConfig(nextProxy, true, options.pinnedProxyHosts) : null;
    const routes = options.proxyRoutes
      ? parseProxyRoutes(options.proxyRoutes, options.pinnedProxyHosts)
      : undefined;
    // Preserve operator-configured default routes/fallbacks when switching to another proxy,
    // and clear them only when explicitly rotating to direct (`null`).
    state.applyUpstreamProxy(parsed, routes, parsed !== null);
    state.proxyRotations += 1;
    if (options.closeActiveConnections !== false) {
      this.#closeConnections();
    } else {
      // Fresh agents for new requests; in-flight requests keep their old (non-keepalive) agent until done.
      state.httpAgent = new http.Agent({ keepAlive: false });
      state.httpsAgent = new https.Agent({ keepAlive: false });
    }
    return {
      ok: true,
      tier: state.tier,
      egressLabel: state.egressLabel,
      hasUpstreamProxy: state.upstreamProxy !== null,
      rotationCount: state.proxyRotations,
    };
  }

  /** Waits at least `ms` for a silent site, also on connections already open, until this lease ends. */
  waitForSite(ms: number): void {
    const state = this.#state;
    if (ms <= state.upstreamTimeoutMs) return;
    state.upstreamTimeoutMs = ms;
    for (const socket of state.sockets) if (socket.timeout) socket.setTimeout(ms);
  }

  revoke(): void {
    const state = this.#state;
    state.bindingEpoch += 1;
    state.binding = null;
    this.#closeConnections();
  }

  #closeConnections(): void {
    const state = this.#state;
    state.closeEpoch += 1;
    for (const upstreamRes of state.activeUpstreamResponses) {
      upstreamRes.destroy();
    }
    state.activeUpstreamResponses.clear();
    for (const upstreamReq of state.activeUpstreamReqs) {
      upstreamReq.destroy();
    }
    state.activeUpstreamReqs.clear();
    for (const socket of state.sockets) {
      socket.destroy();
    }
    state.sockets.clear();
    state.httpAgent.destroy();
    state.httpsAgent.destroy();
    state.httpAgent = new http.Agent({ keepAlive: false });
    state.httpsAgent = new https.Agent({ keepAlive: false });
  }

  getReceipts(): Contracts.NetworkReceipt[] {
    return this.#state.receipts.toArray();
  }

  /** Calls `listener` with every receipt the active binding records; the returned unsubscribe is idempotent. */
  onReceipt(listener: (receipt: Contracts.NetworkReceipt) => void): () => void {
    const listeners = this.#state.receiptListeners;
    const entry = (receipt: Contracts.NetworkReceipt): void => listener(receipt);
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
    };
  }

  get droppedReceipts(): number {
    return this.#state.receipts.dropped;
  }

  getBytesByResourceType(): Record<Contracts.ResourceType, number> {
    return { ...this.#state.byteTotals };
  }

  getTotalBytes(): number {
    return this.#state.totalBytes;
  }

  recordExternalStripped(resourceType: Contracts.StrippableResourceType): void {
    const state = this.#state;
    state.blockedRequests += 1;
    state.strippedRequests += 1;
    state.strippedBytesEstimate += state.strippedBytesEstimateByType[resourceType];
  }

  getMeteringStats(): Contracts.EgressMeteringStats {
    const state = this.#state;
    const totalBilledBytes = state.ingressBytes + state.egressBytes;
    const estimatedTrafficCostUsd = Number(
      ((totalBilledBytes / BYTES_PER_DECIMAL_GB) * state.costUsdPerGb).toFixed(8),
    );
    const estimatedSavedTrafficCostUsd = Number(
      ((state.strippedBytesEstimate / BYTES_PER_DECIMAL_GB) * state.costUsdPerGb).toFixed(8),
    );
    return {
      tier: state.tier,
      egressLabel: state.egressLabel,
      costUsdPerGb: state.costUsdPerGb,
      ingressBytes: state.ingressBytes,
      egressBytes: state.egressBytes,
      totalBilledBytes,
      blockedRequests: state.blockedRequests,
      strippedRequests: state.strippedRequests,
      strippedBytesEstimate: state.strippedBytesEstimate,
      estimatedTrafficCostUsd,
      estimatedSavedTrafficCostUsd,
      bytesByResourceType: { ...state.byteTotals },
      droppedReceipts: state.receipts.dropped,
      ...(state.proxyRotations > 0 ? { proxyRotations: state.proxyRotations } : {}),
      ...(state.proxyFailovers > 0
        ? {
            proxyFailovers: state.proxyFailovers,
            ...(state.failoverTargetLabel ? { failoverTargetLabel: state.failoverTargetLabel } : {}),
            ...(state.failoverReasons.length > 0 ? { failoverReasons: [...state.failoverReasons] } : {}),
          }
        : {}),
    };
  }

  async close(): Promise<void> {
    this.revoke();
    this.#state.receiptListeners.clear();
    this.#state.httpAgent.destroy();
    this.#state.httpsAgent.destroy();
    this.server.closeIdleConnections?.();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
