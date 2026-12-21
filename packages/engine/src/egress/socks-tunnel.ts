// SPDX-License-Identifier: Apache-2.0
// Tunnel bookkeeping shared by HTTP and SOCKS5 upstream CONNECT, plus the SOCKS5 dial itself.
import type net from "node:net";
import {
  type ActiveBinding,
  type BrokerState,
  type ReceiptContext,
  receiptBase,
  type ValidatedAddress,
} from "./broker-state.ts";
import type { ParsedUpstreamProxy } from "./proxy-config.ts";
import { dialSocks5, isSocks5FailoverCode, type Socks5Connection, Socks5Error } from "./socks5.ts";

export interface Tunnel {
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

export function finalizeTunnel(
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

/** Records a proxy-side refusal before the caller dials `proxyCandidates[attemptIdx + 1]`. */
export function noteFailover(state: BrokerState, tunnel: Tunnel, attemptIdx: number, reason: string) {
  tunnel.triggeredFailoverReasons.push(reason);
  state.proxyFailovers += 1;
  if (!state.failoverReasons.includes(reason)) state.failoverReasons.push(reason);
  const nextCandidate = tunnel.proxyCandidates[attemptIdx + 1];
  if (nextCandidate?.label) state.failoverTargetLabel = nextCandidate.label;
}

export function recordFailoverLanded(state: BrokerState, tunnel: Tunnel, candidate: ParsedUpstreamProxy) {
  state.failoverTargetLabel = candidate.label;
  for (const r of tunnel.triggeredFailoverReasons) {
    if (!state.failoverReasons.includes(r)) state.failoverReasons.push(r);
  }
}

/** SOCKS5 CONNECT to the host-validated IP (or hostname for `socks5h:`), then the same relay as HTTP proxies. */
export function dialSocksTunnel(
  state: BrokerState,
  tunnel: Tunnel,
  attemptIdx: number,
  candidate: ParsedUpstreamProxy,
  next: {
    relay: (upstream: net.Socket, initialBytes?: Buffer) => void;
    failOver: (reason: string) => void;
  },
) {
  const { binding, clientSocket, validation, ctx } = tunnel;
  const remote = candidate.allowUpstreamHostnameResolution;
  const closeEpoch = state.closeEpoch;
  const onConnected = (conn: Socks5Connection) => {
    const upstream = conn.socket;
    if (!state.isBindingActive(binding) || state.closeEpoch !== closeEpoch || clientSocket.destroyed) {
      upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
      return;
    }
    tunnel.activeUpstream = upstream;
    state.trackSocket(upstream);
    tunnel.bytesSent += conn.bytesSent;
    tunnel.bytesReceived += conn.bytesReceived;
    const withinBudget =
      state.recordBytes(binding, "tunnel", conn.bytesSent, "egress") &&
      state.recordBytes(binding, "tunnel", conn.bytesReceived, "ingress");
    if (!withinBudget) {
      finalizeTunnel(state, tunnel, 413, false, "max_bytes_exceeded");
      upstream.destroy();
      clientSocket.destroy();
      return;
    }
    upstream.setTimeout(state.upstreamTimeoutMs, () => {
      upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    upstream.once("close", () => {
      if (tunnel.tunnelEstablished) finalizeTunnel(state, tunnel, 200);
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    if (attemptIdx > 0) recordFailoverLanded(state, tunnel, candidate);
    next.relay(upstream, conn.initialBytes.length > 0 ? conn.initialBytes : undefined);
  };
  const onFailed = (err: unknown) => {
    const code = err instanceof Socks5Error ? err.code : "upstream_socks5_protocol_error";
    const canFailOver =
      isSocks5FailoverCode(code) &&
      attemptIdx + 1 < tunnel.proxyCandidates.length &&
      state.isBindingActive(binding) &&
      !clientSocket.destroyed;
    if (canFailOver) {
      next.failOver(code);
      return;
    }
    const status = code === "upstream_socks5_timeout" ? 504 : 502;
    finalizeTunnel(state, tunnel, status, false, code);
    if (clientSocket.destroyed) return;
    const statusText = status === 504 ? "Gateway Timeout" : "Bad Gateway";
    clientSocket.end(
      `HTTP/1.1 ${status} ${statusText}\r\nX-Belljar-Egress: ${code}\r\nContent-Length: 0\r\n\r\n`,
    );
  };
  dialSocks5({
    proxyHost: candidate.pinnedAddress?.ip ?? candidate.hostname,
    proxyPort: candidate.port,
    ...(candidate.pinnedAddress ? { proxyFamily: candidate.pinnedAddress.family } : {}),
    ...(candidate.socksAuth ? { auth: candidate.socksAuth } : {}),
    destinationHost: remote ? ctx.target.hostname : validation.ip,
    destinationPort: ctx.target.port,
    resolveRemotely: remote,
    timeoutMs: state.upstreamTimeoutMs,
    onSocket: (sock) => state.trackSocket(sock),
  }).then(onConnected, onFailed);
}
