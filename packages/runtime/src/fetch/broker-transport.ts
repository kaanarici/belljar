// SPDX-License-Identifier: Apache-2.0
import http from "node:http";
import https from "node:https";
import net, { isIP } from "node:net";
import tls from "node:tls";
import { redactUrl } from "@belljar/engine";
import { normalizeHostname } from "./policies.ts";
import { collectHttpResponse, FetchPolicyError, type RawHttpResponse } from "./transport.ts";

const MAX_CONNECT_HEADER_BYTES = 16_384;
const STRIPPED_PROXY_HEADERS = new Set(["proxy-authorization", "proxy-connection", "host"]);

function egressError(status: number, reason: string | undefined, safeUrl: string): FetchPolicyError {
  if (status === 403 && reason) {
    const code = reason.startsWith("redirect_")
      ? "redirect_blocked"
      : reason.startsWith("ssrf_")
        ? "ssrf_blocked"
        : reason === "origin_not_allowed"
          ? "origin_not_allowed"
          : reason === "readonly_egress_blocked"
            ? "read_only_blocked"
            : "policy_blocked";
    return new FetchPolicyError(code, `Blocked ${safeUrl} (${reason})`, {
      url: safeUrl,
      detail: reason,
      status,
    });
  }
  return new FetchPolicyError(
    "fetch_failed",
    `Proxy CONNECT failed (${status || "invalid"}) for ${safeUrl}`,
    { url: safeUrl, ...(status ? { status } : {}), ...(reason ? { detail: reason } : {}) },
  );
}

const abortErr = (safeUrl: string): FetchPolicyError =>
  new FetchPolicyError("fetch_failed", `Fetch timed out or aborted for ${safeUrl}`, {
    url: safeUrl,
    retryable: true,
  });

function parseConnectResponse(raw: string): { status: number; egressReason?: string } {
  const lines = raw.split("\r\n");
  const status = Number.parseInt(/^HTTP\/1\.[01]\s+(\d{3})/i.exec(lines[0] ?? "")?.[1] ?? "0", 10);
  const egressLine = lines.slice(1).find((line) => /^x-belljar-egress\s*:/i.test(line));
  const egressReason = egressLine?.slice(egressLine.indexOf(":") + 1).trim();
  return { status, ...(egressReason ? { egressReason } : {}) };
}

function openConnectTunnel(
  brokerPort: number,
  rawHost: string,
  port: string,
  safeUrl: string,
  signal: AbortSignal,
): Promise<net.Socket> {
  const authority = `${rawHost.includes(":") ? `[${rawHost}]` : rawHost}:${port}`;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortErr(safeUrl));
    let settled = false;
    let buf: Buffer = Buffer.alloc(0);
    const socket = net.connect({ host: "127.0.0.1", port: brokerPort });
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      socket.off("data", onData);
    };
    const failTunnel = (err: FetchPolicyError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!socket.destroyed) socket.destroy();
      reject(err);
    };
    const onAbort = () => failTunnel(abortErr(safeUrl));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buf.length > MAX_CONNECT_HEADER_BYTES) {
          failTunnel(
            new FetchPolicyError("fetch_failed", "Proxy CONNECT header too large", { url: safeUrl }),
          );
        }
        return;
      }
      const { status, egressReason } = parseConnectResponse(buf.subarray(0, headerEnd).toString("latin1"));
      if (status !== 200) return failTunnel(egressError(status, egressReason, safeUrl));
      settled = true;
      cleanup();
      socket.pause();
      const leftover = buf.subarray(headerEnd + 4);
      if (leftover.length > 0) socket.unshift(leftover);
      resolve(socket);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    socket.on("data", onData);
    socket.once("error", (err) =>
      failTunnel(
        new FetchPolicyError("fetch_failed", err.message, { url: safeUrl, retryable: true, cause: err }),
      ),
    );
    socket.once("close", () =>
      failTunnel(
        new FetchPolicyError("fetch_failed", `Broker closed CONNECT for ${safeUrl}`, { url: safeUrl }),
      ),
    );
  });
}

