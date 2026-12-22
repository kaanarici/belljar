import type { RegisterLeaseSecretRequest } from "@belljar/contracts";
import { isPlainObject, readSecretFile } from "@belljar/contracts";
import {
  createBrowser,
  loadSecretManifest,
  type ModelPort,
  modelFromEnv,
  validateRemoteEndpointUrl,
} from "@belljar/sdk";
import { isLoopbackHostname, parseAllowList } from "./allow.ts";
import * as Args from "./args.ts";
import { parseCostBudget } from "./browse-semantic.ts";
import { fetchTool } from "./mcp-fetch.ts";
import { fileTools, outputRoot } from "./mcp-files.ts";
import { inspectAndHandoffTools, openTool, pageTools, sessionListTools } from "./mcp-page-tools.ts";
import * as McpRegistry from "./mcp-registry.ts";
import { secretTools } from "./mcp-secrets-tools.ts";
import { type CancellableToolDef, semanticTools } from "./mcp-semantic.ts";
import * as Tools from "./mcp-tools.ts";
import { traceTools } from "./mcp-trace-tools.ts";
import * as McpTransport from "./mcp-transport.ts";
import { resolveSelfInvocation } from "./self-exec.ts";
import { parseSessionStealthFlags, STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";

export { DEFAULT_MCP_TTL_MS } from "./mcp-registry.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([MCP_PROTOCOL_VERSION, "2024-11-05"]);

export interface McpServerOptions extends McpRegistry.McpHandlerOptions {
  /** Source of `BELLJAR_PRICE_*` model prices for semantic and agent tools (default: process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The only directory browser_download and browser_pdf write into (default: a private temp dir). */
  readonly outputDir?: string;
}

const isCancellable = (tool: Tools.ToolDef): tool is CancellableToolDef => "runCancellable" in tool;
/** In-flight requests are keyed by client scope plus JSON-RPC id, so one client cannot cancel another's. */
const requestKey = (scope: string, id: unknown): string | undefined =>
  typeof id === "string" || typeof id === "number" ? `${scope}\0${typeof id}:${id}` : undefined;

function semanticToolsFor(reg: McpRegistry.SessionRegistry, options: McpServerOptions): Tools.ToolDef[] {
  if (!options.model) return [];
  const env = options.env ?? process.env;
  const priced = parseCostBudget(undefined, undefined, env);
  const pricing = priced.ok ? priced.pricing : undefined;
  return semanticTools(reg, options.model, pricing ? { pricing } : undefined, env);
}

export function createMcpHandler(options: McpServerOptions = {}): McpRegistry.McpHandler {
  const notify = options.onNotification ?? (() => {});
  let toolsRevision = 0;
  const reg = McpRegistry.createSessionRegistry(options, () => {
    toolsRevision += 1;
    notify(McpRegistry.TOOLS_LIST_CHANGED);
  });
  const outRoot = outputRoot(options.outputDir);
  const tools: Tools.ToolDef[] = [
    openTool(reg),
    ...pageTools(reg, options.allowEval === true),
    ...inspectAndHandoffTools(reg, options.allowDynamicMutations === true),
    ...sessionListTools(reg),
    ...fileTools(reg, outRoot),
    ...traceTools(reg, outRoot),
    ...secretTools(reg),
    fetchTool(reg),
    ...semanticToolsFor(reg, options),
  ];
  const toolsByName = new Map(tools.map((t) => [t.name, t]));
  const inflight = new Map<string, AbortController>();

  const callTool = async (
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Tools.ToolResult | McpTransport.JsonRpcErrorShape> => {
    const name = params.name;
    if (typeof name !== "string") return { code: -32602, message: `Unknown tool: ${String(name)}` };
    const ownerId = toolsByName.has(name) ? undefined : Tools.dynamicToolSessionId(name);
    const tool =
      toolsByName.get(name) ??
      (ownerId ? reg.sessions.get(ownerId)?.dynamic.find((t) => t.name === name) : undefined);
    if (!tool) return { code: -32602, message: `Unknown tool: ${name}` };
    if (reg.isClosing) return Tools.errorResult("shutting_down", "MCP server is shutting down");
    try {
      if (ownerId) await reg.liveEntry(ownerId);
      const args = Tools.validateArgs(tool.inputSchema, params.arguments);
      return await (isCancellable(tool) ? tool.runCancellable(args, signal) : tool.run(args));
    } catch (error) {
      return Tools.errorResult(Tools.errorCode(error), Tools.errorMessage(error));
    }
  };

  const handleOne = async (msg: unknown, scope: string): Promise<McpRegistry.JsonRpcResponse | null> => {
    if (!isPlainObject(msg) || msg.jsonrpc !== "2.0")
      return McpTransport.rpcError(null, -32600, "Invalid Request");
    const hasId = "id" in msg;
    const id: McpRegistry.JsonRpcId =
      typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
    if (typeof msg.method !== "string")
      return "result" in msg || "error" in msg ? null : McpTransport.rpcError(id, -32600, "Invalid Request");
    const params = isPlainObject(msg.params) ? msg.params : {};
    if (!hasId) {
      const key = msg.method === "notifications/cancelled" ? requestKey(scope, params.requestId) : undefined;
      if (key !== undefined) inflight.get(key)?.abort(String(params.reason ?? "cancelled_by_client"));
      return null; // notifications: initialized, cancelled, etc.
    }
    const key = requestKey(scope, msg.id);
    if (scope && key === undefined) return McpTransport.rpcError(null, -32600, "Invalid request ID");
    if (key !== undefined && inflight.has(key))
      return McpTransport.rpcError(id, -32600, "Request ID already in use");
    if (msg.method === "ping") return McpTransport.rpcResult(id, {});
    if (msg.method === "initialize") {
      const req = params.protocolVersion;
      return McpTransport.rpcResult(id, {
        protocolVersion:
          typeof req === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(req) ? req : MCP_PROTOCOL_VERSION,
        capabilities: { tools: options.onNotification ? { listChanged: true } : {} },
        serverInfo: { name: "belljar", version: "0.1.0" },
        instructions: `Start with browser_open (${reg.ceiling ? "allow defaults to the operator ceiling" : "allow-list required"}). Use browser_snapshot with search to find @eN refs, then browser_act. Snapshots arrive as a metadata JSON block followed by the raw tree. Sessions expire after ${McpRegistry.DEFAULT_MCP_TTL_MS / 60_000} minutes by default; close them with browser_close.`,
      });
    }
    if (msg.method === "tools/list") {
      const now = Date.now();
      const live = [...reg.sessions.values()].filter((e) => e.session.lease.deadlineMs > now);
      return McpTransport.rpcResult(id, {
        tools: [...tools, ...live.flatMap((entry) => entry.dynamic)].map(({ run: _run, ...def }) => def),
      });
    }
    if (msg.method === "tools/call") {
      const ac = new AbortController();
      if (key !== undefined) inflight.set(key, ac);
      const out = await callTool(params, ac.signal).finally(() => {
        if (key !== undefined && inflight.get(key) === ac) inflight.delete(key);
      });
      return "code" in out
        ? McpTransport.rpcError(id, out.code, out.message)
        : McpTransport.rpcResult(id, out);
    }
    return McpTransport.rpcError(id, -32601, `Method not found: ${msg.method}`);
  };

  return {
    async handle(message, scope = "") {
      if (!Array.isArray(message)) return handleOne(message, scope);
      if (message.length === 0) return McpTransport.rpcError(null, -32600, "Invalid Request: empty batch");
      const replies = (await Promise.all(message.map((m) => handleOne(m, scope)))).filter(
        (reply) => reply !== null,
      );
      return replies.length > 0 ? replies : null;
    },
    closeScope(scope) {
      for (const [key, ac] of inflight) {
        if (!key.startsWith(`${scope}\0`)) continue;
        inflight.delete(key);
        ac.abort("session_closed");
      }
    },
    get activeSessionCount() {
      return reg.sessions.size;
    },
    get toolsRevision() {
      return toolsRevision;
    },
    toolNames: tools.map((t) => t.name),
    close: () => {
      for (const ac of inflight.values()) ac.abort("shutting_down");
      inflight.clear();
      return reg.close();
    },
  };
}

const readSecret = (name: string, file: string | undefined, rawEnv: string | undefined): string | null =>
  file !== undefined ? readSecretFile(file, { label: name }).trim() : rawEnv?.trim() || null;
const option = (valueName: string, help: string) => ({ type: "string" as const, valueName, help });
const flag = (help: string) => ({ type: "boolean" as const, help });

export const MCP_COMMAND: Args.CliCommandSpec = {
  name: "mcp",
  usageLine: "mcp [options]",
  summary:
    "Serve Belljar as an MCP server: stdio by default, or loopback Streamable HTTP (POST /mcp) with --http.",
  allowPositionals: false,
  options: {
    http: flag("Serve Streamable HTTP instead of stdio"),
    host: option("<host>", "HTTP bind host (default: 127.0.0.1)"),
    port: option("<n>", `HTTP port (default: ${McpTransport.DEFAULT_HTTP_PORT}; 0 = a free port)`),
    "auth-token-file": option(
      "<path>",
      "Require this bearer token over HTTP (or BELLJAR_MCP_AUTH_TOKEN_FILE / BELLJAR_MCP_AUTH_TOKEN)",
    ),
    "allowed-hosts": option(
      "<h1,h2>",
      "Extra Host/Origin hostnames accepted over HTTP besides loopback and --host (or BELLJAR_MCP_ALLOWED_HOSTS)",
    ),
    endpoint: option("<url>", "Remote daemon or router instead of local Chrome (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
    "secrets-file": option(
      "<path>",
      "0600 JSON secret manifest (op://, env, literal) preloaded onto opened sessions (or BELLJAR_MCP_SECRETS_FILE)",
    ),
    "max-sessions": option("<n>", `Concurrent session cap (default: ${McpRegistry.DEFAULT_MAX_SESSIONS})`),
    "output-dir": option(
      "<dir>",
      "Only directory browser_download/browser_pdf may write (or BELLJAR_MCP_OUTPUT_DIR; default: private temp dir)",
    ),
    allow: {
      type: "string",
      multiple: true,
      valueName: "<origin>",
      help: "Operator egress ceiling (repeatable; '*' = public internet). browser_open may then omit allow",
    },
    "allow-loopback-egress": flag("Let browser_open allow-lists include loopback origins"),
    "allow-eval": flag('Let browser_act run "eval" steps'),
    "allow-dynamic-mutations": flag(
      "Expose session-born page form tools (readOnlyHint: false) that submit forms",
    ),
    ...STEALTH_SESSION_CLI_OPTIONS,
    "model-url": option(
      "<url>",
      "OpenAI-compatible model for browser_nl_* tools (or BELLJAR_MODEL_URL); none by default",
    ),
    model: option(
      "<name>",
      "Model name for --model-url (or BELLJAR_MODEL; key via BELLJAR_MODEL_API_KEY_FILE)",
    ),
    "print-config": flag("Print a Claude Desktop / Cursor mcpServers JSON snippet for these flags and exit"),
  },
};

/** `mcpServers` snippet that relaunches this exact server (installed executable, or bun + cli.ts in source mode). */
export const mcpClientConfig = (forwardArgs: readonly string[]): Record<string, unknown> => {
  const { command, args } = resolveSelfInvocation(["mcp", ...forwardArgs]);
  return { mcpServers: { belljar: { command, args } } };
};

const ARGV_SECRET_FLAGS = new Map([
  ["--auth-token", "--auth-token-file or BELLJAR_MCP_AUTH_TOKEN_FILE"],
  ["--api-key", "--api-key-file or BELLJAR_API_KEY_FILE"],
  ["--secret", "--secrets-file or BELLJAR_MCP_SECRETS_FILE"],
]);

export async function runMcpCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const reject = (message: string) => {
    McpTransport.log(message);
    return 1;
  };
  for (const arg of argv) {
    const flagName = arg.split("=", 1)[0] ?? "";
    const alt = ARGV_SECRET_FLAGS.get(flagName);
    if (alt) return reject(`${flagName} is refused so secrets never appear in argv; use ${alt}`);
  }
  const usageText = Args.formatCommandUsage(MCP_COMMAND);
  const parsed = Args.parseCommandArgs(argv, MCP_COMMAND.options, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return 0;
  }
  if (parsed.kind === "error") return reject(parsed.message);
  const v = parsed.values;
  const useHttp = v.http === true;
  const ceilingCheck = parseAllowList(Args.getStringList(v.allow), {
    allowLoopback: v["allow-loopback-egress"] === true,
    flagName: "--allow",
    loopbackHint: "add --allow-loopback-egress",
  });
  if (!ceilingCheck.ok) return reject(ceilingCheck.message);
  const ceiling = ceilingCheck.value.entries;
  if (v["print-config"] === true) {
    if (useHttp) return reject("--print-config describes the stdio server; drop --http");
    console.log(JSON.stringify(mcpClientConfig(argv.filter((a) => a !== "--print-config")), null, 2));
    return 0;
  }
  const host = Args.getTrimmedString(v.host) ?? "127.0.0.1";
  const numberFlag = (name: string, min = 1) =>
    Args.parsePositiveIntOption(`--${name}`, typeof v[name] === "string" ? v[name] : undefined, min);
  const portCheck = numberFlag("port", 0);
  if (!portCheck.ok) return reject(portCheck.error);
  const sessionsCheck = numberFlag("max-sessions");
  if (!sessionsCheck.ok) return reject(sessionsCheck.error);
  const port = portCheck.value ?? McpTransport.DEFAULT_HTTP_PORT;
  if (port > 65_535) return reject(`Invalid --port: ${port}`);
  if (!useHttp && ["host", "port", "auth-token-file", "allowed-hosts"].some((name) => v[name] !== undefined))
    return reject("--host, --port, --auth-token-file, and --allowed-hosts require --http");
  const setting = (name: string, fallback: string | undefined) =>
    Args.getTrimmedString(v[name]) ?? Args.getTrimmedString(fallback);
  const allowedHosts = (setting("allowed-hosts", env.BELLJAR_MCP_ALLOWED_HOSTS) ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  let token: string | null;
  let endpoint: string | undefined;
  let apiKey: string | null = null;
  let model: ModelPort | null;
  let secrets: RegisterLeaseSecretRequest[] | undefined;
  try {
    model = modelFromEnv(env, {
      ...Tools.opt("url", setting("model-url", undefined)),
      ...Tools.opt("model", setting("model", undefined)),
    });
    token = useHttp
      ? readSecret(
          "auth token",
          setting("auth-token-file", env.BELLJAR_MCP_AUTH_TOKEN_FILE),
          env.BELLJAR_MCP_AUTH_TOKEN,
        )
      : null;
    endpoint = setting("endpoint", env.BELLJAR_ENDPOINT);
    if (endpoint !== undefined) {
      validateRemoteEndpointUrl(endpoint);
      apiKey = readSecret("API key", setting("api-key-file", env.BELLJAR_API_KEY_FILE), env.BELLJAR_API_KEY);
      if (apiKey === null)
        throw new Error("--endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY");
    }
    const secretsFile = setting("secrets-file", env.BELLJAR_MCP_SECRETS_FILE);
    if (secretsFile !== undefined) {
      secrets = await loadSecretManifest(secretsFile, { env });
    }
  } catch (error) {
    return reject(Tools.errorMessage(error));
  }
  if (useHttp && !isLoopbackHostname(host) && token === null)
    return reject(`Refusing to bind non-loopback host ${host} without an auth token (set --auth-token-file)`);
  const priceCheck = parseCostBudget(undefined, undefined, env);
  if (!priceCheck.ok) return reject(priceCheck.error);
  const stealthCheck = parseSessionStealthFlags(v);
  if (!stealthCheck.ok) return reject(stealthCheck.error);
  const hasDefaultStealth = Object.values(stealthCheck.value).some((value) => value !== undefined);
  const remote = endpoint !== undefined && apiKey !== null ? { endpoint, apiKey } : null;
  const handler = createMcpHandler({
    maxSessions: sessionsCheck.value ?? McpRegistry.DEFAULT_MAX_SESSIONS,
    allowLoopbackEgress: v["allow-loopback-egress"] === true,
    allowEval: v["allow-eval"] === true,
    allowDynamicMutations: v["allow-dynamic-mutations"] === true,
    ...(ceiling.length > 0 ? { allowCeiling: ceiling } : {}),
    ...(hasDefaultStealth ? { defaultStealth: stealthCheck.value } : {}),
    ...(useHttp ? {} : { onNotification: (n) => process.stdout.write(`${JSON.stringify(n)}\n`) }),
    ...(remote ? { isRemote: true, createBrowser: () => createBrowser(remote) } : {}),
    ...(model ? { model } : {}),
    ...(secrets?.length ? { secrets } : {}),
    ...Tools.opt("outputDir", setting("output-dir", env.BELLJAR_MCP_OUTPUT_DIR)),
    env,
  });

  const { promise: stop, resolve: signalStop } = Promise.withResolvers<void>();
  const onSignal = (signal: NodeJS.Signals): void => {
    McpTransport.log(`received ${signal}, shutting down`);
    signalStop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (useHttp) await McpTransport.serveHttp(handler, { host, port, token, allowedHosts }, stop);
    else await McpTransport.serveStdio(handler, stop);
    return 0;
  } catch (error) {
    return reject(Tools.errorMessage(error));
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await handler.close();
  }
}
