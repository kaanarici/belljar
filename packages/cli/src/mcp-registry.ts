// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { debuglog } from "node:util";
import {
  decodeHumanizeInput,
  decodePersonaInput,
  decodeStealthInput,
  describeSessionCapabilities,
  expiryMessage,
  LeaseExpiredError,
  type LeaseProvider,
  type NavigateResult,
  normalizeSessionStealth,
  type ReadyLease,
  type SessionCapabilities,
  type SessionStealthOptions,
  summarizeSessionCapabilities,
} from "@belljar/contracts";
import { isValidExtensionId, MAX_EXTENSIONS_PER_LEASE } from "@belljar/contracts/extensions";
import { isValidSecretName, type RegisterLeaseSecretRequest } from "@belljar/contracts/secrets";
import { isValidEngineLabel } from "@belljar/contracts/stealth";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type EgressPolicy,
  type ModelPort,
  type PageSnapshot,
  RemoteLeaseProvider,
  type WebMcpToolDescriptor,
} from "@belljar/sdk";
import {
  buildCliEgressPolicy,
  isLoopbackHostname,
  normalizeAllowOrigin,
  type ParsedAllowList,
  parseAllowList,
} from "./allow.ts";
import * as Tools from "./mcp-tools.ts";
import { closeActiveHandoff, type YieldHost } from "./mcp-yield.ts";

export const DEFAULT_MAX_SESSIONS = 8;
/** Matches the SDK and `belljar browse` lease default. */
export const DEFAULT_MCP_TTL_MS = 5 * 60_000;
export const TOOLS_LIST_CHANGED = { jsonrpc: "2.0", method: "notifications/tools/list_changed" } as const;

export type JsonRpcId = string | number | null;
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string } };
export type McpReply = JsonRpcResponse | JsonRpcResponse[] | null;
export type McpNotification = typeof TOOLS_LIST_CHANGED;

export interface McpHandlerOptions {
  /** Browser factory, invoked lazily on the first browser_open. Defaults to local Chrome with no warm pool. */
  createBrowser?: () => BelljarBrowser;
  /** True when the server is backed by a remote daemon or FleetRouter endpoint. */
  isRemote?: boolean;
  maxSessions?: number;
  /** Lets browser_open allow-lists name loopback origins. Off by default. */
  allowLoopbackEgress?: boolean;
  /** Lets browser_act run `eval` steps. Off by default. */
  allowEval?: boolean;
  /** Lists and runs session-born page form tools (readOnlyHint: false). Off by default. */
  allowDynamicMutations?: boolean;
  /**
   * Operator egress ceiling (`belljar mcp --allow`). When set, browser_open may omit `allow` and inherit it,
   * and each `allow` it does pass must stay inside it.
   */
  allowCeiling?: readonly string[];
  /** Default stealth/persona/humanize options applied to browser_open unless overridden by tool arguments. */
  defaultStealth?: SessionStealthOptions;
  /** Operator model for the browser_nl_* tools; they are not listed without one. */
  model?: ModelPort;
  /** Operator-preloaded secrets registered onto each opened session before initial navigation. */
  secrets?: readonly RegisterLeaseSecretRequest[];
  /** Receives server-initiated notifications (`notifications/tools/list_changed`). */
  onNotification?: (notification: McpNotification) => void;
}

export interface McpHandler {
  /** `scope` names the client (an HTTP `Mcp-Session-Id`); cancellations only reach requests in the same scope. */
  handle(message: unknown, scope?: string): Promise<McpReply>;
  closeScope(scope: string): void;
  readonly activeSessionCount: number;
  /** Bumped whenever the dynamic tool set changes (also signalled via `onNotification`). */
  readonly toolsRevision: number;
  readonly toolNames: readonly string[];
  close(): Promise<void>;
}

interface SessionEntry extends Tools.DynamicToolHost, YieldHost {
  readonly session: BrowserSession;
  readonly createdAtMs: number;
}

export function snapshotMeta(
  entry: SessionEntry,
  { url, title, snapshotId, nodes, truncated }: PageSnapshot,
) {
  return {
    url,
    title,
    snapshotId,
    refCount: Object.keys(nodes).length,
    ...Tools.opt("truncated", truncated),
    expiresInMs: expiresInMs(entry),
    ...Tools.dynamicSummary(entry),
  };
}

/** How a navigation ended, with the reason when the page did not load. */
export const navigationOutcome = ({ receipt, status }: NavigateResult) => ({
  outcome: receipt.outcome,
  ...Tools.opt("detail", receipt.detail),
  ...Tools.opt("status", status),
});

/** Only features some MCP tool can invoke read as supported. */
export const mcpCapabilities = (session: BrowserSession): SessionCapabilities =>
  describeSessionCapabilities({ ...session.capabilities(), surface: "mcp" });

