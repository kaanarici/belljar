// SPDX-License-Identifier: Apache-2.0
// All that leaves this host for one lease: where it may go, through which proxy, what it carried and cost.
import { randomUUID } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  createEmptyResourceByteMap,
  defined,
  formatAuthorityHost,
  parsePemCertificates,
  READ_ONLY_EGRESS_BLOCKED,
  READ_ONLY_EGRESS_METHODS,
} from "@belljar/contracts";
import { dial, EgressStop, lossReason, provenBy, proxyAuthorization, until } from "./dial.ts";
import { type PinnedProxyHostMap, parseProxy, proxiesFor, type UpstreamProxy } from "./proxy.ts";
import { Ring } from "./ring.ts";
import { type SecretVault, scrubHeaderValues } from "./secret-vault.ts";
import {
  type CheckedAddress,
  evaluateTargetPolicy,
  type ParsedTarget,
  parseTargetUrl,
  redactHeaders,
  redactUrl,
  resolveAndValidateTarget,
} from "./target-policy.ts";

const log = debuglog("belljar");
export const MAX_RECEIPTS_PER_LEASE = 1000;
const DEFAULT_TIMEOUT_MS = 30_000;
const BYTES_PER_GB = 1_000_000_000;
/** What a stripped request would have cost, for the estimate of what stripping saved. */
const STRIPPED_BYTES: Readonly<Record<Contracts.StrippableResourceType, number>> = {
  image: 85_000,
  font: 45_000,
  media: 350_000,
};
/** Proxy failures that say nothing about the next proxy. */
const FAILS_OVER = /_(?:403|502|522|refused|unreachable)$/;

export interface EgressOptions {
  readonly upstreamProxy?: Contracts.UpstreamProxyConfig;
  /** Tried in order when a proxy without fallbacks of its own cannot connect. */
  readonly fallbackUpstreamProxies?: readonly Contracts.UpstreamProxyConfig[];
  /** Roots to trust besides the system's, for HTTPS proxies and for `request()`. */
  readonly caBundlePem?: string | readonly string[];
  readonly upstreamTimeoutMs?: number;
  readonly onExfilAttempt?: (event: Contracts.ExfilAttemptEvent) => void;
}

interface Binding {
  readonly leaseId: string;
  readonly generation: number;
  readonly policy: Contracts.EgressPolicy;
  readonly vault?: SecretVault;
}

/** One request or tunnel on its way out. */
export interface Exchange {
  readonly binding: Binding;
  readonly target: ParsedTarget;
  readonly method: string;
  readonly resourceType: Contracts.ResourceType;
  /** As the receipt shows them. */
  readonly shown: Pick<Contracts.NetworkReceipt, "method" | "url" | "origin" | "host" | "requestHeaders">;
  readonly requestId: string;
  readonly startedAtMs: number;
  bytesSent: number;
  bytesReceived: number;
  proxy?: UpstreamProxy;
  /** Redacted, once there is an answer. */
  responseHeaders?: Record<string, string>;
  /** Why it was ended from here, for when all its streams see is a closed connection. */
  stop?: EgressStop;
  isRecorded?: boolean;
}

type HeaderMap = http.IncomingHttpHeaders | http.OutgoingHttpHeaders;

type Outcome = Pick<Contracts.NetworkReceipt, "blockedReason" | "bodyMeta">;

interface Sending {
  readonly address: CheckedAddress;
  readonly socket: net.Socket;
  readonly url: URL;
  readonly headers: HeaderMap;
  readonly body: Readable;
}

export interface EgressRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly maxBytes?: number;
}
export interface EgressReply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

const newUsage = () => ({
  bytesByResourceType: createEmptyResourceByteMap(),
  ingressBytes: 0,
  egressBytes: 0,
  blockedRequests: 0,
  strippedRequests: 0,
  strippedBytesEstimate: 0,
  proxyRotations: 0,
  proxyFailovers: 0,
  failoverTargetLabel: undefined as string | undefined,
  failoverReasons: new Set<string>(),
});

/** The size of an HTTP/1.1 head on the wire. */
function headBytes(firstLine: string, headers: HeaderMap): number {
  const lines = Object.entries(headers).flatMap(([name, value = []]) =>
    [value].flat().map((one) => `${name}: ${one}`),
  );
  return Buffer.byteLength([firstLine, ...lines, "\r\n"].join("\r\n"));
}

