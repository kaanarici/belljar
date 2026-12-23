// SPDX-License-Identifier: Apache-2.0
// Belljar as an MCP server: answers one JSON-RPC message after the other, however they arrive.
import { isPlainObject, WIRE_LIMITS } from "@belljar/contracts";
import type { ModelPort } from "@belljar/sdk";
import { fileTools, OutputDir } from "./mcp-files.ts";
import { modelTools } from "./mcp-model.ts";
import { fetchTool, pageTools } from "./mcp-page-tools.ts";
import { secretTool } from "./mcp-secrets.ts";
import { DEFAULT_TTL_MS, McpSessions, type SessionLimits } from "./mcp-sessions.ts";
import { SiteTools } from "./mcp-site-tools.ts";
import { briefly, failure, type Tool } from "./mcp-tool.ts";
import type { Env } from "./model-costs.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const KNOWN_VERSIONS = [MCP_PROTOCOL_VERSION, "2024-11-05"];

type Id = string | number | null;
export type Reply = { readonly jsonrpc: "2.0"; readonly id: Id } & (
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } }
);
const TOOLS_CHANGED = { jsonrpc: "2.0", method: "notifications/tools/list_changed" } as const;

export interface McpServerOptions extends SessionLimits {
  /** `createBrowser` opens browsers on a daemon or router. */
  readonly isRemote?: boolean;
  /** Lets `browser_act` run JavaScript. */
  readonly allowEval?: boolean;
  /** For the tools that take plain words. Without it they are not there. */
  readonly model?: ModelPort;
  /** Where the prices of the model are (default: `process.env`). */
  readonly env?: Env;
  /** The only folder files are written to (default: a private one). */
  readonly outputDir?: string;
  readonly onNotification?: (notification: typeof TOOLS_CHANGED) => void;
}

/** Answers with an error of the protocol, where the tool itself was never reached. */
class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class McpServer {
  toolsRevision = 0;
  readonly #sessions: McpSessions;
  readonly #tools: readonly Tool[];
  /** By client and request, so that none can cancel what another asked for. */
  readonly #running = new Map<string, AbortController>();

  constructor(private readonly options: McpServerOptions = {}) {
    const {
      allowCeiling: ceiling = [],
      allowEval = false,
      isRemote = false,
      model,
      env = process.env,
    } = options;
    const sessions = new McpSessions(options, () => {
      this.toolsRevision += 1;
      options.onNotification?.(TOOLS_CHANGED);
    });
    this.#sessions = sessions;
    this.#tools = [
      ...pageTools(sessions, { ceiling, allowEval }),
      ...fileTools(sessions, new OutputDir(options.outputDir)),
      secretTool(sessions),
      fetchTool(sessions, ceiling, isRemote),
      ...(model ? modelTools(sessions, model, env) : []),
    ];
  }

  get activeSessionCount(): number {
    return this.#sessions.size;
  }
  get toolNames(): string[] {
    return this.#tools.map(({ name }) => name);
  }

  /** `client` tells those apart that share the server. */
  async handle(message: unknown, client = ""): Promise<Reply | Reply[] | null> {
    if (!Array.isArray(message)) return this.#handleOne(message, client);
    if (!message.length) return this.#handleOne(undefined, client);
    const replies = await Promise.all(message.map((one) => this.#handleOne(one, client)));
    const some = replies.filter((reply) => reply !== null);
    return some.length ? some : null;
  }

  async #handleOne(message: unknown, client: string): Promise<Reply | null> {
    const { jsonrpc, id, method, params, ...rest } = isPlainObject(message) ? message : {};
    const known: Id = typeof id === "string" || typeof id === "number" ? id : null;
    const key = (request: unknown) => JSON.stringify([client, request]);
    const given = isPlainObject(params) ? params : {};
    // An answer to something, though nothing was asked.
    if (method === undefined && ("result" in rest || "error" in rest)) return null;
    if (id === undefined && jsonrpc === "2.0" && typeof method === "string") {
      if (method === "notifications/cancelled")
        this.#running.get(key(given.requestId))?.abort(String(given.reason ?? "cancelled_by_client"));
      return null;
    }
    try {
      if (jsonrpc !== "2.0" || typeof method !== "string" || known === null)
        throw new RpcError(-32600, "Invalid Request");
      if (this.#running.has(key(id))) throw new RpcError(-32600, "Request ID already in use");
      const controller = new AbortController();
      this.#running.set(key(id), controller);
      try {
        const result = await this.#answer(method, given, controller.signal);
        return { jsonrpc: "2.0", id: known, result };
      } finally {
        this.#running.delete(key(id));
      }
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return { jsonrpc: "2.0", id: known, error: { code: error.code, message: error.message } };
    }
  }

  async #answer(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const { onNotification, allowCeiling } = this.options;
    switch (method) {
      case "ping":
        return {};
      case "initialize": {
        const allow = allowCeiling?.length ? "allow defaults to the operator ceiling" : "allow-list required";
        const version = KNOWN_VERSIONS.find((known) => known === params.protocolVersion);
        return {
          protocolVersion: version ?? MCP_PROTOCOL_VERSION,
          capabilities: { tools: onNotification ? { listChanged: true } : {} },
          serverInfo: { name: "belljar", version: "0.1.0" },
          instructions: `browser_open starts a session (${allow}). browser_snapshot reads its page; search and interactive keep that short. browser_act takes steps by @eN ref or by name and tells what changed. Never type a password: browser_fill_secret knows it by name. Sessions end after ${DEFAULT_TTL_MS / 60_000} minutes unless ttlMs says otherwise, after ${WIRE_LIMITS.SESSION_IDLE_MS / 60_000} without use, or with browser_close.`,
        };
      }
      case "tools/list":
        return {
          tools: [...this.#tools, ...this.#sessions.siteTools].map(({ call: _, inputSchema, ...tool }) => ({
            ...tool,
            inputSchema: briefly(inputSchema),
          })),
        };
      case "tools/call":
        return this.#call(String(params.name), params.arguments, signal);
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  async #call(name: string, args: unknown, signal: AbortSignal) {
    const owner = SiteTools.sessionOf(name);
    const session = this.#sessions.all.find(({ id }) => id === owner);
    const tool = [...this.#tools, ...(session?.site.tools ?? [])].find((one) => one.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
    try {
      if (session) await this.#sessions.find(session.id);
      return await tool.call(args, signal);
    } catch (error) {
      return failure(error);
    }
  }

  /** Stops what a client that has left asked for. */
  forget(client: string, reason = "session_closed"): void {
    for (const [key, controller] of this.#running)
      if (JSON.parse(key)[0] === client) controller.abort(reason);
  }
  async close(): Promise<void> {
    for (const controller of this.#running.values()) controller.abort("shutting_down");
    await this.#sessions.shutdown();
  }
}
export const createMcpHandler = (options?: McpServerOptions) => new McpServer(options);
