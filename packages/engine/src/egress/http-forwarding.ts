// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type * as Contracts from "@belljar/contracts";
import { READ_ONLY_EGRESS_BLOCKED } from "@belljar/contracts";
import {
  type ActiveBinding,
  type BrokerState,
  estimateHttpHeadBytes,
  type ReceiptContext,
  receiptBase,
  type ValidatedAddress,
} from "./broker-state.ts";
import * as BrokerStreams from "./broker-streams.ts";
import {
  abortProxyResponse,
  failProxyResponse,
  forwardBody,
  forwardResponse,
  type HttpExchange,
} from "./exchange-streams.ts";
import { formatAuthorityHost } from "./ip.ts";
import { type ParsedUpstreamProxy, sanitizeUpstreamErrorReason } from "./proxy-config.ts";
import type { BodyScanner } from "./secret-tripwire.ts";
import { pushInTurns, SECRET_SCAN_BODY_LIMIT } from "./secret-tripwire.ts";
import { dialSocks5, isSocksProtocol, type Socks5Connection, Socks5Error } from "./socks5.ts";
import * as TargetPolicy from "./target-policy.ts";

function refuseHttpRequest(
  state: BrokerState,
  binding: ActiveBinding,
  ctx: ReceiptContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  const { target, resourceType } = ctx;
  if (binding.policy.readOnly && BrokerStreams.isReadOnlyViolation(ctx.method, req.headers.upgrade)) {
    const originDecision = TargetPolicy.evaluateTargetPolicy(target, binding.policy, false);
    const reason = originDecision.allowed
      ? READ_ONLY_EGRESS_BLOCKED
      : (originDecision.reason ?? "origin_not_allowed");
    state.recordRefusal(binding, ctx, reason);
    res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": reason });
    res.end(`egress_refused: ${reason}`);
    return true;
  }

  if (BrokerStreams.isStrippedType(resourceType, binding.policy.stripResourceTypes)) {
    state.recordBlockedRequest(binding, resourceType as Contracts.StrippableResourceType);
    state.pushReceipt(binding, {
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
    return true;
  }

  return false;
}

export async function handleHttpProxyRequest(
  state: BrokerState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const startedAtMs = Date.now();
  const requestId = randomUUID();
  const binding = state.binding;
  const rawUrl = req.url ?? "";
  const target = TargetPolicy.parseTargetUrl(rawUrl);

  if (!binding) {
    state.recordBlockedRequest(null);
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("egress_refused: no_active_lease");
    return;
  }

  if (!target) {
    state.recordBlockedRequest(binding);
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("egress_refused: invalid_url");
    return;
  }

  const parsedUrl = new URL(rawUrl);
  const resourceType = BrokerStreams.inferHttpResourceType(
    parsedUrl.pathname + parsedUrl.search,
    req.headers,
  );
  const ctx: ReceiptContext = {
    requestId,
    method: req.method ?? "GET",
    url: state.scrub(TargetPolicy.redactUrl(rawUrl)),
    target,
    resourceType,
    startedAtMs,
    requestHeaders: state.scrubHeaders(req.headers),
  };
  const refuseExfil = (event: Contracts.ExfilAttemptEvent): void => {
    state.recordExfil(binding, ctx, event);
    if (res.destroyed || res.headersSent) return;
    res.writeHead(403, {
      "content-type": "text/plain",
      "x-belljar-egress": "exfiltration_blocked",
      connection: "close",
    });
    res.end("egress_refused: exfiltration_blocked");
  };

  // Scan URL and headers before DNS so a secret in the hostname never reaches a resolver.
  const secretVault = state.activeVault();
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
    state.refuseSecretWebSocket(binding, ctx);
    res.writeHead(403, {
      "content-type": "text/plain",
      "x-belljar-egress": BrokerStreams.SECRET_WEBSOCKET_BLOCKED,
    });
    res.end(`egress_refused: ${BrokerStreams.SECRET_WEBSOCKET_BLOCKED}`);
    return;
  }

  if (refuseHttpRequest(state, binding, ctx, req, res)) return;
  // ALWAYS enforce host-side SSRF / private-IP / metadata / allowlist checks BEFORE any upstream proxy forward.
  const validation = await TargetPolicy.resolveAndValidateTarget(target, binding.policy, false);
  if (!state.isBindingActive(binding) || req.destroyed || res.destroyed) {
    if (!res.destroyed && !res.headersSent) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("egress_refused: lease_revoked");
    }
    return;
  }
  if (!validation.allowed) {
    state.recordRefusal(binding, ctx, validation.reason);
    res.writeHead(403, { "content-type": "text/plain", "x-belljar-egress": validation.reason });
    res.end(`egress_refused: ${validation.reason}`);
    return;
  }

  // Bodies bound outside a secret's scope are scanned in full: the first window before dialing, the rest as
  // it streams, holding back a possible secret prefix so no part of a secret is ever forwarded.
  const scanner = secretVault?.bodyScanner(rawUrl) ?? null;
  const bodyPrefix = scanner ? await BrokerStreams.readBodyPrefix(req, SECRET_SCAN_BODY_LIMIT) : null;
  const prefixChunks: Buffer[] = [];
  if (scanner && bodyPrefix) {
    const over = (): boolean => {
      if (!bodyPrefix.aborted && state.isBindingActive(binding) && !res.destroyed) return false;
      if (!res.destroyed && !res.headersSent) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("egress_refused: lease_revoked");
      }
      return true;
    };
    for (const chunk of bodyPrefix.chunks) {
      if (over()) return;
      const scanned = await pushInTurns(scanner, chunk);
      if (scanned.exfil) {
        refuseExfil(scanned.exfil);
        return;
      }
      prefixChunks.push(scanned.forward);
    }
    if (over()) return;
    if (bodyPrefix.ended) prefixChunks.push(scanner.end());
  }

  forwardHttp(
    state,
    {
      req,
      res,
      binding,
      rawUrl,
      ctx,
      bytesSent: 0,
      bytesReceived: 0,
      bodyBytesReceived: 0,
      activeUpstreamRes: null,
      upstreamClosed: false,
    },
    parsedUrl,
    validation,
    scanner,
    prefixChunks,
    bodyPrefix,
    refuseExfil,
  );
}

