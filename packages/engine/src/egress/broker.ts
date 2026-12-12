// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  createEmptyResourceByteMap,
  type EgressMeteringStats,
  type EgressPolicy,
  type EgressTier,
  type ExfilAttemptEvent,
  type NetworkReceipt,
  READ_ONLY_EGRESS_BLOCKED,
  READ_ONLY_EGRESS_METHODS,
  type ResourceType,
  type StrippableResourceType,
  type UpstreamProxyConfig,
} from "@belljar/contracts";
import { formatAuthorityHost } from "./ip.ts";
import {
  FAILOVER_CONNECT_STATUSES,
  type ParsedUpstreamProxy,
  parseUpstreamProxyConfig,
  sanitizeUpstreamErrorReason,
} from "./proxy-pool.ts";
import { BoundedRing } from "./ring.ts";
import { SECRET_SCAN_BODY_LIMIT, type SecretVault } from "./secret-tripwire.ts";
import {
  evaluateTargetPolicy,
  type ParsedTarget,
  parseConnectAuthority,
  parseTargetUrl,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
} from "./target-policy.ts";

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)(?:$|\?)/i;
const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)(?:$|\?)/i;
const MEDIA_EXT = /\.(?:mp4|webm|ogg|mp3|wav|m4a|m4v|m3u8|ts)(?:$|\?)/i;
const SCRIPT_EXT = /\.(?:m?js|cjs)(?:$|\?)/i;
const STYLE_EXT = /\.css(?:$|\?)/i;

function inferHttpResourceType(urlPath: string, headers: http.IncomingHttpHeaders): ResourceType {
  const secDest = String(headers["sec-fetch-dest"] ?? "").toLowerCase();
  if (secDest === "document" || secDest === "iframe") return "document";
  if (secDest === "image") return "image";
  if (secDest === "font") return "font";
  if (secDest === "audio" || secDest === "video") return "media";
  if (secDest === "script") return "script";
  if (secDest === "style") return "stylesheet";

  if (IMAGE_EXT.test(urlPath)) return "image";
  if (FONT_EXT.test(urlPath)) return "font";
  if (MEDIA_EXT.test(urlPath)) return "media";
  if (SCRIPT_EXT.test(urlPath)) return "script";
  if (STYLE_EXT.test(urlPath)) return "stylesheet";

  const accept = String(headers.accept ?? "").toLowerCase();
  if (accept.startsWith("image/")) return "image";
  if (accept.startsWith("video/") || accept.startsWith("audio/")) return "media";
  if (accept.includes("text/html")) return "document";
  if (accept.includes("application/json")) return "fetch";
  return "other";
}

function isStrippedType(resourceType: ResourceType, strip?: StrippableResourceType[]): boolean {
  if (!strip || strip.length === 0) return false;
  return (
    (resourceType === "image" || resourceType === "media" || resourceType === "font") &&
    strip.includes(resourceType)
  );
}

const BYTES_PER_DECIMAL_GB = 1_000_000_000;

const DEFAULT_STRIPPED_BYTES_ESTIMATE: Record<StrippableResourceType, number> = {
  image: 85_000,
  font: 45_000,
  media: 350_000,
};

interface ActiveBinding {
  readonly leaseId: string;
  readonly generation: number;
  readonly epoch: number;
  readonly policy: EgressPolicy;
}

interface ReceiptContext {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly target: ParsedTarget;
  readonly resourceType: ResourceType;
  readonly startedAtMs: number;
  readonly requestHeaders: Record<string, string>;
}

function receiptBase(
  binding: ActiveBinding,
  ctx: ReceiptContext,
): Omit<
  NetworkReceipt,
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

function failProxyResponse(res: http.ServerResponse, reason: string, statusCode = 502): void {
  if (res.destroyed) return;
  if (!res.headersSent) {
    try {
      res.writeHead(statusCode, { "content-type": "text/plain" });
      res.end(`upstream_error: ${reason}`);
    } catch {
      res.destroy();
    }
  } else {
    res.destroy();
  }
}

interface BodyPrefix {
  readonly chunks: Buffer[];
  readonly ended: boolean;
  readonly aborted: boolean;
}

/** Buffers up to `limit` bytes of a request body, leaving the stream paused when more remains. */
function readBodyPrefix(req: http.IncomingMessage, limit: number): Promise<BodyPrefix> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    if (req.readableEnded) {
      resolve({ chunks, ended: true, aborted: false });
      return;
    }
    let size = 0;
    const finish = (ended: boolean, aborted: boolean): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      resolve({ chunks, ended, aborted });
    };
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= limit) {
        req.pause();
        finish(false, false);
      }
    };
    const onEnd = (): void => finish(true, false);
    const onClose = (): void => finish(false, true);
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("close", onClose);
  });
}

/** WebSocket (or plaintext tunnel) refused because a registered secret is out of scope for its origin. */
const SECRET_WEBSOCKET_BLOCKED = "secret_websocket_blocked";
const TUNNEL_SNIFF_LIMIT = 16 * 1024;

/**
 * Waits for the first client bytes in a fresh tunnel: a TLS record (`0x16`) is released to `onTls`; anything
 * else is plaintext, buffered up to the end of its request head and handed to `onPlaintext`.
 */
