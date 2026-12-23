// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { WIRE_LIMITS } from "@belljar/contracts";
import { isLoopbackHostname } from "./allow.ts";
import type { JsonRpcId, JsonRpcResponse, McpHandler } from "./mcp-registry.ts";
import { errorMessage, isRecord } from "./mcp-tools.ts";

const MAX_HTTP_BODY_BYTES = 1024 * 1024;
export const DEFAULT_HTTP_PORT = 8795;

export type JsonRpcErrorShape = { code: number; message: string };
export const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  result,
});
export const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
const parseJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};
export const log = (line: string): void => {
  process.stderr.write(`[belljar mcp] ${line}\n`);
};

export async function serveStdio(handler: McpHandler, stop: Promise<void>): Promise<void> {
  // stdout carries JSON-RPC only; route stray console output to stderr.
  console.log = console.info = console.debug = console.error;
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const inflight = new Set<Promise<void>>();
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    const parsed = parseJson(line);
    const task = (
      parsed.ok ? handler.handle(parsed.value) : Promise.resolve(rpcError(null, -32700, "Parse error"))
    )
      .then((reply) => {
        if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
      })
      .catch((error: unknown) => log(`request failed: ${errorMessage(error)}`))
      .finally(() => inflight.delete(task));
    inflight.add(task);
  });
  await Promise.race([once(rl, "close"), stop]);
  rl.close();
  await Promise.allSettled([...inflight]);
}

type HttpServeOptions = {
  host: string;
  port: number;
  token: string | null;
  allowedHosts: readonly string[];
  onListening?: (port: number) => void;
};
function sameToken(header: string | undefined, token: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const hash = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(hash(presented), hash(token)) && presented.length > 0;
}

const stripBrackets = (host: string): string => host.replace(/^\[|\]$/g, "").toLowerCase();
const urlHostname = (raw: string): string | null => {
  const host = URL.parse(raw)?.hostname;
  return host ? stripBrackets(host) : null;
};

const SESSION_ID_RE = /^[\x21-\x7e]{1,128}$/;
const MAX_HTTP_SESSIONS = 1024;
/** A client may wait as long as a browser session lasts, for a review say, before it calls again. */
const MAX_IDLE_MS = WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;
/** How long an unused one is kept when a new client needs its place. */
const CROWDED_IDLE_MS = WIRE_LIMITS.SESSION_IDLE_MS;

function httpSessions(handler: McpHandler) {
  const sessions = new Map<string, { active: number; lastUsed: number }>();
  function close(id: string) {
    if (sessions.delete(id)) handler.closeScope(id);
  }
  function get(id: string, idleMs: number = MAX_IDLE_MS) {
    const session = sessions.get(id);
    if (session && !session.active && Date.now() - session.lastUsed >= idleMs) {
      close(id);
      return undefined;
    }
    return session;
  }
  function issue(id: string) {
    if (sessions.size >= MAX_HTTP_SESSIONS) {
      for (const key of sessions.keys()) get(key, CROWDED_IDLE_MS);
      if (sessions.size >= MAX_HTTP_SESSIONS) return false;
    }
    sessions.set(id, { active: 0, lastUsed: Date.now() });
    return true;
  }
  return { get, issue, close, clear: () => sessions.clear() };
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > MAX_HTTP_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...extra });
  res.end(JSON.stringify(body));
}

