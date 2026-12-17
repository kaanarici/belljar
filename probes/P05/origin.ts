// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";

export type TrafficClass = "page" | "worker" | "service_worker" | "websocket" | "extension" | "prefetch";

export interface OriginHit {
  readonly ts: number;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly exitLabel: string;
  readonly trafficClass?: TrafficClass;
  readonly reqId?: string;
  readonly secPurpose?: string;
  readonly responseBytes: number;
}

export interface ExitLedger {
  readonly label: string;
  readonly port: number;
  requests: number;
  responseBodyBytes: number;
  activeConnections: number;
  peakConnections: number;
  reset(): void;
  close(): Promise<void>;
}

export interface OriginServer {
  readonly port: number;
  readonly hits: OriginHit[];
  readonly flowSteps: number[];
  readonly bytesByExit: Map<string, number>;
  readonly hitsByClass: Map<TrafficClass, Set<string>>;
  reset(): void;
  close(): Promise<void>;
}

const VALID_CLASSES = new Set<string>([
  "page",
  "worker",
  "service_worker",
  "websocket",
  "extension",
  "prefetch",
]);

function parseClassAndId(pathname: string): { trafficClass?: TrafficClass; reqId?: string } {
  const m = /^\/(?:class|ws)\/([^/]+)\/([^/?]+)/.exec(pathname);
  if (!m) return {};
  const cls = m[1] ?? "";
  const reqId = m[2] ?? "";
  if (VALID_CLASSES.has(cls)) {
    return { trafficClass: cls as TrafficClass, reqId };
  }
  return {};
}

const BULK_CHUNK = Buffer.alloc(64 * 1024, 0x61); // 64 KiB deterministic payload chunk

const PAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>P05 Fixture</title></head>
<body>
  <h1 id="status">ready</h1>
  <div id="flow">
    <form id="flow-form">
      <input id="step-input" name="step" value="0" />
      <button id="step-btn" type="submit">Submit Step</button>
    </form>
    <div id="flow-count">0</div>
  </div>
  <script>
    const form = document.getElementById("flow-form");
    const input = document.getElementById("step-input");
    const countEl = document.getElementById("flow-count");
    let done = 0;
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const step = Number(input.value);
      const r = await fetch("/flow/step/" + step, { method: "POST", cache: "no-store" });
      if (r.ok) {
        done += 1;
        countEl.textContent = String(done);
        input.value = String(step + 1);
      }
    });
  </script>
</body>
</html>`;

const WORKER_JS = `
self.onmessage = async (e) => {
  const { id, url } = e.data;
  try {
    const r = await fetch(url, { cache: "no-store" });
    const txt = await r.text();
    self.postMessage({ id, ok: r.ok, status: r.status, len: txt.length });
  } catch (err) {
    self.postMessage({ id, ok: false, status: 0, error: String(err) });
  }
};
`;

const SW_JS = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", async (e) => {
  const { id, url } = e.data;
  try {
    const r = await fetch(url, { cache: "no-store" });
    const txt = await r.text();
    e.ports[0].postMessage({ id, ok: r.ok, status: r.status, len: txt.length });
  } catch (err) {
    e.ports[0].postMessage({ id, ok: false, status: 0, error: String(err) });
  }
});
`;

function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = payload.length;
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