export const expiresInMs = (entry: SessionEntry): number =>
  Math.max(0, entry.session.lease.deadlineMs - Date.now());

export interface SessionRegistry {
  readonly sessions: Map<string, SessionEntry>;
  readonly ceiling: string[] | null;
  readonly allowLoopbackEgress: boolean;
  readonly isRemote: boolean;
  readonly browser: BelljarBrowser | null;
  getBrowser(): BelljarBrowser;
  liveEntry(id: string): Promise<SessionEntry>;
  withSession(
    run: (session: BrowserSession, args: Tools.ToolArgs, entry: SessionEntry) => Promise<Tools.ToolResult>,
  ): Tools.ToolDef["run"];
  refreshDynamic(id: string, entry: SessionEntry, webTools?: readonly WebMcpToolDescriptor[]): Promise<void>;
  /** Forgets sessions that have ended. */
  sweep(): Promise<void>;
  openSession(args: Tools.ToolArgs): Promise<Tools.ToolResult>;
  closeSession(id: string, entry: SessionEntry): Promise<{ outcome: string }>;
  readonly isClosing: boolean;
  close(): Promise<void>;
}

/** Owns live sessions, the session cap (with in-flight opens reserved), and shutdown. */
function parseOpenAllow(args: Tools.ToolArgs, options: McpHandlerOptions, ceiling: string[] | null) {
  const allowCheck = parseAllowList((args.list("allow") ?? []).map(String), {
    allowLoopback: options.allowLoopbackEgress === true,
    requireNonEmpty: true,
    ...(ceiling ? { ceiling } : {}),
    flagName: "allow",
    loopbackHint: "start the server with --allow-loopback-egress",
  });
  if (!allowCheck.ok) throw new Tools.ToolError(allowCheck.message, allowCheck.code);
  return allowCheck.value;
}
function sessionLifecycle(
  sessions: Map<string, SessionEntry>,
  toolsChanged: () => void,
  provider: () => LeaseProvider | undefined,
) {
  const dropSession = (id: string, entry: SessionEntry): void => {
    if (sessions.delete(id) && entry.dynamic.length > 0) toolsChanged();
  };
  const closeSession = async (id: string, entry: SessionEntry) => {
    dropSession(id, entry);
    await closeActiveHandoff(entry);
    return entry.session.close("completed");
  };
  const liveEntry = async (id: string): Promise<SessionEntry> => {
    const entry = sessions.get(id);
    if (!entry)
      throw new Tools.ToolError(`Unknown sessionId "${id}" (see browser_sessions)`, "unknown_session");
    const { leaseId, deadlineMs } = entry.session.lease;
    const due = provider()?.endsAt?.(leaseId) ?? { atMs: deadlineMs, reason: "deadline_expired" };
    if (due.atMs <= Date.now()) return expired(id, entry, due.reason);
    return entry;
  };
  /** Lets go of a session that has ended, so it no longer counts, and says why it did. */
  const expired = async (id: string, entry: SessionEntry, reason: string | undefined): Promise<never> => {
    await closeSession(id, entry).catch(() =>
      debuglog("belljar")("mcp-registry: Could not retire expired session"),
    );
    const why = expiryMessage(reason) ?? "Open a new one.";
    throw new Tools.ToolError(`Session "${id}" expired. ${why}`, "session_expired");
  };
  /** Drops the sessions that ended while nobody called; asking a server about one does not count as use. */
  const sweep = async (): Promise<void> => {
    const from = provider();
    const ended = async ({ leaseId, deadlineMs }: ReadyLease) =>
      deadlineMs <= Date.now() ||
      (from instanceof RemoteLeaseProvider
        ? from.hasEnded(leaseId)
        : (from?.endsAt?.(leaseId)?.atMs ?? Number.POSITIVE_INFINITY) <= Date.now());
    await Promise.all(
      [...sessions].map(async ([id, entry]) => {
        if (await ended(entry.session.lease))
          await closeSession(id, entry).catch(() =>
            debuglog("belljar")("mcp-registry: Could not sweep expired session"),
          );
      }),
    );
  };
  return { closeSession, liveEntry, dropSession, expired, sweep };
}

/** Uploaded extension ids for browser_open, refused before any browser opens when malformed or too many. */
function parseExtensionIds(args: Tools.ToolArgs): string[] | undefined {
  const ids = args.list("extensionIds");
  if (ids === undefined) return undefined;
  if (ids.length > MAX_EXTENSIONS_PER_LEASE)
    throw new Tools.ToolError(`extensionIds allows at most ${MAX_EXTENSIONS_PER_LEASE} ids`);
  const bad = ids.find((id) => !isValidExtensionId(id));
  if (bad !== undefined) throw new Tools.ToolError(`Invalid extensionIds entry: ${JSON.stringify(bad)}`);
  return ids as string[];
}