export async function serveHttp(
  handler: McpHandler,
  opts: HttpServeOptions,
  stop: Promise<void>,
): Promise<void> {
  const sessions = httpSessions(handler);
  let closing = false;
  const allowed = new Set([opts.host, ...opts.allowedHosts].map(stripBrackets));
  const hostAllowed = (h: string | null): boolean => h !== null && (isLoopbackHostname(h) || allowed.has(h));
  const httpError = (
    res: ServerResponse,
    status: number,
    message: string,
    extra: Record<string, string> = {},
  ) => sendJson(res, status, rpcError(null, -32000, message), extra);

  const onRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (URL.parse(req.url ?? "/", "http://localhost")?.pathname !== "/mcp")
      return httpError(res, 404, "Not found");
    if (!hostAllowed(urlHostname(`http://${req.headers.host ?? ""}`)))
      return httpError(res, 403, "Host not allowed");
    if (req.headers.origin !== undefined && !hostAllowed(urlHostname(req.headers.origin)))
      return httpError(res, 403, "Origin not allowed");
    if (opts.token !== null && !sameToken(req.headers.authorization, opts.token))
      return httpError(res, 401, "Unauthorized", { "www-authenticate": "Bearer" });
    if (req.method !== "POST" && req.method !== "DELETE")
      return httpError(res, 405, "Only POST and DELETE are supported", { allow: "POST, DELETE" });
    const id = req.headers["mcp-session-id"];
    if (id !== undefined && (typeof id !== "string" || !SESSION_ID_RE.test(id)))
      return httpError(res, 400, "Invalid Mcp-Session-Id");
    if (req.method === "DELETE") {
      if (!id) return httpError(res, 400, "Missing Mcp-Session-Id");
      if (!sessions.get(id)) return httpError(res, 404, "Unknown MCP session");
      sessions.close(id);
      res.writeHead(204).end();
      return;
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_HTTP_BODY_BYTES)
      return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    const body = await readBody(req);
    if (body === null) return httpError(res, 413, "Request body exceeds 1 MiB", { connection: "close" });
    const parsed = parseJson(body);
    if (!parsed.ok) return sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    // Validate after reading the body: DELETE may have run while this POST was streaming.
    if (closing) return httpError(res, 503, "Server shutting down");
    const session = id ? sessions.get(id) : undefined;
    if (id && !session) return httpError(res, 404, "Unknown MCP session");
    const msg = parsed.value;
    const initializing = isRecord(msg) && msg.method === "initialize";
    if (initializing) {
      if (
        id ||
        msg.jsonrpc !== "2.0" ||
        !(typeof msg.id === "string" || typeof msg.id === "number") ||
        (msg.params !== undefined && !isRecord(msg.params))
      )
        return sendJson(res, 400, rpcError(null, -32600, "Invalid initialize request"));
    } else if (Array.isArray(msg) && msg.some((m) => isRecord(m) && m.method === "initialize")) {
      return httpError(res, 400, "Initialize must be a single request");
    } else if (
      !id &&
      !(isRecord(msg) && (msg.method === "ping" || msg.method === "notifications/initialized"))
    ) {
      return httpError(res, 400, "Missing Mcp-Session-Id");
    }
    const scope = id ?? randomUUID();
    if (session) session.active++;
    try {
      const reply = await handler.handle(msg, scope);
      if (closing) return;
      if (initializing && reply && !Array.isArray(reply) && "result" in reply && reply.id === msg.id) {
        if (!sessions.issue(scope)) return httpError(res, 503, "MCP session limit reached");
        res.setHeader("Mcp-Session-Id", scope);
      }
      if (reply === null) res.writeHead(202).end();
      else sendJson(res, 200, reply, { "mcp-tools-revision": String(handler.toolsRevision) });
    } finally {
      if (session) {
        session.active--;
        session.lastUsed = Date.now();
      }
    }
  };

  const server = createServer((req, res) => {
    onRequest(req, res).catch((error: unknown) => {
      log(`HTTP request failed: ${errorMessage(error)}`);
      if (!res.headersSent) httpError(res, 500, "Internal error");
      else res.end();
    });
  });
  server.listen(opts.port, opts.host);
  await Promise.race([once(server, "listening"), once(server, "error").then(([e]) => Promise.reject(e))]);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  const shownHost = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
  log(`listening on http://${shownHost}:${port}/mcp${opts.token ? " (bearer auth required)" : ""}`);
  opts.onListening?.(port);
  await stop;
  closing = true;
  sessions.clear();
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeAllConnections();
  await Promise.all([closed, handler.close()]);
}
