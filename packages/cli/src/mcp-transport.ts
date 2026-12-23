// SPDX-License-Identifier: Apache-2.0
// How MCP clients reach the server: lines on stdin and stdout, or HTTP on this machine.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { constantTimeEqualUtf8, isPlainObject, messageOf, readCapped, WIRE_LIMITS } from "@belljar/contracts";
import { isLoopbackName } from "./allow.ts";

import type { McpServer, Reply } from "./mcp-server.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CLIENTS = 1_024;
/** A client may wait as long as a session lasts before it calls again, for a review say. */
const IDLE_MS = WIRE_LIMITS.MAX_REVIEWED_SESSION_MS;
/** How long an unused one keeps its place when a new client needs it. */
const CROWDED_IDLE_MS = WIRE_LIMITS.SESSION_IDLE_MS;
const CLIENT_ID = /^[\x21-\x7e]{1,128}$/;

export const log = (line: string) => void process.stderr.write(`[belljar mcp] ${line}\n`);
const refusal = (code: number, message: string): Reply => ({
  jsonrpc: "2.0",
  id: null,
  error: { code, message },
});

function parse(json: string): { readonly message: unknown } | undefined {
  try {
    return { message: JSON.parse(json) };
  } catch {
    return undefined;
  }
}

export async function serveStdio(server: McpServer, stop: Promise<void>): Promise<void> {
  // Whatever else is printed would break the protocol.
  console.log = console.info = console.debug = console.error;
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const running = new Set<Promise<void>>();
  const answer = async (line: string) => {
    const parsed = parse(line);
    const reply = parsed ? await server.handle(parsed.message) : refusal(-32700, "Parse error");
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
  };
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const work = answer(line)
      .catch((error: unknown) => log(`request failed: ${messageOf(error)}`))
      .finally(() => running.delete(work));
    running.add(work);
  });
  await Promise.race([once(lines, "close"), stop]);
  lines.close();
  await Promise.all(running);
}

export interface HttpOptions {
  readonly host: string;
  readonly port: number;
  readonly token: string | null;
  /** Names it may be called by, besides `host` and those of this machine. */
  readonly allowedHosts: readonly string[];
  readonly onListening?: (port: number) => void;
}

/** Clients are told apart by an id each gets with its first request, so none can cancel another's work. */
export async function serveHttp(
  server: McpServer,
  { host, port, token, allowedHosts, onListening }: HttpOptions,
  stop: Promise<void>,
): Promise<void> {
  const clients = new Map<string, { active: number; lastUsedMs: number }>();
  const bare = (name: string) => name.replace(/^\[|\]$/g, "").toLowerCase();
  const names = new Set([host, ...allowedHosts].map(bare));
  /** A page that has its own name lead here must not get in. */
  const isKnown = (url: string) => {
    const { hostname = "" } = URL.parse(url) ?? {};
    return hostname !== "" && (isLoopbackName(hostname) || names.has(bare(hostname)));
  };
  const forget = (id: string) => {
    if (clients.delete(id)) server.forget(id);
  };
  const clientOf = (id: string, idleMs: number = IDLE_MS) => {
    const client = clients.get(id);
    const isIdle = client && !client.active && Date.now() - client.lastUsedMs >= idleMs;
    if (isIdle) forget(id);
    return isIdle ? undefined : client;
  };
  const refuse = (status: number, message: string, headers: Record<string, string> = {}, code = -32000) =>
    Response.json(refusal(code, message), { status, headers });

  const answer = async (req: Request): Promise<Response> => {
    const { headers, method } = req;
    const origin = headers.get("origin");
    if (new URL(req.url).pathname !== "/mcp") return refuse(404, "Not found");
    if (!isKnown(`http://${headers.get("host")}`)) return refuse(403, "Host not allowed");
    if (origin !== null && !isKnown(origin)) return refuse(403, "Origin not allowed");
    if (token !== null && !constantTimeEqualUtf8(headers.get("authorization") ?? "", `Bearer ${token}`))
      return refuse(401, "Unauthorized", { "www-authenticate": "Bearer" });
    if (method !== "POST" && method !== "DELETE")
      return refuse(405, "Only POST and DELETE are supported", { allow: "POST, DELETE" });
    const given = headers.get("mcp-session-id");
    if (given !== null && !CLIENT_ID.test(given)) return refuse(400, "Invalid Mcp-Session-Id");
    if (method === "DELETE") {
      if (given === null) return refuse(400, "Missing Mcp-Session-Id");
      if (!clientOf(given)) return refuse(404, "Unknown MCP session");
      forget(given);
      return new Response(null, { status: 204 });
    }
    const body = await readCapped(req, MAX_BODY_BYTES);
    if (!body) return refuse(413, "Request body exceeds 1 MiB");
    const parsed = parse(body.toString());
    if (!parsed) return refuse(400, "Parse error", {}, -32700);
    const { message } = parsed;
    // Only now: the client may have left while its request was still arriving.
    const client = given === null ? undefined : clientOf(given);
    if (given !== null && !client) return refuse(404, "Unknown MCP session");
    const methodOf = (one: unknown) => (isPlainObject(one) ? one.method : undefined);
    const isFirst = methodOf(message) === "initialize";
    if (Array.isArray(message) && message.some((one) => methodOf(one) === "initialize"))
      return refuse(400, "Initialize must be a single request");
    if (isFirst && client) return refuse(400, "Invalid initialize request", {}, -32600);
    if (!client && !["initialize", "ping", "notifications/initialized"].includes(String(methodOf(message))))
      return refuse(400, "Missing Mcp-Session-Id");
    const id = given ?? randomUUID();
    if (client) client.active++;
    try {
      const reply = await server.handle(message, id);
      const issued: Record<string, string> = {};
      if (isFirst) {
        if (!reply || Array.isArray(reply) || "error" in reply) return Response.json(reply, { status: 400 });
        if (clients.size >= MAX_CLIENTS) for (const known of clients.keys()) clientOf(known, CROWDED_IDLE_MS);
        if (clients.size >= MAX_CLIENTS) return refuse(503, "MCP session limit reached");
        clients.set(id, { active: 0, lastUsedMs: Date.now() });
        issued["mcp-session-id"] = id;
      }
      if (!reply) return new Response(null, { status: 202 });
      return Response.json(reply, {
        headers: { ...issued, "mcp-tools-revision": `${server.toolsRevision}` },
      });
    } finally {
      if (client) {
        client.active--;
        client.lastUsedMs = Date.now();
      }
    }
  };

  const listener = Bun.serve({
    hostname: host,
    port,
    // A tool may take as long as it wants.
    idleTimeout: 0,
    fetch: answer,
    error(error) {
      log(`HTTP request failed: ${messageOf(error)}`);
      return refuse(500, "Internal error");
    },
  });
  log(`listening on ${listener.url.origin}/mcp${token ? " (bearer auth required)" : ""}`);
  onListening?.(listener.port ?? port);
  await stop;
  await Promise.all([listener.stop(true), server.close()]);
}