function parseEngineLabel(args: Tools.ToolArgs): string | undefined {
  const label = args.str("engineLabel");
  if (label === undefined) return undefined;
  const trimmed = label.trim();
  if (!isValidEngineLabel(trimmed)) {
    throw new Tools.ToolError(`Invalid engineLabel: ${JSON.stringify(label)}`);
  }
  return trimmed;
}

function secretMatchesAllow(secret: RegisterLeaseSecretRequest, allow: ParsedAllowList): boolean {
  return secret.allowedOrigins.some((raw) => {
    const origin = normalizeAllowOrigin(raw);
    if (!origin || origin === "*") return false;
    const parsed = URL.parse(origin);
    const loopback = parsed ? isLoopbackHostname(parsed.hostname) : false;
    return loopback
      ? allow.allowLoopbackOrigins.includes(origin)
      : allow.allowPublicInternet || allow.allowedOrigins.includes(origin);
  });
}

function selectSessionSecrets(
  preloaded: readonly RegisterLeaseSecretRequest[] | undefined,
  allow: ParsedAllowList,
  args: Tools.ToolArgs,
): RegisterLeaseSecretRequest[] {
  const requested = args.list("secrets");
  if (!preloaded?.length) {
    if (requested?.length) {
      throw new Tools.ToolError(
        `Unknown preloaded secret handle ${JSON.stringify(requested[0])} (server has no --secrets-file)`,
        "unknown_secret",
      );
    }
    return [];
  }
  if (requested === undefined) {
    return preloaded.filter((secret) => secretMatchesAllow(secret, allow));
  }
  const byName = new Map(preloaded.map((secret) => [secret.name, secret] as const));
  const selected: RegisterLeaseSecretRequest[] = [];
  const seen = new Set<string>();
  for (const raw of requested) {
    const name = typeof raw === "string" ? raw : "";
    if (!isValidSecretName(name)) {
      throw new Tools.ToolError(`Invalid secrets entry: ${JSON.stringify(raw)}`);
    }
    if (seen.has(name)) continue;
    const secret = byName.get(name);
    if (!secret) {
      throw new Tools.ToolError(`Unknown preloaded secret handle "${name}"`, "unknown_secret");
    }
    if (!secretMatchesAllow(secret, allow)) {
      throw new Tools.ToolError(
        `Secret handle "${name}" has no origin overlapping this session's allow-list`,
        "secret_origin_refused",
      );
    }
    seen.add(name);
    selected.push(secret);
  }
  return selected;
}

function parseOpenSessionOptions(
  args: Tools.ToolArgs,
  allow: ReturnType<typeof parseOpenAllow>,
  defaultStealth: SessionStealthOptions | undefined,
) {
  const egressPolicy: EgressPolicy = {
    ...(args.bool("stripResources") ? { stripResourceTypes: ["image", "media", "font"] } : {}),
    ...(args.num("maxBytes") !== undefined ? { maxBytes: args.num("maxBytes") } : {}),
    ...(args.bool("readOnly") ? { readOnly: true } : {}),
  };
  const stealth = args.decode("stealth", decodeStealthInput);
  const persona = args.decode("persona", decodePersonaInput);
  const humanize = args.decode("humanize", decodeHumanizeInput);
  const defaults = stealth === false ? {} : normalizeSessionStealth(defaultStealth ?? {});
  const requested = normalizeSessionStealth({
    ...Tools.opt("stealth", stealth),
    ...Tools.opt("persona", persona),
    ...Tools.opt("humanize", humanize),
  });
  return {
    egressPolicy,
    openOptions: {
      allow: [...allow.entries],
      enableDownloads: true,
      ...Tools.opt("enablePdfViewer", args.bool("enablePdfViewer")),
      ...Tools.opt("extensionIds", parseExtensionIds(args)),
      ...Tools.opt("engineLabel", parseEngineLabel(args)),
      egressPolicy,
      ttlMs: args.num("ttlMs") ?? DEFAULT_MCP_TTL_MS,
      ...defaults,
      ...requested,
    },
  };
}

