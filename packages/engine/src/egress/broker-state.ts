import http from "node:http";
import https from "node:https";
import type net from "node:net";
import tls from "node:tls";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { createEmptyResourceByteMap } from "@belljar/contracts";
import { parsePemCertificates } from "@belljar/contracts/proxy";
import { applyBlindInjectionsToHttpHeaders } from "./blind-injection.ts";
import { SECRET_WEBSOCKET_BLOCKED } from "./broker-streams.ts";
import {
  type ParsedProxyRouteRule,
  type ParsedUpstreamProxy,
  parseProxyRoutes,
  parseUpstreamProxyConfig,
} from "./proxy-config.ts";
import { type ProxyCandidates, resolveProxyChainForHost } from "./proxy-routing.ts";
import { BoundedRing } from "./ring.ts";
import type { SecretVault } from "./secret-tripwire.ts";
import { type ParsedTarget, redactHeaders, type resolveAndValidateTarget } from "./target-policy.ts";
import { composeSecretVaults, type SecretVaultLike } from "./vault-compose.ts";

const DEFAULT_STRIPPED_BYTES_ESTIMATE: Record<Contracts.StrippableResourceType, number> = {
  image: 85_000,
  font: 45_000,
  media: 350_000,
};

export type ValidatedAddress = Extract<
  Awaited<ReturnType<typeof resolveAndValidateTarget>>,
  { allowed: true }
>;

export interface ActiveBinding {
  readonly leaseId: string;
  readonly generation: number;
  readonly epoch: number;
  readonly policy: Contracts.EgressPolicy;
  /** The lease's own secrets; dropped with the binding on `revoke()`. */
  readonly secretVault?: SecretVaultLike;
  /** Principal the lease runs for: principal-scoped blind injections only match it. */
  readonly principalId?: string;
}

export interface ReceiptContext {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly target: ParsedTarget;
  readonly resourceType: Contracts.ResourceType;
  readonly startedAtMs: number;
  readonly requestHeaders: Record<string, string>;
}

export function receiptBase(
  binding: ActiveBinding,
  ctx: ReceiptContext,
): Omit<
  Contracts.NetworkReceipt,
  "status" | "allowed" | "blockedReason" | "bytesSent" | "bytesReceived" | "responseHeaders" | "bodyMeta"
> {
  return {
    requestId: ctx.requestId,
    leaseId: binding.leaseId,
    generation: binding.generation,
    method: ctx.method,
    url: ctx.url,
    origin: ctx.target.origin,
    host: ctx.target.hostname,
    resourceType: ctx.resourceType,
    startedAtMs: ctx.startedAtMs,
    durationMs: Date.now() - ctx.startedAtMs,
    requestHeaders: ctx.requestHeaders,
  };
}
export const MAX_RECEIPTS_PER_LEASE = 1000;

/** Computes the wire byte length of an HTTP/1.x start-line and header block including CRLF terminators. */
export function estimateHttpHeadBytes(
  firstLine: string,
  headers: http.OutgoingHttpHeaders | http.IncomingHttpHeaders,
): number {
  let bytes = Buffer.byteLength(firstLine) + 4;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [String(value)];
    for (const item of values) {
      bytes += Buffer.byteLength(key) + 2 + Buffer.byteLength(String(item)) + 2;
    }
  }
  return bytes;
}

export interface HostEgressBrokerOptions {
  upstreamTimeoutMs?: number;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  upstreamProxyCa?: string | Buffer | Array<string | Buffer>;
  /** Per-domain routing rules; first match wins. Defaults to `upstreamProxy.routes`. */
  proxyRoutes?: readonly Contracts.ProxyRouteRule[];
  /** Extra PEM roots (corporate MITM CA) trusted for HTTPS upstream proxies on top of the system store. */
  caBundlePem?: string | readonly string[];
  strippedBytesEstimateByType?: Partial<Record<Contracts.StrippableResourceType, number>>;
  /** Blocks any request that carries a vault secret to an origin outside that secret's scope. */
  secretVault?: SecretVault;
  onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
}

/** System roots plus the corporate bundle (and any explicit proxy CA); without a bundle, `upstreamProxyCa` as-is. */
function effectiveProxyCa(
  upstreamProxyCa: HostEgressBrokerOptions["upstreamProxyCa"],
  caBundlePem: HostEgressBrokerOptions["caBundlePem"],
): HostEgressBrokerOptions["upstreamProxyCa"] {
  if (caBundlePem === undefined) return upstreamProxyCa;
  const explicit =
    upstreamProxyCa === undefined ? [] : Array.isArray(upstreamProxyCa) ? upstreamProxyCa : [upstreamProxyCa];
  return [...tls.rootCertificates, ...parsePemCertificates(caBundlePem), ...explicit];
}