const CONNECTION_DROP_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED", "ERR_HTTP_SOCKET_EOF"]);

function isConnectionDrop(err: Error & { code?: unknown }): boolean {
  return (
    (typeof err.code === "string" && CONNECTION_DROP_CODES.has(err.code)) ||
    /socket hang up/i.test(err.message)
  );
}

function recordRequestHeadBytes(
  state: BrokerState,
  exchange: HttpExchange,
  firstLine: string,
  headers: http.OutgoingHttpHeaders,
): boolean {
  const headBytes = estimateHttpHeadBytes(firstLine, headers);
  exchange.bytesSent += headBytes;
  if (state.recordBytes(exchange.binding, exchange.ctx.resourceType, headBytes, "egress")) return true;
  state.recordBlockedRequest(exchange.binding);
  state.pushReceipt(exchange.binding, {
    ...receiptBase(exchange.binding, exchange.ctx),
    status: 413,
    allowed: false,
    blockedReason: "max_bytes_exceeded",
    bytesSent: exchange.bytesSent,
    bytesReceived: 0,
    responseHeaders: {},
  });
  abortProxyResponse(exchange.req, exchange.res);
  return false;
}

interface ForwardBodyArgs {
  readonly scanner: BodyScanner | null;
  readonly prefixChunks: Buffer[];
  readonly bodyPrefix: BrokerStreams.BodyPrefix | null;
  readonly refuseExfil: (event: Contracts.ExfilAttemptEvent) => void;
}