export function createSessionRegistry(options: McpHandlerOptions, toolsChanged: () => void): SessionRegistry {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const ceiling = options.allowCeiling?.length
    ? options.allowCeiling.map((e) => normalizeAllowOrigin(e) ?? e.trim())
    : null;
  const makeBrowser =
    options.createBrowser ?? (() => createBrowser({ warmPoolSize: 0, maxConcurrent: maxSessions }));
  const sessions = new Map<string, SessionEntry>();
  /** Whole open flows (open, goto, snapshot, register); each holds one session-cap slot until it settles. */
  const pendingOpens = new Set<Promise<unknown>>();
  let browser: BelljarBrowser | null = null;
  let closing: Promise<void> | null = null;

  const { closeSession, liveEntry, dropSession, expired, sweep } = sessionLifecycle(
    sessions,
    toolsChanged,
    () => browser?.provider,
  );
  const refreshDynamic = (id: string, entry: SessionEntry, webTools?: readonly WebMcpToolDescriptor[]) =>
    Tools.refreshDynamicTools(
      id,
      entry,
      {
        allowMutations: options.allowDynamicMutations === true,
        isCurrent: () => sessions.get(id) === entry,
        changed: toolsChanged,
      },
      webTools,
    );

  const openReserved = async (
    url: string,
    args: Tools.ToolArgs,
    allow: ReturnType<typeof parseOpenAllow>,
    { egressPolicy, openOptions }: ReturnType<typeof parseOpenSessionOptions>,
    sessionSecrets: readonly RegisterLeaseSecretRequest[],
  ) => {
    browser ??= makeBrowser();
    const session = await browser.open(openOptions);
    try {
      if (closing) throw new Tools.ToolError("MCP server is shutting down", "shutting_down");
      for (const secret of sessionSecrets) {
        const { name, value, ...scope } = secret;
        await session.registerSecret(name, value, scope);
      }
      const nav = await session.goto(url);
      const snap = await session.snapshot({ diff: false, interactive: args.bool("interactive") });
      if (closing) throw new Tools.ToolError("MCP server is shutting down", "shutting_down");
      let sessionId: string;
      do sessionId = `s${randomBytes(6).toString("hex")}`;
      while (sessions.has(sessionId));
      const entry: SessionEntry = {
        session,
        createdAtMs: Date.now(),
        policy: buildCliEgressPolicy(allow, egressPolicy),
        url: snap.url,
        ...Tools.newDynamicState(),
      };
      sessions.set(sessionId, entry);
      try {
        await refreshDynamic(sessionId, entry, snap.webMcpTools);
      } catch (error) {
        dropSession(sessionId, entry);
        throw error;
      }
      const p = session.persona;
      return Tools.treeResult(
        {
          sessionId,
          ok: nav.receipt.outcome === "ok",
          ...navigationOutcome(nav),
          ...snapshotMeta(entry, snap),
          ...(p ? { persona: { id: p.id, preset: p.preset, geo: p.geo } } : {}),
          capabilities: summarizeSessionCapabilities(mcpCapabilities(session)),
        },
        snap.tree,
      );
    } catch (error) {
      await session
        .close(closing ? "pool_shutdown" : "completed")
        .catch(() => debuglog("belljar")("mcp-registry: Could not close unclaimed session"));
      throw error;
    }
  };

  return {
    sessions,
    ceiling,
    allowLoopbackEgress: options.allowLoopbackEgress === true,
    get isRemote() {
      return options.isRemote === true || browser?.provider instanceof RemoteLeaseProvider;
    },
    get browser() {
      return browser;
    },
    getBrowser: () => {
      browser ??= makeBrowser();
      return browser;
    },
    liveEntry,
    withSession: (run) => async (args) => {
      const id = args.need("sessionId");
      const entry = await liveEntry(id);
      try {
        return await run(entry.session, args, entry);
      } catch (error) {
        if (error instanceof LeaseExpiredError) return expired(id, entry, error.reason);
        throw error;
      }
    },
    sweep,
    refreshDynamic,
    closeSession,
    get isClosing() {
      return closing !== null;
    },
    async openSession(args) {
      const url = args.need("url");
      const target = URL.parse(url);
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname)
        throw new Tools.ToolError(`url must be an absolute http(s) URL: ${url}`);
      const allow = parseOpenAllow(args, options, ceiling);
      const parsed = parseOpenSessionOptions(args, allow, options.defaultStealth);
      const sessionSecrets = selectSessionSecrets(options.secrets, allow, args);
      await sweep();
      // Checked and reserved with no await in between, so concurrent opens cannot both pass the cap.
      if (sessions.size + pendingOpens.size >= maxSessions)
        throw new Tools.ToolError(
          `Session cap reached (${maxSessions}); close one with browser_close`,
          "session_cap_reached",
        );
      const opening = openReserved(url, args, allow, parsed, sessionSecrets);
      pendingOpens.add(opening);
      try {
        return await opening;
      } finally {
        pendingOpens.delete(opening);
      }
    },
    close() {
      closing ??= (async () => {
        await Promise.allSettled([...pendingOpens]);
        const entries = [...sessions.values()];
        sessions.clear();
        await Promise.allSettled(
          entries.map((e) => closeActiveHandoff(e).then(() => e.session.close("pool_shutdown"))),
        );
        await browser?.close();
      })();
      return closing;
    },
  };
}