export class BrokerState {
  readonly sockets = new Set<net.Socket>();
  readonly activeUpstreamReqs = new Set<http.ClientRequest>();
  readonly activeUpstreamResponses = new Set<http.IncomingMessage>();
  httpAgent = new http.Agent({ keepAlive: false });
  httpsAgent = new https.Agent({ keepAlive: false });
  /** Raised for one lease by `waitForSite`; every new lease starts from the default. */
  upstreamTimeoutMs: number;
  readonly defaultUpstreamTimeoutMs: number;
  readonly defaultUpstreamProxy: ParsedUpstreamProxy | null;
  readonly defaultFallbackProxies: readonly ParsedUpstreamProxy[];
  upstreamProxy: ParsedUpstreamProxy | null;
  fallbackProxies: readonly ParsedUpstreamProxy[];
  readonly upstreamProxyCa?: string | Buffer | Array<string | Buffer>;
  readonly defaultProxyRoutes?: readonly ParsedProxyRouteRule[];
  proxyRoutes: readonly ParsedProxyRouteRule[];
  proxyRotations = 0;
  /** Incremented whenever active connections are torn down (`revoke()` or `rotateProxy` with close). */
  closeEpoch = 0;
  tier: Contracts.EgressTier;
  egressLabel: string;
  costUsdPerGb: number;
  readonly strippedBytesEstimateByType: Record<Contracts.StrippableResourceType, number>;
  readonly #secretVault?: SecretVault;
  readonly #onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
  binding: ActiveBinding | null = null;
  bindingEpoch = 0;
  readonly receipts = new BoundedRing<Contracts.NetworkReceipt>(MAX_RECEIPTS_PER_LEASE);
  /** Notified with each receipt right after it lands in `receipts`. */
  readonly receiptListeners = new Set<(receipt: Contracts.NetworkReceipt) => void>();
  byteTotals: Record<Contracts.ResourceType, number> = createEmptyResourceByteMap();
  totalBytes = 0;
  ingressBytes = 0;
  egressBytes = 0;
  blockedRequests = 0;
  strippedRequests = 0;
  strippedBytesEstimate = 0;
  proxyFailovers = 0;
  failoverTargetLabel: string | undefined;
  failoverReasons: string[] = [];

  /** Ordered dial candidates for a destination host; `null` means direct. */
  proxyCandidatesFor(hostname: string): ProxyCandidates {
    return resolveProxyChainForHost(hostname, this.upstreamProxy, this.proxyRoutes, this.fallbackProxies);
  }

  /** Points egress at `proxy` (or direct), taking its fallbacks and routes unless explicit routes are given. */
  applyUpstreamProxy(
    proxy: ParsedUpstreamProxy | null,
    explicitRoutes?: readonly ParsedProxyRouteRule[],
    useDefaults = false,
  ): void {
    this.upstreamProxy = proxy;
    this.fallbackProxies =
      proxy?.fallbackProxies && proxy.fallbackProxies.length > 0
        ? proxy.fallbackProxies
        : useDefaults
          ? this.defaultFallbackProxies
          : [];
    this.proxyRoutes =
      explicitRoutes ?? proxy?.routes ?? (useDefaults ? (this.defaultProxyRoutes ?? []) : []);
    this.tier = proxy?.tier ?? "direct";
    this.egressLabel = proxy?.label ?? "direct";
    this.costUsdPerGb = proxy?.costUsdPerGb ?? 0;
  }

  isBindingActive(binding: ActiveBinding): boolean {
    return (
      this.binding !== null &&
      this.binding === binding &&
      this.binding.epoch === binding.epoch &&
      this.binding.generation === binding.generation
    );
  }

