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
import { sanitizeUpstreamErrorReason } from "./proxy-config.ts";
import type { BodyScanner } from "./secret-tripwire.ts";
import { SECRET_SCAN_BODY_LIMIT } from "./secret-tripwire.ts";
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
    if (bodyPrefix.aborted || !state.isBindingActive(binding) || res.destroyed) {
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
  const { req, res, binding, rawUrl, ctx } = exchange;
  const { target } = ctx;

  const forwardHeaders: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (lower === "proxy-connection" || lower === "proxy-authorization") continue;
    forwardHeaders[k] = v;
  }
  forwardHeaders.host = parsedUrl.host;

  const proxy = state.upstreamProxy;
  if (proxy?.proxyAuthHeader) {
    forwardHeaders["proxy-authorization"] = proxy.proxyAuthHeader;
  }

  const onUpstreamResponse = (upstreamRes: http.IncomingMessage) => {
    void forwardResponse(state, exchange, upstreamReq, upstreamRes);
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

  const wirePath = proxy ? upstreamHttpPath : `${parsedUrl.pathname}${parsedUrl.search}`;
  if (
    !recordRequestHeadBytes(state, exchange, `${req.method ?? "GET"} ${wirePath} HTTP/1.1`, forwardHeaders)
  ) {
    return;
  }

  const upstreamReq = proxy
    ? proxy.protocol === "https:"
      ? https.request(
          {
            agent: state.httpsAgent,
            host: proxy.hostname,
            port: proxy.port,
            ...(net.isIP(proxy.hostname) === 0 ? { servername: proxy.hostname } : {}),
            ...(state.upstreamProxyCa ? { ca: state.upstreamProxyCa } : {}),
            checkServerIdentity: (_host, cert) => tls.checkServerIdentity(proxy.hostname, cert),
            method: req.method ?? "GET",
            path: upstreamHttpPath,
            headers: forwardHeaders,
            timeout: state.upstreamTimeoutMs,
          },
          onUpstreamResponse,
        )
      : http.request(
          {
            agent: state.httpAgent,
            host: proxy.hostname,
            port: proxy.port,
            method: req.method ?? "GET",
            path: upstreamHttpPath,
            headers: forwardHeaders,
            timeout: state.upstreamTimeoutMs,
          },
          onUpstreamResponse,
        )
    : http.request(
        {
          agent: state.httpAgent,
          host: validation.ip,
          port: target.port,
          family: validation.family,
          method: req.method ?? "GET",
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          headers: forwardHeaders,
          timeout: state.upstreamTimeoutMs,
        },
        onUpstreamResponse,
      );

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
    const sanitizedReason = sanitizeUpstreamErrorReason(err, proxy !== null);
    const statusCode =
      sanitizedReason === "upstream_timeout" || sanitizedReason === "upstream_proxy_timeout" ? 504 : 502;
    if (state.isBindingActive(binding) && proxy !== null) {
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
    if (proxy === null && isConnectionDrop(err)) {
      abortProxyResponse(req, res);
      return;
    }
    failProxyResponse(res, sanitizedReason, statusCode);
  });

  forwardBody(state, exchange, upstreamReq, scanner, prefixChunks, bodyPrefix, refuseExfil);
}
