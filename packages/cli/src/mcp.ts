// SPDX-License-Identifier: Apache-2.0
// `belljar mcp`: browsers as tools for a model, over the Model Context Protocol.
import { resolve } from "node:path";
import { type RegisterLeaseSecretRequest, readSecretFile, selfCommand } from "@belljar/contracts";
import { createBrowser } from "@belljar/sdk";
import { loadSecretManifest, modelFromEnv } from "@belljar/sdk/internal";
import { isLoopbackName, parseAllow } from "./allow.ts";
import { badRequest, type Command, type Flags, flag, option, repeated } from "./command.ts";
import { namedServer } from "./local-daemon.ts";
import { looksFrom, STEALTH_OPTIONS } from "./looks.ts";
import { McpServer } from "./mcp-server.ts";
import { DEFAULT_MAX_SESSIONS } from "./mcp-sessions.ts";
import { log, serveHttp, serveStdio } from "./mcp-transport.ts";
import { pricingFrom } from "./model-costs.ts";

const DEFAULT_HTTP_PORT = 8795;

/** Everybody on this machine can read the arguments of a program. */
const NOT_IN_ARGV: Readonly<Record<string, string>> = {
  "auth-token": "--auth-token-file or BELLJAR_MCP_AUTH_TOKEN_FILE",
  "api-key": "--api-key-file or BELLJAR_API_KEY_FILE",
  secret: "--secrets-file or BELLJAR_MCP_SECRETS_FILE",
};
const PATHS = ["secrets-file", "api-key-file", "output-dir"];
const HTTP_OPTIONS = {
  host: option("<host>", "HTTP bind host (default: 127.0.0.1)"),
  port: option("<n>", `HTTP port (default: ${DEFAULT_HTTP_PORT}; 0 = a free port)`),
  "auth-token-file": option(
    "<path>",
    "Require this bearer token over HTTP (or BELLJAR_MCP_AUTH_TOKEN_FILE / BELLJAR_MCP_AUTH_TOKEN)",
  ),
  "allowed-hosts": option(
    "<h1,h2>",
    "Extra Host/Origin hostnames accepted over HTTP besides loopback and --host (or BELLJAR_MCP_ALLOWED_HOSTS)",
  ),
};

function httpFrom(flags: Flags) {
  const file = flags.text("auth-token-file", "BELLJAR_MCP_AUTH_TOKEN_FILE");
  const token = file ? readSecretFile(file, { label: "auth token" }) : process.env.BELLJAR_MCP_AUTH_TOKEN;
  const http = {
    host: flags.text("host") ?? "127.0.0.1",
    port: flags.whole("port", 0) ?? DEFAULT_HTTP_PORT,
    token: token?.trim() || null,
    allowedHosts: (flags.text("allowed-hosts", "BELLJAR_MCP_ALLOWED_HOSTS") ?? "").split(",").filter(Boolean),
  };
  if (http.port > 65_535) throw badRequest(`Invalid --port: ${http.port}`);
  if (http.token || isLoopbackName(http.host)) return http;
  throw badRequest(
    `Refusing to bind non-loopback host ${http.host} without an auth token (set --auth-token-file)`,
  );
}

async function serve(flags: Flags, allowCeiling: string[]): Promise<void> {
  const http = flags.on("http") ? httpFrom(flags) : undefined;
  const remote = namedServer(flags);
  const secretsFile = flags.text("secrets-file", "BELLJAR_MCP_SECRETS_FILE");
  const secrets: RegisterLeaseSecretRequest[] = secretsFile ? await loadSecretManifest(secretsFile) : [];
  const maxSessions = flags.whole("max-sessions") ?? DEFAULT_MAX_SESSIONS;
  // Wrong ones are better noticed now than when a model asks.
  pricingFrom(process.env);
  const server = new McpServer({
    allowCeiling,
    secrets,
    maxSessions,
    isRemote: remote !== undefined,
    createBrowser: remote && (() => createBrowser({ endpoint: remote.endpoint, apiKey: remote.apiKey })),
    allowLoopbackEgress: flags.on("allow-loopback-egress"),
    allowEval: flags.on("allow-eval"),
    allowDynamicMutations: flags.on("allow-dynamic-mutations"),
    defaultStealth: looksFrom(flags),
    model:
      modelFromEnv(process.env, { url: flags.text("model-url"), model: flags.text("model") }) ?? undefined,
    outputDir: flags.text("output-dir", "BELLJAR_MCP_OUTPUT_DIR"),
    onNotification: http ? undefined : (it) => void process.stdout.write(`${JSON.stringify(it)}\n`),
  });
  const stop = Promise.withResolvers<void>();
  const onSignal = (signal: NodeJS.Signals) => {
    log(`received ${signal}, shutting down`);
    stop.resolve();
  };
  process.once("SIGINT", onSignal).once("SIGTERM", onSignal);
  try {
    await (http ? serveHttp(server, http, stop.promise) : serveStdio(server, stop.promise));
  } finally {
    process.off("SIGINT", onSignal).off("SIGTERM", onSignal);
    await server.close();
  }
}