function gatePlaintextTunnel(
  client: net.Socket,
  head: Buffer,
  onTls: (first: Buffer) => void,
  onPlaintext: (first: Buffer) => void,
): void {
  let buffered = head;
  const decide = (): boolean => {
    if (buffered.length === 0) return false;
    if (buffered[0] === 0x16) onTls(buffered);
    else if (buffered.includes("\r\n\r\n") || buffered.length >= TUNNEL_SNIFF_LIMIT) onPlaintext(buffered);
    else return false;
    return true;
  };
  if (decide()) return;
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    if (!decide()) return;
    client.off("data", onData);
  };
  client.on("data", onData);
}

/** Scans a plaintext request tunnelled to `authority` (e.g. a `ws://` handshake) for out-of-scope secrets. */
function inspectTunnelledRequest(
  vault: SecretVault,
  authority: string,
  bytes: Buffer,
): ExfilAttemptEvent | null {
  const [requestLine = "", ...headerLines] =
    bytes.toString("latin1").split("\r\n\r\n")[0]?.split("\r\n") ?? [];
  const path = requestLine.split(" ")[1] ?? "/";
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const url = `http://${authority}${path.startsWith("/") ? path : "/"}`;
  return vault.inspectOutbound({ url, headers, body: bytes });
}

/** True when a plaintext request head (absolute-form proxy request or tunnelled `ws://`) would write under `readOnly`. */
function isReadOnlyViolation(method: string, upgrade: string | undefined): boolean {
  return !READ_ONLY_EGRESS_METHODS.has(method.toUpperCase()) || /websocket/i.test(upgrade ?? "");
}

function tunnelledRequestHead(bytes: Buffer): { method: string; upgrade?: string } {
  const [requestLine = "", ...headerLines] =
    bytes.toString("latin1").split("\r\n\r\n")[0]?.split("\r\n") ?? [];
  const upgrade = headerLines
    .find((line) => /^upgrade\s*:/i.test(line))
    ?.replace(/^upgrade\s*:/i, "")
    .trim();
  return { method: requestLine.split(" ")[0] ?? "", ...(upgrade ? { upgrade } : {}) };
}

export const MAX_RECEIPTS_PER_LEASE = 1000;

export interface HostEgressBrokerOptions {
  upstreamTimeoutMs?: number;
  upstreamProxy?: UpstreamProxyConfig;
  fallbackUpstreamProxies?: readonly UpstreamProxyConfig[];
  upstreamProxyCa?: string | Buffer | Array<string | Buffer>;
  strippedBytesEstimateByType?: Partial<Record<StrippableResourceType, number>>;
  /** Blocks any request that carries a vault secret to an origin outside that secret's scope. */
  secretVault?: SecretVault;
  onExfilAttempt?: (event: ExfilAttemptEvent) => void;
}

export class HostEgressBroker {
  private readonly server: http.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly activeUpstreamReqs = new Set<http.ClientRequest>();
  private readonly activeUpstreamResponses = new Set<http.IncomingMessage>();
  private httpAgent = new http.Agent({ keepAlive: false });
  private httpsAgent = new https.Agent({ keepAlive: false });
  private readonly upstreamTimeoutMs: number;
  readonly #defaultUpstreamProxy: ParsedUpstreamProxy | null;
  readonly #defaultFallbackProxies: readonly ParsedUpstreamProxy[];
  #upstreamProxy: ParsedUpstreamProxy | null;
  #fallbackProxies: readonly ParsedUpstreamProxy[];
  #upstreamProxyCa?: string | Buffer | Array<string | Buffer>;
  private tier: EgressTier;
  private egressLabel: string;
  private costUsdPerGb: number;
  private readonly strippedBytesEstimateByType: Record<StrippableResourceType, number>;
  readonly #secretVault?: SecretVault;
  readonly #onExfilAttempt?: (event: ExfilAttemptEvent) => void;
  private binding: ActiveBinding | null = null;
  private bindingEpoch = 0;
  private readonly receipts = new BoundedRing<NetworkReceipt>(MAX_RECEIPTS_PER_LEASE);
  private byteTotals: Record<ResourceType, number> = createEmptyResourceByteMap();
  private totalBytes = 0;
  private ingressBytes = 0;
  private egressBytes = 0;
  private blockedRequests = 0;
  private strippedRequests = 0;
  private strippedBytesEstimate = 0;
  private proxyFailovers = 0;
  private failoverTargetLabel: string | undefined;
  private failoverReasons: string[] = [];
  private _port = 0;

