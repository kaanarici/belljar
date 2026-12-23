// SPDX-License-Identifier: Apache-2.0
// The browsers a model opens over MCP, within what the operator allows, and what they have in common for its tools.
import { randomBytes } from "node:crypto";
import {
  ActionRefusalError,
  clockSays,
  describeSessionCapabilities,
  type EgressPolicy,
  type HandoffReason,
  ignored,
  LeaseExpiredError,
  type NavigateResult,
  normalizeSessionStealth,
  type RegisterLeaseSecretRequest,
  type RetirementReceipt,
  type SessionStealthOptions,
  summarizeSessionCapabilities,
} from "@belljar/contracts";

import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type LiveViewEndpoint,
  type PageSnapshot,
  SessionClosedError,
  type SessionTraceHandle,
} from "@belljar/sdk";
import { covers, originOf, parseAllow, policyFor } from "./allow.ts";
import { CliError } from "./command.ts";
import { SiteTools } from "./mcp-site-tools.ts";
import {
  answer,
  type Fields,
  invalid,
  type Tool,
  type ToolResult,
  type ToolSpec,
  text,
  tool,
} from "./mcp-tool.ts";

export const DEFAULT_MAX_SESSIONS = 8;
export const DEFAULT_TTL_MS = 5 * 60_000;

export interface SessionLimits {
  /** Opens the browsers (default: local Chrome). Called when the first is wanted. */
  readonly createBrowser?: () => BelljarBrowser;
  readonly maxSessions?: number;
  /** The most a session may reach, and what it may when it does not say. */
  readonly allowCeiling?: readonly string[];
  readonly allowLoopbackEgress?: boolean;
  /** Offers the forms of a page as tools. */
  readonly allowDynamicMutations?: boolean;
  /** How sessions look and move, unless they say otherwise. */
  readonly defaultStealth?: SessionStealthOptions;
  /** For the sessions that may reach their sites. */
  readonly secrets?: readonly RegisterLeaseSecretRequest[];
}

export interface OpenRequest {
  readonly url: string;
  readonly allow?: readonly string[];
  readonly interactive?: boolean;
  readonly stripResources?: boolean;
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly enablePdfViewer?: boolean;
  readonly extensionIds?: readonly string[];
  readonly secrets?: readonly string[];
  readonly ttlMs?: number;
  readonly looks: SessionStealthOptions;
}

/** A page a person was given to take over on. */
export interface Review {
  readonly view: LiveViewEndpoint;
  readonly reason: HandoffReason;
}

export class McpSession {
  readonly id = `s${randomBytes(6).toString("hex")}`;
  readonly createdAtMs = Date.now();
  readonly site: SiteTools;
  url = "";
  /** The next dialog will be accepted, and only that one. */
  hasOneShotDialog = false;
  trace?: SessionTraceHandle;
  /** Two who ask for one at the same time get the same. */
  review?: Promise<Review>;

  constructor(
    readonly session: BrowserSession,
    readonly policy: EgressPolicy,
    allowForms: boolean,
    onToolsChange: () => void,
  ) {
    this.site = new SiteTools({ sessionId: this.id, session, policy, allowForms, onChange: onToolsChange });
  }

  get expiresInMs(): number {
    return Math.max(0, this.session.lease.deadlineMs - Date.now());
  }
  /** Only what some tool can use counts as supported. */
  get capabilities() {
    return describeSessionCapabilities({ ...this.session.capabilities(), surface: "mcp" });
  }

  /** What there is to know of a page, and then the page itself. */
  async show(about: object, page?: PageSnapshot): Promise<ToolResult> {
    this.url = page?.url ?? this.url;
    await this.site.refresh(page?.webMcpTools);
    const { expiresInMs } = this;
    return answer({ ...about, ...this.site.summary, expiresInMs, treeChars: page?.tree.length }, page?.tree);
  }

  async startReview(reason: HandoffReason, ttlMs?: number): Promise<Review> {
    const handoff = this.session.handoff();
    await handoff.pause(reason);
    let view: LiveViewEndpoint | undefined;
    try {
      view = await this.session.openLiveView({ mode: "interactive", ttlMs });
      await handoff.pause(reason, { review: true });
      return { view, reason };
    } catch (error) {
      await view?.close().catch(ignored("mcp: review"));
      await handoff.cancel().catch(ignored("mcp: review"));
      throw error;
    }
  }
  /** Takes the page away, also one that is still being made. */
  async endReview(): Promise<void> {
    const { review } = this;
    this.review = undefined;
    await review?.then(({ view }) => view.close()).catch(ignored("mcp: review"));
  }