export class Egress {
  readonly #defaultProxy?: UpstreamProxy;
  readonly #fallbacks: readonly UpstreamProxy[];
  readonly #ca?: string[];
  /** How long a connection may take, or stay silent. */
  protected timeoutMs = DEFAULT_TIMEOUT_MS;
  #receipts = new Ring<Contracts.NetworkReceipt>(MAX_RECEIPTS_PER_LEASE);
  readonly #listeners = new Set<(receipt: Contracts.NetworkReceipt) => void>();
  readonly #sockets = new Set<net.Socket>();
  #proxy?: UpstreamProxy;
  #binding?: Binding;
  #usage = newUsage();
  /** Goes up when open connections are cut, so that one still being made is not used. */
  #cuts = 0;

  constructor(private readonly options: EgressOptions = {}) {
    const { upstreamProxy, fallbackUpstreamProxies = [], caBundlePem } = options;
    this.#defaultProxy = upstreamProxy && parseProxy(upstreamProxy);
    this.#proxy = this.#defaultProxy;
    this.#fallbacks = fallbackUpstreamProxies.map((proxy) => parseProxy(proxy));
    this.#ca = caBundlePem ? [...tls.rootCertificates, ...parsePemCertificates(caBundlePem)] : undefined;
  }

  // The lease