  private constructor(options: HostEgressBrokerOptions = {}) {
    this.upstreamTimeoutMs = Math.max(50, options.upstreamTimeoutMs ?? 30_000);
    this.#defaultUpstreamProxy = options.upstreamProxy
      ? parseUpstreamProxyConfig(options.upstreamProxy)
      : null;
    this.#defaultFallbackProxies = (options.fallbackUpstreamProxies ?? []).map((fb) =>
      parseUpstreamProxyConfig(fb, false),
    );
    this.#upstreamProxy = this.#defaultUpstreamProxy;
    this.#fallbackProxies =
      this.#defaultUpstreamProxy?.fallbackProxies && this.#defaultUpstreamProxy.fallbackProxies.length > 0
        ? this.#defaultUpstreamProxy.fallbackProxies
        : this.#defaultFallbackProxies;
    this.#upstreamProxyCa = options.upstreamProxyCa;
    this.tier = this.#upstreamProxy?.tier ?? "direct";
    this.egressLabel = this.#upstreamProxy?.label ?? "direct";
    this.costUsdPerGb = this.#upstreamProxy?.costUsdPerGb ?? 0;
    this.strippedBytesEstimateByType = {
      ...DEFAULT_STRIPPED_BYTES_ESTIMATE,
      ...options.strippedBytesEstimateByType,
    };
    this.#secretVault = options.secretVault;
    this.#onExfilAttempt = options.onExfilAttempt;
    this.server = http.createServer((req, res) => {
      void this.handleHttpProxyRequest(req, res).catch(() => {
        failProxyResponse(res, "internal_proxy_error");
      });
    });
    this.server.on("connect", (req, clientSocket, head) => {
      void this.handleConnectRequest(req, clientSocket as net.Socket, head).catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.destroy();
        }
      });
    });
    this.server.on("connection", (socket) => {
      this.trackSocket(socket);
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
    return this.#upstreamProxy !== null;
  }

  bind(
    leaseId: string,
    generation: number,
    policy: EgressPolicy,
    upstreamProxyOverride?: UpstreamProxyConfig,
  ): void {
    if (this.binding !== null) {
      throw new Error(
        `HostEgressBroker is already bound to lease ${this.binding.leaseId} (generation ${this.binding.generation}); call revoke() before re-binding to ${leaseId} (generation ${generation})`,
      );
    }
    const activeProxy = upstreamProxyOverride
      ? parseUpstreamProxyConfig(upstreamProxyOverride)
      : this.#defaultUpstreamProxy;
    this.#upstreamProxy = activeProxy;
    this.#fallbackProxies =
      activeProxy?.fallbackProxies && activeProxy.fallbackProxies.length > 0
        ? activeProxy.fallbackProxies
        : this.#defaultFallbackProxies;
    this.tier = activeProxy?.tier ?? "direct";
    this.egressLabel = activeProxy?.label ?? "direct";
    this.costUsdPerGb = activeProxy?.costUsdPerGb ?? 0;
    this.bindingEpoch += 1;
    this.binding = { leaseId, generation, epoch: this.bindingEpoch, policy };
    this.receipts.clear();
    this.byteTotals = createEmptyResourceByteMap();
    this.totalBytes = 0;
    this.ingressBytes = 0;
    this.egressBytes = 0;
    this.blockedRequests = 0;
    this.strippedRequests = 0;
    this.strippedBytesEstimate = 0;
    this.proxyFailovers = 0;
    this.failoverTargetLabel = undefined;
    this.failoverReasons = [];
  }

  revoke(): void {
    this.bindingEpoch += 1;
    this.binding = null;
    for (const upstreamRes of this.activeUpstreamResponses) {
      upstreamRes.destroy();
    }
    this.activeUpstreamResponses.clear();
    for (const upstreamReq of this.activeUpstreamReqs) {
      upstreamReq.destroy();
    }
    this.activeUpstreamReqs.clear();
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.httpAgent = new http.Agent({ keepAlive: false });
    this.httpsAgent = new https.Agent({ keepAlive: false });
  }

  private isBindingActive(binding: ActiveBinding): boolean {
    return (
      this.binding !== null &&
      this.binding === binding &&
      this.binding.epoch === binding.epoch &&
      this.binding.generation === binding.generation
    );
  }

  getReceipts(): NetworkReceipt[] {
    return this.receipts.toArray();
  }

  get droppedReceipts(): number {
    return this.receipts.dropped;
  }

  getBytesByResourceType(): Record<ResourceType, number> {
    return { ...this.byteTotals };
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  recordExternalStripped(resourceType: StrippableResourceType): void {
    this.blockedRequests += 1;
    this.strippedRequests += 1;
    this.strippedBytesEstimate += this.strippedBytesEstimateByType[resourceType];
  }

  getMeteringStats(): EgressMeteringStats {
    const totalBilledBytes = this.ingressBytes + this.egressBytes;
    const estimatedTrafficCostUsd = Number(
      ((totalBilledBytes / BYTES_PER_DECIMAL_GB) * this.costUsdPerGb).toFixed(8),
    );
    const estimatedSavedTrafficCostUsd = Number(
      ((this.strippedBytesEstimate / BYTES_PER_DECIMAL_GB) * this.costUsdPerGb).toFixed(8),
    );
    return {
      tier: this.tier,
      egressLabel: this.egressLabel,
      costUsdPerGb: this.costUsdPerGb,
      ingressBytes: this.ingressBytes,
      egressBytes: this.egressBytes,
      totalBilledBytes,
      blockedRequests: this.blockedRequests,
      strippedRequests: this.strippedRequests,
      strippedBytesEstimate: this.strippedBytesEstimate,
      estimatedTrafficCostUsd,
      estimatedSavedTrafficCostUsd,
      bytesByResourceType: { ...this.byteTotals },
      droppedReceipts: this.receipts.dropped,
      ...(this.proxyFailovers > 0
        ? {
            proxyFailovers: this.proxyFailovers,
            ...(this.failoverTargetLabel ? { failoverTargetLabel: this.failoverTargetLabel } : {}),
            ...(this.failoverReasons.length > 0 ? { failoverReasons: [...this.failoverReasons] } : {}),
          }
        : {}),
    };
  }

  async close(): Promise<void> {
    this.revoke();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.server.closeIdleConnections?.();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private trackSocket(socket: net.Socket): void {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => {
      // swallow reset errors on teardown
    });
  }

  private recordBytes(
    binding: ActiveBinding,
    resourceType: ResourceType,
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

  private recordBlockedRequest(binding: ActiveBinding | null, strippedType?: StrippableResourceType): void {
    if (binding !== null && !this.isBindingActive(binding)) return;
    this.blockedRequests += 1;
    if (strippedType) {
      this.strippedRequests += 1;
      this.strippedBytesEstimate += this.strippedBytesEstimateByType[strippedType];
    }
  }

  private pushReceipt(binding: ActiveBinding, receipt: NetworkReceipt): void {
    if (!this.isBindingActive(binding)) return;
    this.receipts.push(receipt);
  }

  /** Active vault, or `undefined` when there is nothing to scan for. */
  #activeVault(): SecretVault | undefined {
    return this.#secretVault && this.#secretVault.size > 0 ? this.#secretVault : undefined;
  }

  #scrub(text: string): string {
    return this.#secretVault ? this.#secretVault.redact(text) : text;
  }

  #scrubHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
    const out = redactHeaders(headers);
    for (const key of Object.keys(out)) out[key] = this.#scrub(out[key] ?? "");
    return out;
  }

  #refuseSecretWebSocket(binding: ActiveBinding, ctx: ReceiptContext): void {
    this.#recordRefusal(binding, ctx, SECRET_WEBSOCKET_BLOCKED);
  }

  #recordRefusal(binding: ActiveBinding, ctx: ReceiptContext, blockedReason: string): void {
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

  #recordExfil(binding: ActiveBinding, ctx: ReceiptContext, event: ExfilAttemptEvent): void {
    this.recordBlockedRequest(binding);
    this.pushReceipt(binding, {
      ...receiptBase(binding, ctx),
      status: 403,
      allowed: false,
      blockedReason: "exfiltration_blocked",
      bytesSent: 0,
      bytesReceived: 0,
      responseHeaders: {},
    });
    try {
      this.#onExfilAttempt?.(event);
    } catch {
      // an observer failure must never reopen the request
    }
  }

  private async handleHttpProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const startedAtMs = Date.now();
    const requestId = randomUUID();
    const binding = this.binding;
    const rawUrl = req.url ?? "";
    const target = parseTargetUrl(rawUrl);

    if (!binding) {
      this.recordBlockedRequest(null);
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("egress_refused: no_active_lease");
      return;
    }

    if (!target) {
      this.recordBlockedRequest(binding);
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("egress_refused: invalid_url");
      return;
    }

    const parsedUrl = new URL(rawUrl);
    const resourceType = inferHttpResourceType(parsedUrl.pathname + parsedUrl.search, req.headers);
    const ctx: ReceiptContext = {
      requestId,
      method: req.method ?? "GET",
      url: this.#scrub(redactUrl(rawUrl)),
      target,
      resourceType,
      startedAtMs,
      requestHeaders: this.#scrubHeaders(req.headers),
    };
    const refuseExfil = (event: ExfilAttemptEvent): void => {
      this.#recordExfil(binding, ctx, event);
      if (res.destroyed || res.headersSent) return;
      res.writeHead(403, {
        "content-type": "text/plain",
        "x-belljar-egress": "exfiltration_blocked",
        connection: "close",
      });
      res.end("egress_refused: exfiltration_blocked");
    };

    // Scan URL and headers before DNS so a secret in the hostname never reaches a resolver.
    const secretVault = this.#activeVault();
    const headerExfil = secretVault?.inspectOutbound({ url: rawUrl, headers: req.headers });
    if (headerExfil) {
      refuseExfil(headerExfil);
      return;
    }
    if (
      secretVault &&
      /websocket/i.test(String(req.headers.upgrade ?? "")) &&
      !secretVault.allowsWebSocket(rawUrl)
    ) {
      this.#refuseSecretWebSocket(binding, ctx);
      res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": SECRET_WEBSOCKET_BLOCKED });
      res.end(`egress_refused: ${SECRET_WEBSOCKET_BLOCKED}`);
      return;
    }

    if (binding.policy.readOnly && isReadOnlyViolation(ctx.method, req.headers.upgrade)) {
      const originDecision = evaluateTargetPolicy(target, binding.policy, false);
      const reason = originDecision.allowed
        ? READ_ONLY_EGRESS_BLOCKED
        : (originDecision.reason ?? "origin_not_allowed");
      this.#recordRefusal(binding, ctx, reason);
      res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": reason });
      res.end(`egress_refused: ${reason}`);
      return;
    }

    if (isStrippedType(resourceType, binding.policy.stripResourceTypes)) {
      this.recordBlockedRequest(binding, resourceType as StrippableResourceType);
      this.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: 403,
        allowed: false,
        blockedReason: "asset_stripped",
        bytesSent: 0,
        bytesReceived: 0,
        responseHeaders: {},
      });
      res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": "asset_stripped" });
      res.end("egress_refused: asset_stripped");
      return;
    }

    // ALWAYS enforce host-side SSRF / private-IP / metadata / allowlist checks BEFORE any upstream proxy forward.
    const validation = await resolveAndValidateTarget(target, binding.policy, false);
    if (!this.isBindingActive(binding) || req.destroyed || res.destroyed) {
      if (!res.destroyed && !res.headersSent) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("egress_refused: lease_revoked");
      }
      return;
    }
    if (!validation.allowed) {
      this.recordBlockedRequest(binding);
      this.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: 403,
        allowed: false,
        blockedReason: validation.reason,
        bytesSent: 0,
        bytesReceived: 0,
        responseHeaders: {},
      });
      res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": validation.reason });
      res.end(`egress_refused: ${validation.reason}`);
      return;
    }

    // Bodies bound outside a secret's scope are scanned in full: the first window before dialing, the rest as
    // it streams, holding back a possible secret prefix so no part of a secret is ever forwarded.
    const scanner = secretVault?.bodyScanner(rawUrl) ?? null;
    const bodyPrefix = scanner ? await readBodyPrefix(req, SECRET_SCAN_BODY_LIMIT) : null;
    const prefixChunks: Buffer[] = [];
    if (scanner && bodyPrefix) {
      if (bodyPrefix.aborted || !this.isBindingActive(binding) || res.destroyed) {
        if (!res.destroyed && !res.headersSent) {
          res.writeHead(403, { "content-type": "text/plain" });
          res.end("egress_refused: lease_revoked");
        }
        return;
      }
      for (const chunk of bodyPrefix.chunks) {
        const scanned = scanner.push(chunk);
        if (scanned.exfil) {
          refuseExfil(scanned.exfil);
          return;
        }
        prefixChunks.push(scanned.forward);
      }
      if (bodyPrefix.ended) prefixChunks.push(scanner.end());
    }

    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
      forwardHeaders[k] = v;
    }
    forwardHeaders.host = parsedUrl.host;

    const proxy = this.#upstreamProxy;
    if (proxy?.proxyAuthHeader) {
      forwardHeaders["proxy-authorization"] = proxy.proxyAuthHeader;
    }

    let bytesSent = 0;
    let bytesReceived = 0;
    let activeUpstreamRes: http.IncomingMessage | null = null;
    let upstreamClosed = false;

    const onUpstreamResponse = (upstreamRes: http.IncomingMessage) => {
      void (async () => {
        activeUpstreamRes = upstreamRes;
        this.activeUpstreamResponses.add(upstreamRes);
        upstreamRes.once("close", () => this.activeUpstreamResponses.delete(upstreamRes));
        upstreamRes.once("end", () => this.activeUpstreamResponses.delete(upstreamRes));
        upstreamRes.on("error", () => {
          upstreamRes.destroy();
          upstreamReq.destroy();
          failProxyResponse(res, "upstream_response_error");
        });

        try {
          if (upstreamRes.socket) {
            this.trackSocket(upstreamRes.socket);
          }
          if (!this.isBindingActive(binding) || res.destroyed) {
            upstreamRes.destroy();
            upstreamReq.destroy();
            return;
          }
          const status = upstreamRes.statusCode ?? 502;
          const redactedResHeaders = redactHeaders(upstreamRes.headers);

          // Enforce off-site redirect custody on 3xx responses.
          if (status >= 300 && status < 400 && typeof upstreamRes.headers.location === "string") {
            let redirectUrl: URL | null = null;
            try {
              redirectUrl = new URL(upstreamRes.headers.location, rawUrl);
            } catch {
              redirectUrl = null;
            }
            const redirectTarget = redirectUrl ? parseTargetUrl(redirectUrl.toString()) : null;
            let blockReason: string | null = null;
            if (!redirectTarget) {
              blockReason = "offsite_redirect_invalid";
            } else if (!binding.policy.followOffsiteRedirects && redirectTarget.origin !== target.origin) {
              blockReason = "offsite_redirect_blocked";
            } else {
              const redirectCheck = await resolveAndValidateTarget(redirectTarget, binding.policy, false);
              if (!this.isBindingActive(binding) || res.destroyed) {
                upstreamRes.destroy();
                upstreamReq.destroy();
                return;
              }
              if (!redirectCheck.allowed) {
                blockReason = `redirect_${redirectCheck.reason}`;
              }
            }

            if (blockReason) {
              this.recordBlockedRequest(binding);
              this.pushReceipt(binding, {
                ...receiptBase(binding, ctx),
                status: 403,
                allowed: false,
                blockedReason: blockReason,
                bytesSent,
                bytesReceived: 0,
                responseHeaders: redactedResHeaders,
              });
              if (!res.destroyed && !res.headersSent) {
                res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": blockReason });
                res.end(`egress_refused: ${blockReason}`);
              }
              upstreamRes.destroy();
              upstreamReq.destroy();
              return;
            }
          }

          if (!this.isBindingActive(binding) || res.destroyed) {
            upstreamRes.destroy();
            upstreamReq.destroy();
            return;
          }

          res.writeHead(status, upstreamRes.headers);
          upstreamRes.on("data", (chunk: Buffer) => {
            bytesReceived += chunk.length;
            if (!this.recordBytes(binding, resourceType, chunk.length, "ingress")) {
              upstreamRes.destroy();
              upstreamReq.destroy();
              res.destroy();
            }
          });
          upstreamRes.on("end", () => {
            this.pushReceipt(binding, {
              ...receiptBase(binding, ctx),
              status,
              allowed: true,
              bytesSent,
              bytesReceived,
              responseHeaders: redactedResHeaders,
              bodyMeta: {
                ...(typeof upstreamRes.headers["content-type"] === "string"
                  ? { contentType: upstreamRes.headers["content-type"] }
                  : {}),
                contentLength: bytesReceived,
              },
            });
          });
          upstreamRes.pipe(res);
        } catch {
          upstreamRes.destroy();
          upstreamReq.destroy();
          failProxyResponse(res, "malformed_upstream_response");
        }
      })();
    };

    const upstreamHttpPath =
      proxy && !proxy.allowUpstreamHostnameResolution
        ? (() => {
            const defaultPort = parsedUrl.protocol === "https:" ? 443 : 80;
            const pinnedHost = formatAuthorityHost(validation.ip);
            const pinnedAuthority = target.port === defaultPort ? pinnedHost : `${pinnedHost}:${target.port}`;
            return `${parsedUrl.protocol}//${pinnedAuthority}${parsedUrl.pathname}${parsedUrl.search}`;
          })()
        : rawUrl;

    const upstreamReq = proxy
      ? proxy.protocol === "https:"
        ? https.request(
            {
              agent: this.httpsAgent,
              host: proxy.hostname,
              port: proxy.port,
              ...(net.isIP(proxy.hostname) === 0 ? { servername: proxy.hostname } : {}),
              ...(this.#upstreamProxyCa ? { ca: this.#upstreamProxyCa } : {}),
              checkServerIdentity: (_host, cert) => tls.checkServerIdentity(proxy.hostname, cert),
              method: req.method ?? "GET",
              path: upstreamHttpPath,
              headers: forwardHeaders,
              timeout: this.upstreamTimeoutMs,
            },
            onUpstreamResponse,
          )
        : http.request(
            {
              agent: this.httpAgent,
              host: proxy.hostname,
              port: proxy.port,
              method: req.method ?? "GET",
              path: upstreamHttpPath,
              headers: forwardHeaders,
              timeout: this.upstreamTimeoutMs,
            },
            onUpstreamResponse,
          )
      : http.request(
          {
            agent: this.httpAgent,
            host: validation.ip,
            port: target.port,
            family: validation.family,
            method: req.method ?? "GET",
            path: `${parsedUrl.pathname}${parsedUrl.search}`,
            headers: forwardHeaders,
            timeout: this.upstreamTimeoutMs,
          },
          onUpstreamResponse,
        );

    this.activeUpstreamReqs.add(upstreamReq);
    const untrackUpstream = () => {
      if (upstreamClosed) return;
      upstreamClosed = true;
      this.activeUpstreamReqs.delete(upstreamReq);
    };
    upstreamReq.once("close", untrackUpstream);
    upstreamReq.on("socket", (sock) => {
      this.trackSocket(sock);
    });
    upstreamReq.setTimeout(this.upstreamTimeoutMs, () => {
      upstreamReq.destroy(new Error("upstream_timeout"));
    });

    const abortUpstreamOnClientClose = () => {
      if (!res.writableFinished) {
        activeUpstreamRes?.destroy();
        upstreamReq.destroy();
      }
    };
    req.once("aborted", abortUpstreamOnClientClose);
    res.once("close", abortUpstreamOnClientClose);

    upstreamReq.on("error", (err) => {
      untrackUpstream();
      const sanitizedReason = sanitizeUpstreamErrorReason(err, proxy !== null);
      const statusCode =
        sanitizedReason === "upstream_timeout" || sanitizedReason === "upstream_proxy_timeout" ? 504 : 502;
      if (this.isBindingActive(binding) && proxy !== null) {
        this.pushReceipt(binding, {
          ...receiptBase(binding, ctx),
          status: statusCode,
          allowed: false,
          blockedReason: sanitizedReason,
          bytesSent,
          bytesReceived,
          responseHeaders: {},
        });
      }
      if (!res.destroyed && !res.headersSent) {
        failProxyResponse(res, sanitizedReason, statusCode);
      }
    });

    const countEgress = (chunk: Buffer): boolean => {
      bytesSent += chunk.length;
      if (this.recordBytes(binding, resourceType, chunk.length, "egress")) return true;
      upstreamReq.destroy();
      res.destroy();
      return false;
    };
    if (!scanner) {
      req.on("data", countEgress);
      req.pipe(upstreamReq);
      return;
    }
    for (const chunk of prefixChunks) {
      if (chunk.length > 0 && !countEgress(chunk)) return;
      upstreamReq.write(chunk);
    }
    if (bodyPrefix?.ended) {
      upstreamReq.end();
      return;
    }
    req.on("data", (chunk: Buffer) => {
      const scanned = scanner.push(chunk);
      if (scanned.exfil) {
        req.pause();
        upstreamReq.destroy();
        refuseExfil(scanned.exfil);
        if (!res.writableEnded) res.destroy();
        return;
      }
      if (scanned.forward.length === 0 || !countEgress(scanned.forward)) return;
      if (!upstreamReq.write(scanned.forward)) {
        req.pause();
        upstreamReq.once("drain", () => req.resume());
      }
    });
    req.once("end", () => {
      const rest = scanner.end();
      if (rest.length > 0 && !countEgress(rest)) return;
      upstreamReq.end(rest);
    });
    req.resume();
  }

  private async handleConnectRequest(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    this.trackSocket(clientSocket);
    const startedAtMs = Date.now();
    const requestId = randomUUID();
    const binding = this.binding;
    const authority = req.url ?? "";
    const target = parseConnectAuthority(authority);
    const redactedReqHeaders = this.#scrubHeaders(req.headers);

    if (!binding) {
      this.recordBlockedRequest(null);
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    if (!target) {
      this.recordBlockedRequest(binding);
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const ctx: ReceiptContext = {
      requestId,
      method: "CONNECT",
      url: this.#scrub(target.origin),
      target,
      resourceType: "tunnel",
      startedAtMs,
      requestHeaders: redactedReqHeaders,
    };

    // Tunnelled bodies are opaque here; the CDP Fetch interceptor scans them. Catch hostname/header leaks.
    const connectExfil = this.#activeVault()?.inspectOutbound({ url: target.origin, headers: req.headers });
    if (connectExfil) {
      this.#recordExfil(binding, ctx, connectExfil);
      clientSocket.end(
        "HTTP/1.1 403 Forbidden\r\nX-Belljar-Egress: exfiltration_blocked\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }

    // ALWAYS enforce host-side SSRF / private-IP / metadata / allowlist checks BEFORE any upstream proxy dial.
    const validation = await resolveAndValidateTarget(target, binding.policy, true);
    if (!this.isBindingActive(binding) || clientSocket.destroyed) {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      }
      return;
    }
    if (!validation.allowed) {
      this.recordBlockedRequest(binding);
      this.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: 403,
        allowed: false,
        blockedReason: validation.reason,
        bytesSent: 0,
        bytesReceived: 0,
        responseHeaders: {},
      });
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nX-Belljar-Egress: ${validation.reason}\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }

    const proxy = this.#upstreamProxy;
    let bytesSent = 0;
    let bytesReceived = 0;
    let recorded = false;
    let tunnelEstablished = false;

    const finalize = (status: number, allowed = true, blockedReason?: string) => {
      if (recorded) return;
      recorded = true;
      if (!this.isBindingActive(binding)) return;
      this.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status,
        allowed,
        ...(blockedReason ? { blockedReason } : {}),
        bytesSent,
        bytesReceived,
        responseHeaders: {},
      });
    };

    const startBidirectionalRelay = (upstream: net.Socket, initialUpstreamBytes?: Buffer) => {
      if (!this.isBindingActive(binding) || clientSocket.destroyed) {
        upstream.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
        return;
      }
      if (head.length > 0) {
        bytesSent += head.length;
        if (!this.recordBytes(binding, "tunnel", head.length, "egress")) {
          finalize(413, false, "max_bytes_exceeded");
          clientSocket.destroy();
          upstream.destroy();
          return;
        }
      }
      if (initialUpstreamBytes && initialUpstreamBytes.length > 0) {
        bytesReceived += initialUpstreamBytes.length;
        if (!this.recordBytes(binding, "tunnel", initialUpstreamBytes.length, "ingress")) {
          finalize(413, false, "max_bytes_exceeded");
          clientSocket.destroy();
          upstream.destroy();
          return;
        }
      }

      tunnelEstablished = true;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (initialUpstreamBytes && initialUpstreamBytes.length > 0) {
        clientSocket.write(initialUpstreamBytes);
      }
      const relay = (first: Buffer): void => {
        const sniffed = first.length - head.length;
        if (sniffed > 0) {
          bytesSent += sniffed;
          if (!this.recordBytes(binding, "tunnel", sniffed, "egress")) {
            clientSocket.destroy();
            upstream.destroy();
            return;
          }
        }
        if (first.length > 0) upstream.write(first);

        clientSocket.on("data", (chunk: Buffer) => {
          bytesSent += chunk.length;
          if (!this.recordBytes(binding, "tunnel", chunk.length, "egress")) {
            clientSocket.destroy();
            upstream.destroy();
          }
        });
        upstream.on("data", (chunk: Buffer) => {
          bytesReceived += chunk.length;
          if (!this.recordBytes(binding, "tunnel", chunk.length, "ingress")) {
            clientSocket.destroy();
            upstream.destroy();
          }
        });

        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      };

      // Chrome tunnels `ws://` as plaintext HTTP inside CONNECT, and WebSocket frames cannot be scanned, so
      // a plaintext tunnel to an origin where any secret is out of scope is refused. TLS tunnels pass; the
      // control's CSP refuses `wss:` to those origins in the page.
      // A `readOnly` policy also sniffs plaintext tunnels: `ws://` upgrades and non-GET/HEAD/OPTIONS are refused.
      const vault = this.#activeVault();
      const vaultAllows = !vault || vault.allowsWebSocket(`ws://${authority}`);
      const readOnly = binding.policy.readOnly === true;
      if (vaultAllows && !readOnly) {
        relay(head);
        return;
      }
      gatePlaintextTunnel(clientSocket, head, relay, (first) => {
        const { method, upgrade } = tunnelledRequestHead(first);
        if (readOnly && isReadOnlyViolation(method, upgrade)) {
          this.#recordRefusal(binding, { ...ctx, method: method || "CONNECT" }, READ_ONLY_EGRESS_BLOCKED);
        } else if (vaultAllows) {
          relay(first);
          return;
        } else {
          const event = vault ? inspectTunnelledRequest(vault, authority, first) : null;
          if (event) this.#recordExfil(binding, ctx, event);
          else this.#refuseSecretWebSocket(binding, ctx);
        }
        recorded = true;
        clientSocket.destroy();
        upstream.destroy();
      });
    };

    const proxyCandidates: readonly (ParsedUpstreamProxy | null)[] = proxy
      ? [proxy, ...this.#fallbackProxies]
      : [null];
    let activeUpstream: net.Socket | null = null;
    const triggeredFailoverReasons: string[] = [];

    const dialConnectCandidate = (attemptIdx: number): void => {
      if (!this.isBindingActive(binding) || clientSocket.destroyed) {
        if (!clientSocket.destroyed) clientSocket.destroy();
        return;
      }
      const candidate = proxyCandidates[attemptIdx] ?? null;
      let failingOver = false;

      const upstream: net.Socket = candidate
        ? candidate.protocol === "https:"
          ? tls.connect({
              host: candidate.hostname,
              port: candidate.port,
              ...(net.isIP(candidate.hostname) === 0 ? { servername: candidate.hostname } : {}),
              ...(this.#upstreamProxyCa ? { ca: this.#upstreamProxyCa } : {}),
            })
          : net.connect({
              host: candidate.hostname,
              port: candidate.port,
            })
        : net.connect({
            host: validation.ip,
            port: target.port,
            family: validation.family,
          });

      activeUpstream = upstream;
      this.trackSocket(upstream);
      upstream.setTimeout(this.upstreamTimeoutMs, () => {
        if (failingOver) return;
        if (!tunnelEstablished) {
          const reason = candidate ? "upstream_proxy_timeout" : "upstream_timeout";
          finalize(504, false, reason);
          if (!clientSocket.destroyed) {
            clientSocket.end(
              `HTTP/1.1 504 Gateway Timeout\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
            );
          }
        }
        upstream.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      });

      if (!candidate) {
        upstream.once("connect", () => {
          startBidirectionalRelay(upstream);
        });
      } else {
        const connectEvent = candidate.protocol === "https:" ? "secureConnect" : "connect";
        upstream.once(connectEvent, () => {
          if (!this.isBindingActive(binding) || clientSocket.destroyed) {
            upstream.destroy();
            if (!clientSocket.destroyed) clientSocket.destroy();
            return;
          }
          const connectAuthority = candidate.allowUpstreamHostnameResolution
            ? `${formatAuthorityHost(target.hostname)}:${target.port}`
            : `${formatAuthorityHost(validation.ip)}:${target.port}`;
          const reqLines = [`CONNECT ${connectAuthority} HTTP/1.1`, `Host: ${connectAuthority}`];
          if (candidate.proxyAuthHeader) {
            reqLines.push(`Proxy-Authorization: ${candidate.proxyAuthHeader}`);
          }
          reqLines.push("Proxy-Connection: Keep-Alive", "", "");
          upstream.write(reqLines.join("\r\n"));

          let handshakeBuf: Buffer = Buffer.alloc(0);
          const onHandshakeData = (chunk: Buffer) => {
            if (!this.isBindingActive(binding)) {
              upstream.off("data", onHandshakeData);
              upstream.destroy();
              if (!clientSocket.destroyed) clientSocket.destroy();
              return;
            }
            handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
            const headerEnd = handshakeBuf.indexOf("\r\n\r\n");
            if (headerEnd === -1) {
              if (handshakeBuf.length > 16_384) {
                upstream.off("data", onHandshakeData);
                finalize(502, false, "upstream_proxy_connect_failed");
                if (!clientSocket.destroyed) {
                  clientSocket.end(
                    "HTTP/1.1 502 Bad Gateway\r\nX-Belljar-Egress: upstream_proxy_connect_failed\r\nContent-Length: 0\r\n\r\n",
                  );
                }
                upstream.destroy();
              }
              return;
            }

            upstream.off("data", onHandshakeData);
            const headerText = handshakeBuf.subarray(0, headerEnd).toString("latin1");
            const statusLine = headerText.split("\r\n")[0] ?? "";
            const match = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine);
            const statusStr = match?.[1];
            const parsedStatus = statusStr !== undefined ? Number.parseInt(statusStr, 10) : null;
            if (parsedStatus !== 200) {
              const reason =
                parsedStatus !== null && parsedStatus >= 100 && parsedStatus <= 599
                  ? `upstream_proxy_connect_${parsedStatus}`
                  : "upstream_proxy_connect_failed";
              // Automatic failover on upstream proxy CONNECT refusal (403/522/502) BEFORE touching destination origin!
              if (
                parsedStatus !== null &&
                FAILOVER_CONNECT_STATUSES.has(parsedStatus) &&
                attemptIdx + 1 < proxyCandidates.length &&
                this.isBindingActive(binding) &&
                !clientSocket.destroyed
              ) {
                failingOver = true;
                triggeredFailoverReasons.push(reason);
                this.proxyFailovers += 1;
                if (!this.failoverReasons.includes(reason)) {
                  this.failoverReasons.push(reason);
                }
                const nextCandidate = proxyCandidates[attemptIdx + 1];
                if (nextCandidate?.label) {
                  this.failoverTargetLabel = nextCandidate.label;
                }
                upstream.destroy();
                dialConnectCandidate(attemptIdx + 1);
                return;
              }
              finalize(502, false, reason);
              if (!clientSocket.destroyed) {
                clientSocket.end(
                  `HTTP/1.1 502 Bad Gateway\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
                );
              }
              upstream.destroy();
              return;
            }

            if (attemptIdx > 0) {
              this.failoverTargetLabel = candidate.label;
              for (const r of triggeredFailoverReasons) {
                if (!this.failoverReasons.includes(r)) {
                  this.failoverReasons.push(r);
                }
              }
            }
            const leftover = handshakeBuf.subarray(headerEnd + 4);
            startBidirectionalRelay(upstream, leftover.length > 0 ? leftover : undefined);
          };
          upstream.on("data", onHandshakeData);
        });
      }

      upstream.once("error", (err) => {
        if (failingOver) return;
        const reason = sanitizeUpstreamErrorReason(err, candidate !== null);
        finalize(502, false, reason);
        if (!clientSocket.destroyed) {
          clientSocket.end(
            `HTTP/1.1 502 Bad Gateway\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
          );
        }
      });

      upstream.once("close", () => {
        if (failingOver) return;
        if (tunnelEstablished) {
          finalize(200);
        } else {
          finalize(502, false, candidate ? "upstream_proxy_connect_failed" : "upstream_closed");
        }
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
    };

    clientSocket.once("close", () => {
      if (tunnelEstablished) {
        finalize(200);
      }
      if (activeUpstream && !activeUpstream.destroyed) activeUpstream.destroy();
    });

    dialConnectCandidate(0);
  }
}
