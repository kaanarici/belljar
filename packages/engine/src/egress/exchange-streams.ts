import type http from "node:http";
import type * as Contracts from "@belljar/contracts";
import {
  type ActiveBinding,
  type BrokerState,
  estimateHttpHeadBytes,
  type ReceiptContext,
  receiptBase,
} from "./broker-state.ts";
import type { BodyPrefix } from "./broker-streams.ts";
import type { BodyScanner } from "./secret-tripwire.ts";
import { parseTargetUrl, redactHeaders, resolveAndValidateTarget } from "./target-policy.ts";

export interface HttpExchange {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  binding: ActiveBinding;
  rawUrl: string;
  ctx: ReceiptContext;
  bytesSent: number;
  bytesReceived: number;
  bodyBytesReceived: number;
  activeUpstreamRes: http.IncomingMessage | null;
  upstreamClosed: boolean;
}

/** Aborts the client socket without letting Bun's node:http flush a synthetic 200 OK. */
export function abortProxyResponse(req: http.IncomingMessage, res: http.ServerResponse): void {
  const sock = res.socket ?? req.socket;
  if (sock && !sock.destroyed) {
    if (typeof sock.resetAndDestroy === "function") sock.resetAndDestroy();
    else sock.destroy();
    return;
  }
  if (!res.destroyed) res.destroy();
}

export function failProxyResponse(res: http.ServerResponse, reason: string, statusCode = 502): void {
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

export function forwardBody(
  state: BrokerState,
  exchange: HttpExchange,
  upstreamReq: http.ClientRequest,
  scanner: BodyScanner | null,
  prefixChunks: Buffer[],
  bodyPrefix: BodyPrefix | null,
  refuseExfil: (event: Contracts.ExfilAttemptEvent) => void,
) {
  const {
    req,
    res,
    binding,
    ctx: { resourceType },
  } = exchange;
  const countEgress = (chunk: Buffer): boolean => {
    exchange.bytesSent += chunk.length;
    if (state.recordBytes(binding, resourceType, chunk.length, "egress")) return true;
    upstreamReq.destroy();
    if (!res.headersSent) abortProxyResponse(req, res);
    else res.destroy();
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
      if (!res.writableEnded) {
        if (!res.headersSent) abortProxyResponse(req, res);
        else res.destroy();
      }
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

export async function forwardResponse(
  state: BrokerState,
  exchange: HttpExchange,
  upstreamReq: http.ClientRequest,
  upstreamRes: http.IncomingMessage,
) {
  const { res, binding, rawUrl, ctx } = exchange;
  const { target, resourceType } = ctx;
  exchange.activeUpstreamRes = upstreamRes;
  state.activeUpstreamResponses.add(upstreamRes);
  upstreamRes.once("close", () => state.activeUpstreamResponses.delete(upstreamRes));
  upstreamRes.once("end", () => state.activeUpstreamResponses.delete(upstreamRes));
  upstreamRes.on("error", () => {
    upstreamRes.destroy();
    upstreamReq.destroy();
    failProxyResponse(res, "upstream_response_error");
  });

  try {
    if (upstreamRes.socket) {
      state.trackSocket(upstreamRes.socket);
    }
    if (!state.isBindingActive(binding) || res.destroyed) {
      upstreamRes.destroy();
      upstreamReq.destroy();
      return;
    }
    const status = upstreamRes.statusCode ?? 502;
    const redactedResHeaders = redactHeaders(upstreamRes.headers);
    const resHeadBytes = estimateHttpHeadBytes(
      `HTTP/${upstreamRes.httpVersion || "1.1"} ${status} ${upstreamRes.statusMessage || ""}`,
      upstreamRes.headers,
    );
    exchange.bytesReceived += resHeadBytes;
    if (!state.recordBytes(binding, resourceType, resHeadBytes, "ingress")) {
      state.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status: 413,
        allowed: false,
        blockedReason: "max_bytes_exceeded",
        bytesSent: exchange.bytesSent,
        bytesReceived: exchange.bytesReceived,
        responseHeaders: redactedResHeaders,
      });
      upstreamRes.destroy();
      upstreamReq.destroy();
      abortProxyResponse(exchange.req, res);
      return;
    }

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
        if (!state.isBindingActive(binding) || res.destroyed) {
          upstreamRes.destroy();
          upstreamReq.destroy();
          return;
        }
        if (!redirectCheck.allowed) {
          blockReason = `redirect_${redirectCheck.reason}`;
        }
      }

      if (blockReason) {
        state.recordBlockedRequest(binding);
        state.pushReceipt(binding, {
          ...receiptBase(binding, ctx),
          status: 403,
          allowed: false,
          blockedReason: blockReason,
          bytesSent: exchange.bytesSent,
          bytesReceived: exchange.bytesReceived,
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

    if (!state.isBindingActive(binding) || res.destroyed) {
      upstreamRes.destroy();
      upstreamReq.destroy();
      return;
    }

    // Strip `x-belljar-*` from upstream responses so a hostile origin cannot spoof broker refusals.
    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (k.toLowerCase().startsWith("x-belljar-")) continue;
      forwardHeaders[k] = v;
    }
    res.writeHead(status, forwardHeaders);
    upstreamRes.on("data", (chunk: Buffer) => {
      exchange.bytesReceived += chunk.length;
      exchange.bodyBytesReceived += chunk.length;
      if (!state.recordBytes(binding, resourceType, chunk.length, "ingress")) {
        upstreamRes.destroy();
        upstreamReq.destroy();
        res.destroy();
      }
    });
    upstreamRes.on("end", () => {
      state.pushReceipt(binding, {
        ...receiptBase(binding, ctx),
        status,
        allowed: true,
        bytesSent: exchange.bytesSent,
        bytesReceived: exchange.bytesReceived,
        responseHeaders: redactedResHeaders,
        bodyMeta: {
          ...(typeof upstreamRes.headers["content-type"] === "string"
            ? { contentType: upstreamRes.headers["content-type"] }
            : {}),
          contentLength: exchange.bodyBytesReceived,
        },
      });
    });
    upstreamRes.pipe(res);
  } catch {
    upstreamRes.destroy();
    upstreamReq.destroy();
    failProxyResponse(res, "malformed_upstream_response");
  }
}
