// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import http from "node:http";
import net from "node:net";

export interface RouteRule {
  readonly hostPattern: string;
  readonly exit: "direct" | "exit-a" | "exit-b";
}

export interface RelayPolicy {
  readonly allowedHosts: Readonly<
    Record<string, { readonly targetHost: string; readonly targetPort: number }>
  >;
  readonly exits: Readonly<Record<string, { readonly host: string; readonly port: number }>>;
  rules: RouteRule[];
}

export interface SessionRelayMetrics {
  readonly sessionId: string;
  readonly listenPort: number;
  readonly allowedRequests: number;
  readonly blockedRequests: number;
  readonly deniedHosts: string[];
  readonly requestsByExit: Record<string, number>;
  readonly responseBytesByExit: Record<string, number>;
  readonly activeSockets: number;
  readonly rotationCuts: number;
}

export interface SessionRelayInstance {
  readonly sessionId: string;
  readonly port: number;
  rotateHost(hostPattern: string, nextExit: "direct" | "exit-a" | "exit-b"): number;
  getMetrics(): SessionRelayMetrics;
  resetMetrics(): void;
  close(): Promise<void>;
}

function matchExit(hostname: string, rules: readonly RouteRule[]): "direct" | "exit-a" | "exit-b" {
  for (const rule of rules) {
    if (rule.hostPattern === "*" || rule.hostPattern === hostname) {
      return rule.exit;
    }
  }
  return "direct";
}

/**
 * Shared deny-by-default egress relay core used identically by:
 * 1) Alt 1: single off-loop host relay hosting N session listeners
 * 2) Alt 2: N isolated per-session off-loop relay processes
 * 3) Negative control: on-loop relay running inside the control-plane event loop
 */