  /** Nothing leaves while no lease is bound. */
  bind(
    leaseId: string,
    generation: number,
    policy: Contracts.EgressPolicy,
    upstreamProxy?: Contracts.UpstreamProxyConfig,
    vault?: SecretVault,
  ): void {
    const bound = this.#binding;
    if (bound) {
      const [now, next] = [bound, { leaseId, generation }].map((b) => `${b.leaseId} (${b.generation})`);
      throw new Error(`Egress is bound to lease ${now}; call revoke() before re-binding to ${next}`);
    }
    this.#proxy = upstreamProxy ? parseProxy(upstreamProxy) : this.#defaultProxy;
    this.#binding = { leaseId, generation, policy, vault };
    this.#receipts = new Ring(MAX_RECEIPTS_PER_LEASE);
    this.#usage = newUsage();
    this.timeoutMs = this.options.upstreamTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Gives sites at least this long until the lease ends, on open connections too. */
  waitForSites(ms: number): void {
    if (ms <= this.timeoutMs) return;
    this.timeoutMs = ms;
    for (const socket of this.#sockets) if (socket.timeout) socket.setTimeout(ms);
  }

  revoke(): void {
    this.#binding = undefined;
    this.#cut();
  }

  /** Leaves through another proxy from now on, or directly. Open connections close unless told otherwise. */
  rotateProxy(
    next: Contracts.UpstreamProxyConfig | null,
    options: { closeActiveConnections?: boolean; pinnedProxyHosts?: PinnedProxyHostMap } = {},
  ): Contracts.RotateProxyReply {
    this.#proxy = next ? parseProxy(next, options.pinnedProxyHosts) : undefined;
    this.#usage.proxyRotations += 1;
    if (options.closeActiveConnections !== false) this.#cut();
    const { tier, egressLabel } = this.#exit();
    const rotationCount = this.#usage.proxyRotations;
    return { ok: true, tier, egressLabel, hasUpstreamProxy: this.hasUpstreamProxy, rotationCount };
  }

  get hasUpstreamProxy(): boolean {
    return this.#proxy !== undefined;
  }

  #cut(): void {
    this.#cuts += 1;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }

  /** Has the socket closed with the lease. */
  protected track(socket: net.Socket): void {
    if (this.#sockets.has(socket)) return;
    this.#sockets.add(socket);
    socket.once("close", () => this.#sockets.delete(socket));
    // Whoever uses the socket hears of its end; between users nobody listens.
    socket.on("error", (error) => log(`egress: ${error.message}`));
  }

  // One exchange, step by step

  protected begin(
    method: string,
    url: string,
    target: ParsedTarget | null,
    resourceType: Contracts.ResourceType,
    headers: HeaderMap,
  ): Exchange {
    const binding = this.#binding;
    if (!binding || !target) {
      this.#usage.blockedRequests += 1;
      throw binding ? new EgressStop("invalid_url", 400) : new EgressStop("no_active_lease");
    }
    const { vault } = binding;
    const shown = (text: string) => vault?.redact(text) ?? text;
    return {
      binding,
      target,
      method,
      resourceType,
      requestId: randomUUID(),
      startedAtMs: Date.now(),
      shown: {
        method: shown(method),
        url: shown(redactUrl(url)),
        origin: shown(target.origin),
        host: shown(target.hostname),
        requestHeaders: this.#headersShown(headers, vault),
      },
      bytesSent: 0,
      bytesReceived: 0,
    };
  }

  /** Refuses what carries a secret out of its scope. */
  protected scan(exchange: Exchange, url: string, headers: HeaderMap, body?: string | Uint8Array): void {
    const { vault } = exchange.binding;
    const event = vault?.inspectOutbound({ url, headers: headers as http.IncomingHttpHeaders, body });
    if (event) throw this.leak(exchange, event);
  }

  protected leak(exchange: Exchange, event: Contracts.ExfilAttemptEvent): EgressStop {
    try {
      this.options.onExfilAttempt?.(event);
    } catch (error) {
      log(`egress: the listener for blocked secrets failed: ${error}`);
    }
    exchange.stop = new EgressStop("exfiltration_blocked");
    return exchange.stop;
  }

  /** Refuses writes under a read-only policy, and sockets to where a secret may not go: frames cannot be scanned. */
  protected refuseWrites(exchange: Exchange, method: string, url: string, upgrade = ""): void {
    const { policy, vault } = exchange.binding;
    const isSocket = /websocket/i.test(upgrade);
    if (isSocket && vault && !vault.allowsWebSocket(url)) throw new EgressStop("secret_websocket_blocked");
    if (!policy.readOnly || (!isSocket && READ_ONLY_EGRESS_METHODS.has(method.toUpperCase()))) return;
    const { reason } = evaluateTargetPolicy(exchange.target, policy, exchange.method === "CONNECT");
    throw new EgressStop(reason ?? READ_ONLY_EGRESS_BLOCKED);
  }

  /** Looks the destination up; nothing is dialed that the policy does not allow. */
  protected async admit({ binding, target }: Exchange, isConnect = false): Promise<CheckedAddress> {
    const address = await resolveAndValidateTarget(target, binding.policy, isConnect);
    if (this.#binding !== binding) throw new EgressStop("lease_revoked");
    if (!address.allowed) throw new EgressStop(address.reason);
    return address;
  }

  /** Connects to a checked address, through the first of its proxies that can. */
  protected async connect(
    exchange: Exchange,
    { ip, family }: CheckedAddress,
    isTunnel: boolean,
  ): Promise<net.Socket> {
    const { hostname, port } = exchange.target;
    const usage = this.#usage;
    const cuts = this.#cuts;
    const proxies = proxiesFor(hostname, this.#proxy, this.#fallbacks);
    for (const [index, proxy] of proxies.entries()) {
      exchange.proxy = proxy;
      const outcome = await dial({
        destination: { hostname, port, ip, family },
        proxy,
        isTunnel,
        timeoutMs: this.timeoutMs,
        ca: this.#ca,
        onSocket: (opened) => this.track(opened),
        onBytes: (bytes, direction) => this.count(exchange, bytes, direction),
      }).catch((stop: EgressStop) => stop);
      if (cuts !== this.#cuts) break;
      if (!(outcome instanceof EgressStop)) return outcome;
      const next = proxies[index + 1];
      if (!next || !FAILS_OVER.test(outcome.reason)) throw outcome;
      usage.proxyFailovers += 1;
      usage.failoverReasons.add(outcome.reason);
      usage.failoverTargetLabel = next.label;
    }
    throw new EgressStop(this.#binding === exchange.binding ? "proxy_rotated" : "lease_revoked");
  }

  /** Sends a request over a connection to its site, or to the proxy that takes it there. */
  protected async send(
    exchange: Exchange,
    { address, socket, url, headers, body }: Sending,
  ): Promise<http.IncomingMessage> {
    const { method, proxy } = exchange;
    const { "proxy-connection": _connection, "proxy-authorization": _authorization, ...kept } = headers;
    const isForwarded = proxy !== undefined && !proxy.isSocks && url.protocol === "http:";
    const authorization = isForwarded ? proxyAuthorization(proxy) : undefined;
    // A proxy that does not look names up itself gets the address that was checked.
    const host = isForwarded && !proxy.resolvesNames ? formatAuthorityHost(address.ip) : url.hostname;
    const authority = `${host}${url.port && `:${url.port}`}`;
    const options = {
      method,
      path: `${isForwarded ? `http://${authority}` : ""}${url.pathname}${url.search}`,
      headers: {
        ...kept,
        host: url.host,
        ...(authorization ? { "proxy-authorization": authorization } : {}),
      },
    };
    this.count(exchange, headBytes(`${method} ${options.path} HTTP/1.1`, options.headers), "egress");
    socket.setTimeout(this.timeoutMs, () =>
      socket.destroy(new EgressStop(`upstream_${proxy ? "proxy_" : ""}timeout`, 504)),
    );
    const request = http.request({ ...options, createConnection: () => socket });
    const answer = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on("response", resolve).on("error", reject);
    });
    this.meter(exchange, body, "egress");
    pipeline(body, request).catch((error) => request.destroy(error));
    const reply = await answer;
    const { statusCode, statusMessage, httpVersion } = reply;
    exchange.responseHeaders = this.#headersShown(reply.headers, exchange.binding.vault);
    const firstLine = `HTTP/${httpVersion} ${statusCode} ${statusMessage}`;
    this.count(exchange, headBytes(firstLine, reply.headers), "ingress");
    return reply;
  }

  /** Adds to the bill; more than the policy allows ends the exchange. */
  protected count(exchange: Exchange, bytes: number, direction: "ingress" | "egress"): void {
    const { binding, resourceType } = exchange;
    if (this.#binding !== binding) throw new EgressStop("lease_revoked");
    exchange[direction === "egress" ? "bytesSent" : "bytesReceived"] += bytes;
    this.#usage[`${direction}Bytes`] += bytes;
    this.#usage.bytesByResourceType[resourceType] += bytes;
    if (this.getTotalBytes() <= (binding.policy.maxBytes ?? Number.POSITIVE_INFINITY)) return;
    exchange.stop ??= new EgressStop("max_bytes_exceeded", 413);
    throw exchange.stop;
  }

  protected meter(exchange: Exchange, stream: Readable, direction: "ingress" | "egress"): void {
    stream.on("data", (chunk: Buffer) => {
      try {
        this.count(exchange, chunk.length, direction);
      } catch (error) {
        stream.destroy(error as Error);
      }
    });
  }

  /** Writes the exchange's one receipt. */
  protected record(exchange: Exchange, status: number, outcome: Outcome = {}): void {
    const { binding, resourceType, requestId, startedAtMs, shown } = exchange;
    if (exchange.isRecorded || this.#binding !== binding) return;
    exchange.isRecorded = true;
    const { blockedReason } = outcome;
    if (blockedReason === "asset_stripped")
      this.recordExternalStripped(resourceType as Contracts.StrippableResourceType);
    else if (blockedReason && status < 500) this.#usage.blockedRequests += 1;
    const receipt: Contracts.NetworkReceipt = defined({
      requestId,
      leaseId: binding.leaseId,
      generation: binding.generation,
      resourceType,
      ...shown,
      startedAtMs,
      durationMs: Date.now() - startedAtMs,
      status,
      allowed: !blockedReason,
      bytesSent: exchange.bytesSent,
      bytesReceived: exchange.bytesReceived,
      responseHeaders: exchange.responseHeaders ?? {},
      ...outcome,
    });
    this.#receipts.push(receipt);
    for (const listener of this.#listeners) listener(receipt);
  }

  /** Why an exchange ended early, for whoever asked and for the receipt. */
  protected fail(exchange: Exchange | undefined, error: unknown): EgressStop {
    const reason = lossReason(error as Error, exchange?.proxy);
    const stop =
      exchange?.stop ?? (error instanceof EgressStop ? error : new EgressStop(reason, 502, { cause: error }));
    if (exchange) this.record(exchange, stop.status, { blockedReason: stop.reason });
    return stop;
  }

  #headersShown(headers: HeaderMap, vault: SecretVault | undefined): Record<string, string> {
    return scrubHeaderValues(redactHeaders(headers as http.IncomingHttpHeaders), vault);
  }

  /** A request of our own, held to what the browser is held to. Redirects are the caller's to follow. */
  async request(rawUrl: string, request: EgressRequest = {}): Promise<EgressReply> {
    const { method = "GET", headers = {}, body = "", maxBytes = Number.POSITIVE_INFINITY } = request;
    const exchange = this.begin(method, rawUrl, parseTargetUrl(rawUrl), "fetch", headers);
    const url = new URL(rawUrl);
    const isTls = url.protocol === "https:";
    let socket: net.Socket | undefined;
    try {
      this.scan(exchange, rawUrl, headers, body);
      this.refuseWrites(exchange, method, rawUrl);
      const address = await this.admit(exchange);
      socket = await this.connect(exchange, address, isTls);
      if (isTls) {
        const secured = tls.connect({ socket, ...provenBy(exchange.target.hostname, this.#ca) });
        this.track(secured);
        await until(secured, "secureConnect").catch((error: Error) => {
          throw new EgressStop(error.message, 502, { cause: error });
        });
        socket = secured;
      }
      const sent = Buffer.from(body as string);
      const length =
        sent.length || !READ_ONLY_EGRESS_METHODS.has(method) ? { "content-length": sent.length } : {};
      const reply = await this.send(exchange, {
        address,
        socket,
        url,
        headers: { ...headers, ...length },
        body: Readable.from(sent.length ? [sent] : []),
      });
      const tooLarge = () => new EgressStop("response_too_large", 413);
      if (Number(reply.headers["content-length"]) > maxBytes) throw tooLarge();
      const chunks: Buffer[] = [];
      let size = 0;
      this.meter(exchange, reply, "ingress");
      for await (const chunk of reply) {
        size += chunk.length;
        if (size > maxBytes) throw tooLarge();
        chunks.push(chunk);
      }
      const status = reply.statusCode ?? 0;
      this.record(exchange, status);
      return { status, headers: reply.headers, body: Buffer.concat(chunks) };
    } catch (error) {
      throw this.fail(exchange, error);
    } finally {
      socket?.destroy();
    }
  }

  // What it came to

  getReceipts(): Contracts.NetworkReceipt[] {
    return this.#receipts.toArray();
  }
  get droppedReceipts(): number {
    return this.#receipts.dropped;
  }
  /** Calls `listener` with every receipt from now on; returns how to stop. */
  onReceipt(listener: (receipt: Contracts.NetworkReceipt) => void): () => void {
    const own = (receipt: Contracts.NetworkReceipt) => listener(receipt);
    this.#listeners.add(own);
    return () => void this.#listeners.delete(own);
  }
  getBytesByResourceType(): Record<Contracts.ResourceType, number> {
    return { ...this.#usage.bytesByResourceType };
  }
  getTotalBytes(): number {
    return this.#usage.ingressBytes + this.#usage.egressBytes;
  }
  /** A request stripped before it got here, or here. */
  recordExternalStripped(resourceType: Contracts.StrippableResourceType): void {
    this.#usage.blockedRequests += 1;
    this.#usage.strippedRequests += 1;
    this.#usage.strippedBytesEstimate += STRIPPED_BYTES[resourceType];
  }
  #exit() {
    const { tier = "direct", label: egressLabel = "direct", costUsdPerGb = 0 } = this.#proxy ?? {};
    return { tier, egressLabel, costUsdPerGb };
  }
  getMeteringStats(): Contracts.EgressMeteringStats {
    const { failoverReasons, proxyFailovers, failoverTargetLabel, ...usage } = this.#usage;
    const exit = this.#exit();
    const costOf = (bytes: number) => Number(((bytes / BYTES_PER_GB) * exit.costUsdPerGb).toFixed(8));
    const totalBilledBytes = this.getTotalBytes();
    return {
      ...exit,
      ...usage,
      bytesByResourceType: this.getBytesByResourceType(),
      totalBilledBytes,
      estimatedTrafficCostUsd: costOf(totalBilledBytes),
      estimatedSavedTrafficCostUsd: costOf(usage.strippedBytesEstimate),
      droppedReceipts: this.droppedReceipts,
      ...(proxyFailovers
        ? { proxyFailovers, failoverTargetLabel, failoverReasons: [...failoverReasons] }
        : {}),
    };
  }
}