  async close(): Promise<RetirementReceipt> {
    this.site.close();
    await this.endReview();
    return this.session.close();
  }
}

/** False when only the person can end the pause. */
export async function isFreed(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof ActionRefusalError && error.reason === "controller_busy") return false;
    throw error;
  }
}

export function assertWebUrl(raw: string): void {
  const url = URL.parse(raw);
  if (!url?.hostname || !/^https?:$/.test(url.protocol))
    throw invalid(`url must be an absolute http(s) URL: ${raw}`);
}

const SESSION_ID = text("Session id from browser_open");

export class McpSessions {
  readonly #open = new Map<string, McpSession>();
  /** Those that are being opened. They count, or two at once could both be the last. */
  readonly #opening = new Set<Promise<unknown>>();
  #browser?: BelljarBrowser;
  #closing?: Promise<void>;

  constructor(
    private readonly limits: SessionLimits,
    private readonly onToolsChange: () => void,
  ) {}

  get isClosing(): boolean {
    return this.#closing !== undefined;
  }
  get size(): number {
    return this.#open.size;
  }
  get browser(): BelljarBrowser {
    const { maxSessions = DEFAULT_MAX_SESSIONS, createBrowser: create } = this.limits;
    this.#browser ??= create?.() ?? createBrowser({ warmPoolSize: 0, maxConcurrent: maxSessions });
    return this.#browser;
  }
  get all(): McpSession[] {
    return [...this.#open.values()];
  }
  /** What sites brought along. */
  get siteTools(): Tool[] {
    return this.all.filter(({ expiresInMs }) => expiresInMs).flatMap(({ site }) => site.tools);
  }

  async find(id: string): Promise<McpSession> {
    const found = this.#open.get(id);
    if (!found) throw new CliError("unknown_session", `Unknown sessionId "${id}" (see browser_sessions)`);
    return found.expiresInMs ? found : this.#expired(id, clockSays("deadline_expired"));
  }
  async #expired(id: string, why = "Open a new one"): Promise<never> {
    await this.close(id).catch(ignored("mcp: expired session"));
    throw new CliError("session_expired", `Session "${id}" expired. ${why}`);
  }
  /** Lets go of those that ended while nobody called. */
  async sweep(): Promise<void> {
    const over = this.all.map(async ({ id, expiresInMs, session }) => {
      if (!expiresInMs || (await session.isOver()))
        await this.close(id).catch(ignored("mcp: expired session"));
    });
    await Promise.all(over);
  }

  /** A tool that is about one of them. */
  tool<F extends Fields = Record<never, never>, Needed extends keyof F & string = never>({
    fields,
    needs = [],
    run,
    ...about
  }: ToolSpec<F, Needed, [on: McpSession]>): Tool {
    return tool({
      ...about,
      fields: { sessionId: SESSION_ID, ...fields } as Fields & { sessionId: typeof SESSION_ID },
      needs: ["sessionId", ...needs],
      run: async ({ sessionId, ...args }, signal) => {
        const on = await this.find(sessionId);
        try {
          return await run(on, args as Parameters<typeof run>[1], signal);
        } catch (error) {
          const isOver = error instanceof LeaseExpiredError || error instanceof SessionClosedError;
          throw isOver ? await this.#expired(sessionId, clockSays(error.reason) ?? error.message) : error;
        }
      },
    });
  }

  allow(given: readonly string[] = []): string[] {
    return parseAllow(given, {
      name: "allow",
      isRequired: true,
      isLoopbackAllowed: this.limits.allowLoopbackEgress,
      loopbackHint: "start the server with --allow-loopback-egress",
      ceiling: this.limits.allowCeiling,
    });
  }