export async function createSessionRelay(
  sessionId: string,
  initialPolicy: RelayPolicy,
): Promise<SessionRelayInstance> {
  const policy: RelayPolicy = {
    allowedHosts: { ...initialPolicy.allowedHosts },
    exits: { ...initialPolicy.exits },
    rules: initialPolicy.rules.map((r) => ({ ...r })),
  };

  let allowedRequests = 0;
  let blockedRequests = 0;
  let rotationCuts = 0;
  const deniedHosts = new Set<string>();
  const requestsByExit: Record<string, number> = { direct: 0, "exit-a": 0, "exit-b": 0 };
  const responseBytesByExit: Record<string, number> = { direct: 0, "exit-a": 0, "exit-b": 0 };

  const clientSockets = new Set<net.Socket>();
  const upstreamSockets = new Set<net.Socket>();
  let httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  const trackUpstreamSocket = (sock: net.Socket): void => {
    upstreamSockets.add(sock);
    sock.once("close", () => upstreamSockets.delete(sock));
  };

  const server = http.createServer((req, res) => {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      blockedRequests += 1;
      res.writeHead(403, { "x-belljar-denied": "invalid_url" });
      res.end("forbidden");
      return;
    }

    const hostname = parsed.hostname.toLowerCase();
    const mapped = policy.allowedHosts[hostname];
    // Post-resolution / allowlist check: deny by default anything not explicitly mapped to the controlled origin.
    if (mapped?.targetHost !== "127.0.0.1") {
      blockedRequests += 1;
      deniedHosts.add(hostname);
      res.writeHead(403, { "x-belljar-denied": "host_not_allowed" });
      res.end("forbidden");
      return;
    }

    const exitName = matchExit(hostname, policy.rules);
    allowedRequests += 1;
    requestsByExit[exitName] = (requestsByExit[exitName] ?? 0) + 1;

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];

    const exitEndpoint = exitName === "direct" ? undefined : policy.exits[exitName];
    const reqOpts: http.RequestOptions = exitEndpoint
      ? {
          hostname: exitEndpoint.host,
          port: exitEndpoint.port,
          path: `http://${hostname}:${mapped.targetPort}${parsed.pathname}${parsed.search}`,
          method: req.method,
          headers,
          agent: httpAgent,
        }
      : {
          hostname: mapped.targetHost,
          port: mapped.targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: req.method,
          headers,
          agent: httpAgent,
        };

    const up = http.request(reqOpts, (upRes) => {
      res.writeHead(upRes.statusCode ?? 200, upRes.headers);
      upRes.on("data", (chunk: Buffer) => {
        responseBytesByExit[exitName] = (responseBytesByExit[exitName] ?? 0) + chunk.byteLength;
      });
      upRes.pipe(res);
    });
    up.on("socket", (sock) => trackUpstreamSocket(sock));
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "x-belljar-error": "upstream_error" });
      res.end("upstream_error");
    });
    res.on("close", () => {
      if (!res.writableEnded) up.destroy();
    });
    req.pipe(up);
  });

  server.on("connection", (sock) => {
    clientSockets.add(sock);
    sock.once("close", () => clientSockets.delete(sock));
  });

  server.on("connect", (req, clientSocket, head) => {
    const rawTarget = req.url ?? "";
    const lastColon = rawTarget.lastIndexOf(":");
    const hostname = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).toLowerCase();
    const mapped = policy.allowedHosts[hostname];
    if (mapped?.targetHost !== "127.0.0.1") {
      blockedRequests += 1;
      deniedHosts.add(hostname || "unknown");
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const exitName = matchExit(hostname, policy.rules);
    allowedRequests += 1;
    requestsByExit[exitName] = (requestsByExit[exitName] ?? 0) + 1;

    const upstream = net.connect(mapped.targetPort, mapped.targetHost, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    trackUpstreamSocket(upstream);
    upstream.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on("error", () => {
      if (!upstream.destroyed) upstream.destroy();
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;

  return {
    sessionId,
    port,
    rotateHost(hostPattern: string, nextExit: "direct" | "exit-a" | "exit-b"): number {
      let replaced = false;
      for (let i = 0; i < policy.rules.length; i++) {
        if (policy.rules[i]?.hostPattern === hostPattern) {
          policy.rules[i] = { hostPattern, exit: nextExit };
          replaced = true;
          break;
        }
      }
      if (!replaced) {
        policy.rules.unshift({ hostPattern, exit: nextExit });
      }
      // Cut all existing upstream & idle client keep-alive sockets BEFORE acknowledging rotation (I6).
      let cut = 0;
      for (const s of upstreamSockets) {
        s.destroy();
        cut += 1;
      }
      upstreamSockets.clear();
      httpAgent.destroy();
      httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
      server.closeIdleConnections?.();
      rotationCuts += cut;
      return cut;
    },
    getMetrics(): SessionRelayMetrics {
      return {
        sessionId,
        listenPort: port,
        allowedRequests,
        blockedRequests,
        deniedHosts: [...deniedHosts],
        requestsByExit: { ...requestsByExit },
        responseBytesByExit: { ...responseBytesByExit },
        activeSockets: clientSockets.size + upstreamSockets.size,
        rotationCuts,
      };
    },
    resetMetrics(): void {
      allowedRequests = 0;
      blockedRequests = 0;
      rotationCuts = 0;
      deniedHosts.clear();
      for (const k of Object.keys(requestsByExit)) requestsByExit[k] = 0;
      for (const k of Object.keys(responseBytesByExit)) responseBytesByExit[k] = 0;
    },
    async close(): Promise<void> {
      for (const s of upstreamSockets) s.destroy();
      for (const s of clientSockets) s.destroy();
      upstreamSockets.clear();
      clientSockets.clear();
      httpAgent.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Standalone off-loop relay daemon entrypoint when executed directly.
if (import.meta.main) {
  const sessions = new Map<string, SessionRelayInstance>();

  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  const admin = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "POST" && url.pathname === "/sessions") {
        const body = await readJson(req);
        const sessionId = String(body.sessionId ?? `s-${sessions.size + 1}`);
        const policy = body.policy as RelayPolicy;
        const inst = await createSessionRelay(sessionId, policy);
        sessions.set(sessionId, inst);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sessionId, port: inst.port, pid: process.pid }));
        return;
      }

      const rotateMatch = /^\/sessions\/([^/]+)\/rotate$/.exec(url.pathname);
      if (req.method === "POST" && rotateMatch) {
        const inst = sessions.get(rotateMatch[1] ?? "");
        if (!inst) {
          res.writeHead(404);
          res.end("not_found");
          return;
        }
        const body = await readJson(req);
        const cut = inst.rotateHost(String(body.hostPattern), body.exit as "direct" | "exit-a" | "exit-b");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, cut }));
        return;
      }

      const resetMatch = /^\/sessions\/([^/]+)\/reset$/.exec(url.pathname);
      if (req.method === "POST" && resetMatch) {
        const inst = sessions.get(resetMatch[1] ?? "");
        if (!inst) {
          res.writeHead(404);
          res.end("not_found");
          return;
        }
        inst.resetMetrics();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const metricsMatch = /^\/sessions\/([^/]+)\/metrics$/.exec(url.pathname);
      if (req.method === "GET" && metricsMatch) {
        const inst = sessions.get(metricsMatch[1] ?? "");
        if (!inst) {
          res.writeHead(404);
          res.end("not_found");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ ...inst.getMetrics(), pid: process.pid, rssBytes: process.memoryUsage().rss }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            pid: process.pid,
            sessions: sessions.size,
            rssBytes: process.memoryUsage().rss,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end("not_found");
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });

  admin.listen(0, "127.0.0.1", () => {
    const port = (admin.address() as net.AddressInfo).port;
    process.stdout.write(`READY ${port} ${process.pid}\n`);
  });

  const shutdown = async (): Promise<void> => {
    for (const inst of sessions.values()) await inst.close();
    admin.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