function forwardHttp(
  state: BrokerState,
  exchange: HttpExchange,
  parsedUrl: URL,
  validation: ValidatedAddress,
  scanner: BodyScanner | null,
  prefixChunks: Buffer[],
  bodyPrefix: BrokerStreams.BodyPrefix | null,
  refuseExfil: (event: Contracts.ExfilAttemptEvent) => void,
) {
  const { req } = exchange;
  const body: ForwardBodyArgs = { scanner, prefixChunks, bodyPrefix, refuseExfil };
  const forwardHeaders: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
    forwardHeaders[k] = v;
  }
  forwardHeaders.host = parsedUrl.host;
  state.injectBlindSecrets(exchange.binding, forwardHeaders, parsedUrl, req.method ?? "GET", req.headers);

  // Plain-HTTP forwarding has no failover: the first candidate for this host carries the request.
  const proxy = state.proxyCandidatesFor(exchange.ctx.target.hostname)[0] ?? null;
  if (proxy && isSocksProtocol(proxy.protocol)) {
    forwardViaSocks(state, exchange, parsedUrl, validation, proxy, forwardHeaders, body);
    return;
  }
  if (proxy?.proxyAuthHeader) {
    forwardHeaders["proxy-authorization"] = proxy.proxyAuthHeader;
  }
  const wirePath = proxy
    ? upstreamProxyPath(exchange.rawUrl, parsedUrl, validation, proxy)
    : `${parsedUrl.pathname}${parsedUrl.search}`;
  if (
    !recordRequestHeadBytes(state, exchange, `${req.method ?? "GET"} ${wirePath} HTTP/1.1`, forwardHeaders)
  ) {
    return;
  }
  const common = {
    method: req.method ?? "GET",
    path: wirePath,
    headers: forwardHeaders,
    timeout: state.upstreamTimeoutMs,
  };
  const onResponse = (upstreamRes: http.IncomingMessage) => {
    void forwardResponse(state, exchange, upstreamReq, upstreamRes);
  };
  const upstreamReq = proxy
    ? proxy.protocol === "https:"
      ? https.request(
          {
            ...common,
            agent: state.httpsAgent,
            host: proxy.pinnedAddress?.ip ?? proxy.hostname,
            port: proxy.port,
            ...(proxy.pinnedAddress ? { family: proxy.pinnedAddress.family } : {}),
            ...(net.isIP(proxy.hostname) === 0 ? { servername: proxy.hostname } : {}),
            ...(state.upstreamProxyCa ? { ca: state.upstreamProxyCa } : {}),
            checkServerIdentity: (_host, cert) => tls.checkServerIdentity(proxy.hostname, cert),
          },
          onResponse,
        )
      : http.request(
          {
            ...common,
            agent: state.httpAgent,
            host: proxy.pinnedAddress?.ip ?? proxy.hostname,
            port: proxy.port,
            ...(proxy.pinnedAddress ? { family: proxy.pinnedAddress.family } : {}),
          },
          onResponse,
        )
    : http.request(
        {
          ...common,
          agent: state.httpAgent,
          host: validation.ip,
          port: exchange.ctx.target.port,
          family: validation.family,
        },
        onResponse,
      );
  superviseUpstream(state, exchange, upstreamReq, proxy !== null, body);
}

/** Absolute-form request target for an HTTP(S) proxy, pinned to the validated IP unless hostname resolution is opted in. */
function upstreamProxyPath(
  rawUrl: string,
  parsedUrl: URL,
  validation: ValidatedAddress,
  proxy: ParsedUpstreamProxy,
): string {
  if (proxy.allowUpstreamHostnameResolution) return rawUrl;
  const defaultPort = parsedUrl.protocol === "https:" ? 443 : 80;
  const pinnedHost = formatAuthorityHost(validation.ip);
  const port = Number.parseInt(parsedUrl.port || String(defaultPort), 10);
  const pinnedAuthority = port === defaultPort ? pinnedHost : `${pinnedHost}:${port}`;
  return `${parsedUrl.protocol}//${pinnedAuthority}${parsedUrl.pathname}${parsedUrl.search}`;
}