  trackSocket(socket: net.Socket): void {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => {
      // swallow reset errors on teardown
    });
  }

  recordBytes(
    binding: ActiveBinding,
    resourceType: Contracts.ResourceType,
    delta: number,
    direction: "ingress" | "egress",
  ): boolean {
    if (!this.isBindingActive(binding)) return false;
    if (delta <= 0) return true;
    this.byteTotals[resourceType] += delta;
    this.totalBytes += delta;
    if (direction === "ingress") {
      this.ingressBytes += delta;
    } else {
      this.egressBytes += delta;
    }
    const maxBytes = binding.policy.maxBytes;
    return maxBytes === undefined || this.totalBytes <= maxBytes;
  }

  recordBlockedRequest(binding: ActiveBinding | null, strippedType?: Contracts.StrippableResourceType): void {
    if (binding !== null && !this.isBindingActive(binding)) return;
    this.blockedRequests += 1;
    if (strippedType) {
      this.strippedRequests += 1;
      this.strippedBytesEstimate += this.strippedBytesEstimateByType[strippedType];
    }
  }

  pushReceipt(binding: ActiveBinding, receipt: Contracts.NetworkReceipt): void {
    if (!this.isBindingActive(binding)) return;
    const { method, origin, host } = receipt;
    const shown = {
      ...receipt,
      method: this.scrub(method),
      origin: this.scrub(origin),
      host: this.scrub(host),
    };
    this.receipts.push(shown);
    for (const listener of this.receiptListeners) listener(shown);
  }

  /** Provider and lease vaults together, or `undefined` when there is nothing to scan for. */
  activeVault(): SecretVaultLike | undefined {
    const vault = this.#vault();
    return vault && vault.size > 0 ? vault : undefined;
  }

  scrub(text: string): string {
    return this.#vault()?.redact(text) ?? text;
  }

  /** Places matching blind-injected secrets on an outbound plain-HTTP header set (never on receipts). */
  injectBlindSecrets(
    binding: ActiveBinding,
    headers: http.OutgoingHttpHeaders,
    url: URL,
    method: string,
    requestHeaders?: http.IncomingHttpHeaders,
  ): void {
    const entries = this.activeVault()?.resolveBlindInjections(url.href, method, binding.principalId);
    if (entries?.length) {
      applyBlindInjectionsToHttpHeaders(headers, url, method, entries, {
        headers: requestHeaders ?? (headers as Record<string, string | readonly string[] | undefined>),
      });
    }
  }

  #vault(): SecretVaultLike | undefined {
    const provider = this.#secretVault;
    const lease = this.binding?.secretVault;
    return provider && lease ? composeSecretVaults(provider, lease) : (lease ?? provider);
  }

  scrubHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
    const out = redactHeaders(headers);
    for (const key of Object.keys(out)) out[key] = this.scrub(out[key] ?? "");
    return out;
  }

  refuseSecretWebSocket(binding: ActiveBinding, ctx: ReceiptContext): void {
    this.recordRefusal(binding, ctx, SECRET_WEBSOCKET_BLOCKED);
  }

  recordRefusal(binding: ActiveBinding, ctx: ReceiptContext, blockedReason: string): void {
    this.recordBlockedRequest(binding);
    this.pushReceipt(binding, {
      ...receiptBase(binding, ctx),
      status: 403,
      allowed: false,
      blockedReason,
      bytesSent: 0,
      bytesReceived: 0,
      responseHeaders: {},
    });
  }

  recordExfil(binding: ActiveBinding, ctx: ReceiptContext, event: Contracts.ExfilAttemptEvent): void {
    this.recordRefusal(binding, ctx, "exfiltration_blocked");
    try {
      this.#onExfilAttempt?.(event);
    } catch {
      // an observer failure must never reopen the request

      debuglog("belljar")("broker-state: Audit callback failed");
    }
  }
  constructor(options: HostEgressBrokerOptions) {
    this.defaultUpstreamTimeoutMs = Math.max(50, options.upstreamTimeoutMs ?? 30_000);
    this.upstreamTimeoutMs = this.defaultUpstreamTimeoutMs;
    this.defaultUpstreamProxy = options.upstreamProxy
      ? parseUpstreamProxyConfig(options.upstreamProxy)
      : null;
    this.defaultFallbackProxies = (options.fallbackUpstreamProxies ?? []).map((fb) =>
      parseUpstreamProxyConfig(fb, false),
    );
    if (options.proxyRoutes) this.defaultProxyRoutes = parseProxyRoutes(options.proxyRoutes);
    this.upstreamProxy = null;
    this.fallbackProxies = [];
    this.proxyRoutes = [];
    this.tier = "direct";
    this.egressLabel = "direct";
    this.costUsdPerGb = 0;
    this.applyUpstreamProxy(this.defaultUpstreamProxy, this.defaultProxyRoutes, true);
    this.upstreamProxyCa = effectiveProxyCa(options.upstreamProxyCa, options.caBundlePem);
    this.strippedBytesEstimateByType = {
      ...DEFAULT_STRIPPED_BYTES_ESTIMATE,
      ...options.strippedBytesEstimateByType,
    };
    this.#secretVault = options.secretVault;
    this.#onExfilAttempt = options.onExfilAttempt;
  }
}