class TunnelHttpsAgent extends https.Agent {
  constructor(private readonly createTunnelSocket: () => tls.TLSSocket) {
    super({ keepAlive: false });
  }
  override createConnection(): tls.TLSSocket {
    return this.createTunnelSocket();
  }
}

/** Sends a single HTTP or HTTPS hop through a local `HostEgressBroker` with strict TLS verification. */
export async function brokerHttpRequest(
  brokerPort: number,
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | Uint8Array | undefined,
  maxBytes: number,
  signal: AbortSignal,
  ca?: readonly string[],
): Promise<RawHttpResponse> {
  const safeUrl = redactUrl(url.toString());
  const cleanHeaders: Record<string, string> = { host: url.host };
  for (const [k, v] of Object.entries(headers)) {
    if (!STRIPPED_PROXY_HEADERS.has(k.toLowerCase())) cleanHeaders[k] = v;
  }
  const secure = url.protocol === "https:";
  const rawHost = normalizeHostname(url.hostname);
  const port = url.port || (secure ? "443" : "80");
  const tunnelSocket = secure
    ? await openConnectTunnel(brokerPort, rawHost, port, safeUrl, signal)
    : undefined;

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      tunnelSocket?.destroy();
      return reject(abortErr(safeUrl));
    }
    let settled = false;
    let tlsSocket: tls.TLSSocket | undefined;
    let agent: TunnelHttpsAgent | undefined;
    let req: http.ClientRequest | undefined;
    const onAbort = () => {
      req?.destroy();
      failReq(abortErr(safeUrl));
    };
    const cleanup = (destroySockets = false) => {
      signal.removeEventListener("abort", onAbort);
      if (destroySockets) {
        if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
        if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
      }
      agent?.destroy();
    };
    const settle = (err: Error | null, res?: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup(err !== null);
      if (err) reject(err);
      else if (res) resolve(res);
    };
    const failReq = (e: Error) => settle(e);
    const onResponse = (res: http.IncomingMessage) => {
      const hdr = res.headers["x-belljar-egress"];
      const reason = Array.isArray(hdr) ? hdr[0] : hdr;
      if (!secure && res.statusCode === 403 && reason) {
        res.resume();
        return failReq(egressError(403, reason, safeUrl));
      }
      if (!req) return;
      collectHttpResponse(req, res, maxBytes, safeUrl, failReq, (r) => settle(null, r));
    };
    if (secure) {
      // Bun ignores `https.request({ createConnection, agent: false })`; subclassing `https.Agent` ensures
      // the request rides the upgraded CONNECT tunnel instead of dialing the target host directly.
      agent = new TunnelHttpsAgent(() => {
        tlsSocket = tls.connect({
          socket: tunnelSocket,
          ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
          ...(ca ? { ca: [...ca] } : {}),
          rejectUnauthorized: true,
          checkServerIdentity: (_host, cert) => tls.checkServerIdentity(rawHost, cert),
        });
        tlsSocket.once("error", (err) =>
          failReq(new FetchPolicyError("fetch_failed", err.message, { url: safeUrl, cause: err })),
        );
        return tlsSocket;
      });
    }
    const opts = { method, headers: cleanHeaders };
    try {
      req = secure
        ? https.request(
            { ...opts, hostname: rawHost, port: Number(port), path: `${url.pathname}${url.search}`, agent },
            onResponse,
          )
        : http.request(
            { ...opts, hostname: "127.0.0.1", port: brokerPort, path: url.toString(), agent: false },
            onResponse,
          );
    } catch (error) {
      failReq(
        new FetchPolicyError("fetch_failed", error instanceof Error ? error.message : String(error), {
          url: safeUrl,
          cause: error,
        }),
      );
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => cleanup(false));
    req.on("error", (e) =>
      failReq(new FetchPolicyError("fetch_failed", e.message, { url: safeUrl, retryable: true, cause: e })),
    );
    try {
      req.end(body);
    } catch (error) {
      req.destroy();
      failReq(
        new FetchPolicyError("fetch_failed", error instanceof Error ? error.message : String(error), {
          url: safeUrl,
          cause: error,
        }),
      );
    }
  });
}
