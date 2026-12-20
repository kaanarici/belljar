// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { READ_ONLY_EGRESS_BLOCKED } from "@belljar/contracts";
import {
  type ActiveBinding,
  type BrokerState,
  type ReceiptContext,
  receiptBase,
  type ValidatedAddress,
} from "./broker-state.ts";
import * as BrokerStreams from "./broker-streams.ts";
import { formatAuthorityHost } from "./ip.ts";
import {
  FAILOVER_CONNECT_STATUSES,
  type ParsedUpstreamProxy,
  sanitizeUpstreamErrorReason,
} from "./proxy-config.ts";
import { parseConnectAuthority, resolveAndValidateTarget } from "./target-policy.ts";

interface Tunnel {
  binding: ActiveBinding;
  clientSocket: net.Socket;
  head: Buffer;
  authority: string;
  ctx: ReceiptContext;
  validation: ValidatedAddress;
  proxyCandidates: readonly (ParsedUpstreamProxy | null)[];
  triggeredFailoverReasons: string[];
  activeUpstream: net.Socket | null;
  bytesSent: number;
  bytesReceived: number;
  recorded: boolean;
  tunnelEstablished: boolean;
}

export async function handleConnectRequest(
  state: BrokerState,
  req: http.IncomingMessage,
  clientSocket: net.Socket,
  head: Buffer,
): Promise<void> {
  state.trackSocket(clientSocket);
  const startedAtMs = Date.now();
  const requestId = randomUUID();
  const binding = state.binding;
  const authority = req.url ?? "";
  const target = parseConnectAuthority(authority);
  const redactedReqHeaders = state.scrubHeaders(req.headers);

  if (!binding) {
    state.recordBlockedRequest(null);
    clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    return;
  }

  if (!target) {
    state.recordBlockedRequest(binding);
    clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    return;
  }

  const ctx: ReceiptContext = {
    requestId,
    method: "CONNECT",
    url: state.scrub(target.origin),
    target,
    resourceType: "tunnel",
    startedAtMs,
    requestHeaders: redactedReqHeaders,
  };

  // Tunnelled bodies are opaque here; the CDP Fetch interceptor scans them. Catch hostname/header leaks.
  const connectExfil = state.activeVault()?.inspectOutbound({ url: target.origin, headers: req.headers });
  if (connectExfil) {
    state.recordExfil(binding, ctx, connectExfil);
    clientSocket.end(
      "HTTP/1.1 403 Forbidden\r\nX-Belljar-Egress: exfiltration_blocked\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }

  // ALWAYS enforce host-side SSRF / private-IP / metadata / allowlist checks BEFORE any upstream proxy dial.
  const validation = await resolveAndValidateTarget(target, binding.policy, true);
  if (!state.isBindingActive(binding) || clientSocket.destroyed) {
    if (!clientSocket.destroyed) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
    return;
  }
  if (!validation.allowed) {
    state.recordRefusal(binding, ctx, validation.reason);
    clientSocket.end(
      `HTTP/1.1 403 Forbidden\r\nX-Belljar-Egress: ${validation.reason}\r\nContent-Length: 0\r\n\r\n`,
    );
    return;
  }

  const proxy = state.upstreamProxy;
  const proxyCandidates: readonly (ParsedUpstreamProxy | null)[] = proxy
    ? [proxy, ...state.fallbackProxies]
    : [null];
  const tunnel: Tunnel = {
    clientSocket,
    binding,
    head,
    authority,
    ctx,
    validation,
    proxyCandidates,
    triggeredFailoverReasons: [],
    activeUpstream: null,
    bytesSent: 0,
    bytesReceived: 0,
    recorded: false,
    tunnelEstablished: false,
  };
  clientSocket.once("close", () => {
    if (tunnel.tunnelEstablished) finalizeTunnel(state, tunnel, 200);
    if (tunnel.activeUpstream && !tunnel.activeUpstream.destroyed) tunnel.activeUpstream.destroy();
  });
  dialTunnel(state, tunnel, 0);
}

function finalizeTunnel(
  state: BrokerState,
  tunnel: Tunnel,
  status: number,
  allowed = true,
  blockedReason?: string,
) {
  const { binding, ctx, bytesSent, bytesReceived } = tunnel;
  if (tunnel.recorded) return;
  tunnel.recorded = true;
  if (!state.isBindingActive(binding)) return;
  state.pushReceipt(binding, {
    ...receiptBase(binding, ctx),
    status,
    allowed,
    ...(blockedReason ? { blockedReason } : {}),
    bytesSent,
    bytesReceived,
    responseHeaders: {},
  });
}

function relayTunnel(
  state: BrokerState,
  tunnel: Tunnel,
  upstream: net.Socket,
  initialUpstreamBytes?: Buffer,
) {
  const { binding, clientSocket, head, authority, ctx } = tunnel;
  if (!state.isBindingActive(binding) || clientSocket.destroyed) {
    upstream.destroy();
    if (!clientSocket.destroyed) clientSocket.destroy();
    return;
  }
  if (head.length > 0) {
    tunnel.bytesSent += head.length;
    if (!state.recordBytes(binding, "tunnel", head.length, "egress")) {
      finalizeTunnel(state, tunnel, 413, false, "max_bytes_exceeded");
      clientSocket.destroy();
      upstream.destroy();
      return;
    }
  }
  if (initialUpstreamBytes && initialUpstreamBytes.length > 0) {
    tunnel.bytesReceived += initialUpstreamBytes.length;
    if (!state.recordBytes(binding, "tunnel", initialUpstreamBytes.length, "ingress")) {
      finalizeTunnel(state, tunnel, 413, false, "max_bytes_exceeded");
      clientSocket.destroy();
      upstream.destroy();
      return;
    }
  }

  tunnel.tunnelEstablished = true;
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (initialUpstreamBytes && initialUpstreamBytes.length > 0) {
    clientSocket.write(initialUpstreamBytes);
  }
  const relay = (first: Buffer): void => {
    const sniffed = first.length - head.length;
    if (sniffed > 0) {
      tunnel.bytesSent += sniffed;
      if (!state.recordBytes(binding, "tunnel", sniffed, "egress")) {
        clientSocket.destroy();
        upstream.destroy();
        return;
      }
    }
    if (first.length > 0) upstream.write(first);

    clientSocket.on("data", (chunk: Buffer) => {
      tunnel.bytesSent += chunk.length;
      if (!state.recordBytes(binding, "tunnel", chunk.length, "egress")) {
        clientSocket.destroy();
        upstream.destroy();
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      tunnel.bytesReceived += chunk.length;
      if (!state.recordBytes(binding, "tunnel", chunk.length, "ingress")) {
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
  const vault = state.activeVault();
  const vaultAllows = !vault || vault.allowsWebSocket(`ws://${authority}`);
  const readOnly = binding.policy.readOnly === true;
  if (vaultAllows && !readOnly) {
    relay(head);
    return;
  }
  BrokerStreams.gatePlaintextTunnel(clientSocket, head, relay, (first) => {
    const { method, upgrade } = BrokerStreams.tunnelledRequestHead(first);
    if (readOnly && BrokerStreams.isReadOnlyViolation(method, upgrade)) {
      state.recordRefusal(binding, { ...ctx, method: method || "CONNECT" }, READ_ONLY_EGRESS_BLOCKED);
    } else if (vaultAllows) {
      relay(first);
      return;
    } else {
      const event = vault ? BrokerStreams.inspectTunnelledRequest(vault, authority, first) : null;
      if (event) state.recordExfil(binding, ctx, event);
      else state.refuseSecretWebSocket(binding, ctx);
    }
    tunnel.recorded = true;
    clientSocket.destroy();
    upstream.destroy();
  });
}

function dialTunnel(state: BrokerState, tunnel: Tunnel, attemptIdx: number) {
  const {
    binding,
    clientSocket,
    validation,
    ctx: { target },
  } = tunnel;
  if (!state.isBindingActive(binding) || clientSocket.destroyed) {
    if (!clientSocket.destroyed) clientSocket.destroy();
    return;
  }
  const candidate = tunnel.proxyCandidates[attemptIdx] ?? null;
  const attempt = { failingOver: false };

  const upstream: net.Socket = candidate
    ? candidate.protocol === "https:"
      ? tls.connect({
          host: candidate.hostname,
          port: candidate.port,
          ...(net.isIP(candidate.hostname) === 0 ? { servername: candidate.hostname } : {}),
          ...(state.upstreamProxyCa ? { ca: state.upstreamProxyCa } : {}),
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

  tunnel.activeUpstream = upstream;
  state.trackSocket(upstream);
  upstream.setTimeout(state.upstreamTimeoutMs, () => {
    if (attempt.failingOver) return;
    if (!tunnel.tunnelEstablished) {
      const reason = candidate ? "upstream_proxy_timeout" : "upstream_timeout";
      finalizeTunnel(state, tunnel, 504, false, reason);
      if (!clientSocket.destroyed) {
        clientSocket.end(
          `HTTP/1.1 504 Gateway Timeout\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
        );
      }
    }
    upstream.destroy();
    if (!clientSocket.destroyed) clientSocket.destroy();
  });

  if (!candidate) upstream.once("connect", () => relayTunnel(state, tunnel, upstream));
  else negotiateTunnel(state, tunnel, attemptIdx, candidate, upstream, attempt);
  upstream.once("error", (err) => {
    if (attempt.failingOver) return;
    const reason = sanitizeUpstreamErrorReason(err, candidate !== null);
    finalizeTunnel(state, tunnel, 502, false, reason);
    if (!clientSocket.destroyed) {
      clientSocket.end(
        `HTTP/1.1 502 Bad Gateway\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
      );
    }
  });

  upstream.once("close", () => {
    if (attempt.failingOver) return;
    if (tunnel.tunnelEstablished) {
      finalizeTunnel(state, tunnel, 200);
    } else {
      finalizeTunnel(
        state,
        tunnel,
        502,
        false,
        candidate ? "upstream_proxy_connect_failed" : "upstream_closed",
      );
    }
    if (!clientSocket.destroyed) clientSocket.destroy();
  });
}

function negotiateTunnel(
  state: BrokerState,
  tunnel: Tunnel,
  attemptIdx: number,
  candidate: ParsedUpstreamProxy,
  upstream: net.Socket,
  attempt: { failingOver: boolean },
) {
  const {
    binding,
    clientSocket,
    validation,
    ctx: { target },
  } = tunnel;
  const connectEvent = candidate.protocol === "https:" ? "secureConnect" : "connect";
  upstream.once(connectEvent, () => {
    if (!state.isBindingActive(binding) || clientSocket.destroyed) {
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
    const handshakeReq = Buffer.from(reqLines.join("\r\n"), "latin1");
    tunnel.bytesSent += handshakeReq.byteLength;
    if (!state.recordBytes(binding, "tunnel", handshakeReq.byteLength, "egress")) {
      finalizeTunnel(state, tunnel, 413, false, "max_bytes_exceeded");
      clientSocket.destroy();
      upstream.destroy();
      return;
    }
    upstream.write(handshakeReq);

    let handshakeBuf: Buffer = Buffer.alloc(0);
    const onHandshakeData = (chunk: Buffer) => {
      if (!state.isBindingActive(binding)) {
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
          finalizeTunnel(state, tunnel, 502, false, "upstream_proxy_connect_failed");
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
      const handshakeResBytes = headerEnd + 4;
      tunnel.bytesReceived += handshakeResBytes;
      if (!state.recordBytes(binding, "tunnel", handshakeResBytes, "ingress")) {
        finalizeTunnel(state, tunnel, 413, false, "max_bytes_exceeded");
        clientSocket.destroy();
        upstream.destroy();
        return;
      }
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
          attemptIdx + 1 < tunnel.proxyCandidates.length &&
          state.isBindingActive(binding) &&
          !clientSocket.destroyed
        ) {
          attempt.failingOver = true;
          tunnel.triggeredFailoverReasons.push(reason);
          state.proxyFailovers += 1;
          if (!state.failoverReasons.includes(reason)) {
            state.failoverReasons.push(reason);
          }
          const nextCandidate = tunnel.proxyCandidates[attemptIdx + 1];
          if (nextCandidate?.label) {
            state.failoverTargetLabel = nextCandidate.label;
          }
          upstream.destroy();
          dialTunnel(state, tunnel, attemptIdx + 1);
          return;
        }
        finalizeTunnel(state, tunnel, 502, false, reason);
        if (!clientSocket.destroyed) {
          clientSocket.end(
            `HTTP/1.1 502 Bad Gateway\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`,
          );
        }
        upstream.destroy();
        return;
      }

      if (attemptIdx > 0) {
        state.failoverTargetLabel = candidate.label;
        for (const r of tunnel.triggeredFailoverReasons) {
          if (!state.failoverReasons.includes(r)) {
            state.failoverReasons.push(r);
          }
        }
      }
      const leftover = handshakeBuf.subarray(headerEnd + 4);
      relayTunnel(state, tunnel, upstream, leftover.length > 0 ? leftover : undefined);
    };
    upstream.on("data", onHandshakeData);
  });
}