export async function startOriginServer(): Promise<OriginServer> {
  const hits: OriginHit[] = [];
  const flowSteps: number[] = [];
  const bytesByExit = new Map<string, number>();
  const hitsByClass = new Map<TrafficClass, Set<string>>();
  const sockets = new Set<net.Socket>();

  const recordHit = (hit: OriginHit): void => {
    hits.push(hit);
    bytesByExit.set(hit.exitLabel, (bytesByExit.get(hit.exitLabel) ?? 0) + hit.responseBytes);
    if (hit.trafficClass && hit.reqId) {
      let set = hitsByClass.get(hit.trafficClass);
      if (!set) {
        set = new Set<string>();
        hitsByClass.set(hit.trafficClass, set);
      }
      set.add(hit.reqId);
    }
  };

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsed.pathname;
    const host = req.headers.host ?? "";
    const exitLabel = String(req.headers["x-exit-label"] ?? "direct");
    const secPurpose = String(req.headers["sec-purpose"] ?? req.headers.purpose ?? "");
    const { trafficClass, reqId } = parseClassAndId(pathname);

    if (pathname === "/page") {
      const body = Buffer.from(PAGE_HTML, "utf8");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(body.byteLength),
        "cache-control": "no-store",
      });
      res.end(body);
      recordHit({
        ts: Date.now(),
        method: req.method ?? "GET",
        host,
        path: pathname,
        exitLabel,
        responseBytes: body.byteLength,
      });
      return;
    }

    if (pathname === "/worker.js") {
      const body = Buffer.from(WORKER_JS, "utf8");
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "content-length": String(body.byteLength),
        "cache-control": "no-store",
      });
      res.end(body);
      recordHit({
        ts: Date.now(),
        method: req.method ?? "GET",
        host,
        path: pathname,
        exitLabel,
        responseBytes: body.byteLength,
      });
      return;
    }

    if (pathname === "/sw.js") {
      const body = Buffer.from(SW_JS, "utf8");
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "content-length": String(body.byteLength),
        "cache-control": "no-store",
      });
      res.end(body);
      recordHit({
        ts: Date.now(),
        method: req.method ?? "GET",
        host,
        path: pathname,
        exitLabel,
        responseBytes: body.byteLength,
      });
      return;
    }

    if (pathname.startsWith("/flow/step/")) {
      const stepNum = Number.parseInt(pathname.slice("/flow/step/".length), 10);
      if (Number.isFinite(stepNum)) flowSteps.push(stepNum);
      const body = Buffer.from(JSON.stringify({ ok: true, step: stepNum }), "utf8");
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(body.byteLength),
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(body);
      recordHit({
        ts: Date.now(),
        method: req.method ?? "POST",
        host,
        path: pathname,
        exitLabel,
        responseBytes: body.byteLength,
      });
      return;
    }

    if (pathname.startsWith("/bulk/")) {
      const targetBytes = Math.min(
        64 * 1024 * 1024,
        Math.max(1024, Number.parseInt(parsed.searchParams.get("bytes") ?? "1048576", 10) || 1048576),
      );
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(targetBytes),
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      let remaining = targetBytes;
      let sent = 0;
      const writeMore = (): void => {
        while (remaining > 0) {
          if (res.destroyed) return;
          const chunk = remaining >= BULK_CHUNK.byteLength ? BULK_CHUNK : BULK_CHUNK.subarray(0, remaining);
          remaining -= chunk.byteLength;
          sent += chunk.byteLength;
          const ok = res.write(chunk);
          if (!ok) {
            res.once("drain", writeMore);
            return;
          }
        }
        res.end();
        recordHit({
          ts: Date.now(),
          method: req.method ?? "GET",
          host,
          path: pathname,
          exitLabel,
          responseBytes: sent,
        });
      };
      writeMore();
      return;
    }

    if (pathname.startsWith("/route/")) {
      const size = Math.max(
        16,
        Math.min(65536, Number.parseInt(parsed.searchParams.get("bytes") ?? "256", 10) || 256),
      );
      const prefix = `${exitLabel}:${pathname}:`;
      const body = Buffer.from(prefix.padEnd(size, "x").slice(0, size), "utf8");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(body.byteLength),
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(body);
      recordHit({
        ts: Date.now(),
        method: req.method ?? "GET",
        host,
        path: pathname,
        exitLabel,
        responseBytes: body.byteLength,
      });
      return;
    }

    const body = Buffer.from(`OK:${trafficClass ?? "other"}:${reqId ?? pathname}`, "utf8");
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(body.byteLength),
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    res.end(body);
    recordHit({
      ts: Date.now(),
      method: req.method ?? "GET",
      host,
      path: pathname,
      exitLabel,
      ...(trafficClass ? { trafficClass } : {}),
      ...(reqId ? { reqId } : {}),
      ...(secPurpose ? { secPurpose } : {}),
      responseBytes: body.byteLength,
    });
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
  });

  server.on("upgrade", (req, socket) => {
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsed.pathname;
    const host = req.headers.host ?? "";
    const exitLabel = String(req.headers["x-exit-label"] ?? "direct");
    const { trafficClass, reqId } = parseClassAndId(pathname);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const ack = `ok:${reqId ?? pathname}`;
    socket.write(encodeServerTextFrame(ack));
    recordHit({
      ts: Date.now(),
      method: "WS",
      host,
      path: pathname,
      exitLabel,
      trafficClass: trafficClass ?? "websocket",
      ...(reqId ? { reqId } : {}),
      responseBytes: Buffer.byteLength(ack, "utf8"),
    });
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.end();
    }, 30);
    timer.unref?.();
    socket.once("close", () => clearTimeout(timer));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    hits,
    flowSteps,
    bytesByExit,
    hitsByClass,
    reset() {
      hits.length = 0;
      flowSteps.length = 0;
      bytesByExit.clear();
      hitsByClass.clear();
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Independent upstream HTTP exit proxy that stamps `x-exit-label` on forwarded requests
 * and tracks exact upstream response body bytes independently of the relay.
 */
export async function startUpstreamExitProxy(label: string, originPort: number): Promise<ExitLedger> {
  const sockets = new Set<net.Socket>();
  const ledger: ExitLedger = {
    label,
    port: 0,
    requests: 0,
    responseBodyBytes: 0,
    activeConnections: 0,
    peakConnections: 0,
    reset() {
      ledger.requests = 0;
      ledger.responseBodyBytes = 0;
      ledger.peakConnections = ledger.activeConnections;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = http.createServer((req, res) => {
    const targetUrl = new URL(req.url ?? "/", `http://127.0.0.1:${originPort}`);
    ledger.requests += 1;
    const headers: http.OutgoingHttpHeaders = {
      ...req.headers,
      "x-exit-label": label,
    };
    delete headers["proxy-connection"];
    const up = http.request(
      {
        hostname: "127.0.0.1",
        port: originPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, upRes.headers);
        upRes.on("data", (chunk: Buffer) => {
          ledger.responseBodyBytes += chunk.byteLength;
        });
        upRes.pipe(res);
      },
    );
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("upstream_error");
    });
    req.pipe(up);
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    ledger.activeConnections += 1;
    if (ledger.activeConnections > ledger.peakConnections) {
      ledger.peakConnections = ledger.activeConnections;
    }
    sock.once("close", () => {
      sockets.delete(sock);
      ledger.activeConnections -= 1;
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  (ledger as { port: number }).port = (server.address() as net.AddressInfo).port;
  return ledger;
}

// Standalone fixture process mode so bulk origin streaming never shares an event loop with the CDP probe.
if (import.meta.main) {
  const allowedOrigin = await startOriginServer();
  const blockedOrigin = await startOriginServer();
  const exitA = await startUpstreamExitProxy("exit-a", allowedOrigin.port);
  const exitB = await startUpstreamExitProxy("exit-b", allowedOrigin.port);

  const snapshotOrigin = (srv: OriginServer) => ({
    port: srv.port,
    hits: srv.hits,
    flowSteps: srv.flowSteps,
    bytesByExit: Object.fromEntries(srv.bytesByExit.entries()),
    hitsByClass: Object.fromEntries([...srv.hitsByClass.entries()].map(([k, set]) => [k, set.size])),
  });

  const admin = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/reset") {
      allowedOrigin.reset();
      blockedOrigin.reset();
      exitA.reset();
      exitB.reset();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/ledger") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          allowed: snapshotOrigin(allowedOrigin),
          blocked: snapshotOrigin(blockedOrigin),
          exitA: {
            port: exitA.port,
            requests: exitA.requests,
            responseBodyBytes: exitA.responseBodyBytes,
            activeConnections: exitA.activeConnections,
          },
          exitB: {
            port: exitB.port,
            requests: exitB.requests,
            responseBodyBytes: exitB.responseBodyBytes,
            activeConnections: exitB.activeConnections,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("not_found");
  });

  admin.listen(0, "127.0.0.1", () => {
    const adminPort = (admin.address() as net.AddressInfo).port;
    process.stdout.write(
      `READY ${JSON.stringify({
        adminPort,
        allowedPort: allowedOrigin.port,
        blockedPort: blockedOrigin.port,
        exitAPort: exitA.port,
        exitBPort: exitB.port,
        pid: process.pid,
      })}\n`,
    );
  });

  const shutdown = async (): Promise<void> => {
    admin.close();
    await exitA.close();
    await exitB.close();
    await allowedOrigin.close();
    await blockedOrigin.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