/** Dials the SOCKS5 proxy, meters the handshake, then sends an origin-form HTTP/1.1 request over that socket. */
function forwardViaSocks(
  state: BrokerState,
  exchange: HttpExchange,
  parsedUrl: URL,
  validation: ValidatedAddress,
  proxy: ParsedUpstreamProxy,
  forwardHeaders: http.OutgoingHttpHeaders,
  body: ForwardBodyArgs,
) {
  const { req, res, binding, ctx } = exchange;
  const path = `${parsedUrl.pathname}${parsedUrl.search}`;
  const remote = proxy.allowUpstreamHostnameResolution;
  const closeEpoch = state.closeEpoch;
  const onConnected = (conn: Socks5Connection) => {
    const socket = conn.socket;
    state.trackSocket(socket);
    if (
      !state.isBindingActive(binding) ||
      state.closeEpoch !== closeEpoch ||
      req.destroyed ||
      res.destroyed
    ) {
      socket.destroy();
      if (!res.destroyed && !res.headersSent) {
        failProxyResponse(res, state.closeEpoch !== closeEpoch ? "proxy_rotated" : "lease_revoked", 403);
      }
      return;
    }
    exchange.bytesSent += conn.bytesSent;
    exchange.bytesReceived += conn.bytesReceived;
    if (
      !state.recordBytes(binding, ctx.resourceType, conn.bytesReceived, "ingress") ||
      !state.recordBytes(binding, ctx.resourceType, conn.bytesSent, "egress") ||
      !recordRequestHeadBytes(state, exchange, `${req.method ?? "GET"} ${path} HTTP/1.1`, forwardHeaders)
    ) {
      socket.destroy();
      abortProxyResponse(req, res);
      return;
    }
    if (conn.initialBytes.length > 0) socket.unshift(conn.initialBytes);
    const upstreamReq = http.request(
      {
        createConnection: () => socket,
        method: req.method ?? "GET",
        path,
        headers: forwardHeaders,
        timeout: state.upstreamTimeoutMs,
      },
      (upstreamRes) => {
        void forwardResponse(state, exchange, upstreamReq, upstreamRes);
      },
    );
    upstreamReq.once("close", () => socket.destroy());
    // dialSocks5 hands the socket over paused; Bun's client never resumes a pre-paused createConnection socket.
    socket.resume();
    superviseUpstream(state, exchange, upstreamReq, true, body);
  };
  const onFailed = (err: unknown) => {
    const reason = err instanceof Socks5Error ? err.code : "upstream_socks5_protocol_error";
    const statusCode = reason === "upstream_socks5_timeout" ? 504 : 502;
    if (state.isBindingActive(binding)) {
      state.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: statusCode,
        allowed: false,
        blockedReason: reason,
        bytesSent: exchange.bytesSent,
        bytesReceived: exchange.bytesReceived,
        responseHeaders: {},
      });
    }
    if (!res.destroyed && !res.headersSent) failProxyResponse(res, reason, statusCode);
  };
  dialSocks5({
    proxyHost: proxy.pinnedAddress?.ip ?? proxy.hostname,
    proxyPort: proxy.port,
    ...(proxy.pinnedAddress ? { proxyFamily: proxy.pinnedAddress.family } : {}),
    ...(proxy.socksAuth ? { auth: proxy.socksAuth } : {}),
    destinationHost: remote ? ctx.target.hostname : validation.ip,
    destinationPort: ctx.target.port,
    resolveRemotely: remote,
    timeoutMs: state.upstreamTimeoutMs,
    onSocket: (sock) => state.trackSocket(sock),
  }).then(onConnected, onFailed);
}

/** Tracks the upstream request for revoke, enforces the timeout, tears down on client abort, and forwards the body. */
function superviseUpstream(
  state: BrokerState,
  exchange: HttpExchange,
  upstreamReq: http.ClientRequest,
  viaProxy: boolean,
  body: ForwardBodyArgs,
) {
  const { req, res, binding, ctx } = exchange;
  state.activeUpstreamReqs.add(upstreamReq);
  const untrackUpstream = () => {
    if (exchange.upstreamClosed) return;
    exchange.upstreamClosed = true;
    state.activeUpstreamReqs.delete(upstreamReq);
  };
  upstreamReq.once("close", untrackUpstream);
  upstreamReq.on("socket", (sock) => {
    state.trackSocket(sock);
  });
  upstreamReq.setTimeout(state.upstreamTimeoutMs, () => {
    upstreamReq.destroy(new Error("upstream_timeout"));
  });

  const abortUpstreamOnClientClose = () => {
    if (!res.writableFinished) {
      exchange.activeUpstreamRes?.destroy();
      upstreamReq.destroy();
    }
  };
  req.once("aborted", abortUpstreamOnClientClose);
  res.once("close", abortUpstreamOnClientClose);

  upstreamReq.on("error", (err) => {
    untrackUpstream();
    const sanitizedReason = sanitizeUpstreamErrorReason(err, viaProxy);
    const statusCode =
      sanitizedReason === "upstream_timeout" || sanitizedReason === "upstream_proxy_timeout" ? 504 : 502;
    if (state.isBindingActive(binding) && viaProxy) {
      state.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: statusCode,
        allowed: false,
        blockedReason: sanitizedReason,
        bytesSent: exchange.bytesSent,
        bytesReceived: exchange.bytesReceived,
        responseHeaders: {},
      });
    }
    if (res.destroyed || res.headersSent) return;
    // A direct upstream that drops the connection surfaces to Chrome as the same network error plain Chrome sees.
    if (!viaProxy && isConnectionDrop(err)) {
      abortProxyResponse(req, res);
      return;
    }
    failProxyResponse(res, sanitizedReason, statusCode);
  });

  forwardBody(
    state,
    exchange,
    upstreamReq,
    body.scanner,
    body.prefixChunks,
    body.bodyPrefix,
    body.refuseExfil,
  );
}