export const MCP: Command = {
  usage: "mcp [options]",
  summary:
    "Serve Belljar as an MCP server: stdio by default, or loopback Streamable HTTP (POST /mcp) with --http.",
  options: {
    http: flag("Serve Streamable HTTP instead of stdio"),
    ...HTTP_OPTIONS,
    endpoint: option("<url>", "Remote daemon or router instead of local Chrome (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
    "secrets-file": option(
      "<path>",
      "Secrets that browser_fill_secret may use, by name: a 0600 JSON file (or BELLJAR_MCP_SECRETS_FILE)",
    ),
    "max-sessions": option("<n>", `Concurrent session cap (default: ${DEFAULT_MAX_SESSIONS})`),
    "output-dir": option(
      "<dir>",
      "Only directory browser_download/browser_pdf may write (or BELLJAR_MCP_OUTPUT_DIR; default: private temp dir)",
    ),
    allow: repeated(
      "<origin>",
      "Operator egress ceiling (repeatable; '*' = public internet). browser_open may then omit allow",
    ),
    "allow-loopback-egress": flag("Let browser_open allow-lists include loopback origins"),
    "allow-eval": flag('Let browser_act run "eval" steps'),
    "allow-dynamic-mutations": flag(
      "Expose session-born page form tools (readOnlyHint: false) that submit forms",
    ),
    ...STEALTH_OPTIONS,
    "model-url": option(
      "<url>",
      "OpenAI-compatible model for browser_nl_* tools (or BELLJAR_MODEL_URL); none by default",
    ),
    model: option(
      "<name>",
      "Model name for --model-url (or BELLJAR_MODEL; key via BELLJAR_MODEL_API_KEY_FILE)",
    ),
    "print-config": flag(
      "Print these flags as mcpServers JSON, for Cursor, Claude Desktop and others, and exit",
    ),
    ...Object.fromEntries(Object.keys(NOT_IN_ARGV).map((name) => [name, option()])),
  },
  async run(_args, flags) {
    for (const [name, instead] of Object.entries(NOT_IN_ARGV))
      if (flags.has(name))
        throw badRequest(`--${name} is refused so secrets never appear in argv; use ${instead}`);
    const allow = parseAllow(flags.list("allow"), { isLoopbackAllowed: flags.on("allow-loopback-egress") });
    const isHttp = flags.on("http");
    if (!isHttp && Object.keys(HTTP_OPTIONS).some((name) => flags.has(name)))
      throw badRequest("--host, --port, --auth-token-file, and --allowed-hosts require --http");
    if (!flags.on("print-config")) return serve(flags, allow).then(() => undefined);
    if (isHttp) throw badRequest("--print-config describes the stdio server; drop --http");
    // A client starts it in a folder of its own, where a relative path leads nowhere.
    const paths = PATHS.flatMap((name) => flags.text(name) ?? []);
    const given = process.argv
      .slice(process.argv.indexOf("mcp"))
      .filter((arg) => arg !== "--print-config")
      .map((arg) => {
        const [, name = "", value = arg] = /^(--[\w-]+=)(.*)$/s.exec(arg) ?? [];
        return paths.includes(value) ? name + resolve(value) : arg;
      });
    const [command, ...args] = [...selfCommand(), ...given];
    return { text: JSON.stringify({ mcpServers: { belljar: { command, args } } }, null, 2) };
  },
};