  /** Without a wish, all that belong to a site the session may reach. */
  #secretsFor(allow: readonly string[], wanted?: readonly string[]): readonly RegisterLeaseSecretRequest[] {
    const { secrets = [] } = this.limits;
    const isOfUse = ({ allowedOrigins }: RegisterLeaseSecretRequest) =>
      allowedOrigins.some((raw) => covers(allow, originOf(raw) ?? "*"));
    if (!wanted) return secrets.filter(isOfUse);
    return [...new Set(wanted)].map((name) => {
      const secret = secrets.find((one) => one.name === name);
      if (!secret) {
        const hint = secrets.length ? "" : " (server has no --secrets-file)";
        throw new CliError(
          "unknown_secret",
          `Unknown preloaded secret handle ${JSON.stringify(name)}${hint}`,
        );
      }
      if (isOfUse(secret)) return secret;
      throw new CliError(
        "secret_origin_refused",
        `Secret handle "${name}" has no origin overlapping this session's allow-list`,
      );
    });
  }

  async open(request: OpenRequest): Promise<ToolResult> {
    assertWebUrl(request.url);
    const allow = this.allow(request.allow);
    const secrets = this.#secretsFor(allow, request.secrets);
    await this.sweep();
    const { maxSessions = DEFAULT_MAX_SESSIONS } = this.limits;
    if (this.size + this.#opening.size >= maxSessions)
      throw new CliError(
        "session_cap_reached",
        `Session cap reached (${maxSessions}); close one with browser_close`,
      );
    const opening = this.#start(request, allow, secrets);
    this.#opening.add(opening);
    try {
      return await opening;
    } finally {
      this.#opening.delete(opening);
    }
  }

  async #start(
    {
      url,
      interactive,
      stripResources,
      readOnly,
      maxBytes,
      enablePdfViewer,
      extensionIds,
      ...request
    }: OpenRequest,
    allow: string[],
    secrets: readonly RegisterLeaseSecretRequest[],
  ): Promise<ToolResult> {
    const { defaultStealth = {}, allowDynamicMutations = false } = this.limits;
    const { looks, ttlMs = DEFAULT_TTL_MS } = request;
    const asked = normalizeSessionStealth(looks);
    const usual = normalizeSessionStealth(looks.stealth === false ? {} : defaultStealth);
    const stripResourceTypes: EgressPolicy["stripResourceTypes"] = stripResources
      ? ["image", "media", "font"]
      : undefined;
    const egressPolicy = { stripResourceTypes, maxBytes, readOnly };
    const session = await this.browser.open({
      allow,
      egressPolicy,
      enableDownloads: true,
      enablePdfViewer,
      extensionIds,
      ttlMs,
      persona: asked.persona ?? usual.persona,
      humanize: asked.humanize ?? usual.humanize,
    });
    try {
      for (const { name, value, ...scope } of secrets) await session.registerSecret(name, value, scope);
      const navigation = aboutNavigation(await session.goto(url));
      const page = await session.snapshot({ diff: false, interactive });
      const policy = { ...policyFor(allow), ...egressPolicy };
      const opened = new McpSession(session, policy, allowDynamicMutations, this.onToolsChange);
      const { id: sessionId, capabilities } = opened;
      const { id, preset, geo } = session.persona ?? {};
      const about = {
        sessionId,
        ok: navigation.outcome === "ok",
        ...navigation,
        ...aboutPage(page),
        persona: id && { id, preset, geo },
        capabilities: summarizeSessionCapabilities(capabilities),
      };
      const shown = await opened.show(about, page);
      this.#open.set(sessionId, opened);
      return shown;
    } catch (error) {
      await session.close().catch(ignored("mcp: failed open"));
      throw error;
    }
  }

  /** Undefined when there is none. */
  async close(id: string): Promise<RetirementReceipt | undefined> {
    const found = this.#open.get(id);
    this.#open.delete(id);
    return found?.close();
  }

  shutdown(): Promise<void> {
    this.#closing ??= (async () => {
      const all = this.all;
      this.#open.clear();
      await Promise.allSettled(all.map((one) => one.close()));
      await this.#browser?.close();
      await Promise.allSettled(this.#opening);
    })();
    return this.#closing;
  }
}

export const aboutPage = ({ url, title, snapshotId, nodes, truncated }: PageSnapshot) => ({
  url,
  title,
  snapshotId,
  refCount: Object.keys(nodes).length,
  truncated,
});
/** How it ended, and why when the page did not load. */
export const aboutNavigation = ({ receipt: { outcome, detail }, status }: NavigateResult) => ({
  outcome,
  detail,
  status,
});
