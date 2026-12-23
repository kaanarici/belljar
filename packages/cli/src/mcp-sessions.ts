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
  isRefused,
  LeaseExpiredError,
  type NavigateResult,
  normalizeSessionStealth,
  overBecause,
  type RegisterLeaseSecretRequest,
  type RetirementReceipt,
  type SessionStealthOptions,
} from "@belljar/contracts";

import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  type PageSnapshot,
  SessionClosedError,
} from "@belljar/sdk";
import type { LiveViewEndpoint, SessionTraceHandle } from "@belljar/sdk/internal";
import { isOfUse, parseAllow, policyFor } from "./allow.ts";
import { CliError } from "./command.ts";
import { SiteTools } from "./mcp-site-tools.ts";
import {
  answer,
  bool,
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
/** How much of a page an answer brings that nobody asked for. */
const UNASKED_CHARS = 2_000;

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
  /** The page is wanted with the answer: all of it, or its controls. */
  readonly snapshot?: boolean;
  readonly interactive?: boolean;
  readonly stripResources?: boolean;
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly enablePdfViewer?: boolean;
  readonly extensionIds?: readonly string[];
  readonly secrets?: readonly string[];
  readonly profile?: string;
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
  /** Part of the page was left out of an answer, so what changed since would not tell all that is new. */
  hasUnread = false;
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

  /** What there is to know of a page, and then the page itself. Unasked, no more of it than is short. */
  async show(about: object, page?: PageSnapshot, isAsked = true): Promise<ToolResult> {
    this.url = page?.url ?? this.url;
    await this.site.refresh(page?.webMcpTools);
    const { tree = "", diffMode } = page ?? {};
    const isWhole = isAsked || tree.length <= UNASKED_CHARS;
    const isDiff = diffMode === "diff";
    if (page) this.hasUnread = !isWhole || (isDiff && this.hasUnread);
    // At the end of a line, if there is one.
    const end = tree.lastIndexOf("\n", UNASKED_CHARS);
    const cut = isDiff && !isWhole ? tree.slice(0, end > 0 ? end : UNASKED_CHARS) : undefined;
    const note = isWhole
      ? undefined
      : `${isDiff ? "Only the first changes are" : "A long page, not"} shown. browser_snapshot reads it`;
    const { expiresInMs } = this;
    return answer(
      { ...about, ...this.site.news(), expiresInMs, treeChars: page && tree.length, note },
      page && (isWhole ? tree : cut),
    );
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

/** What a session says when its browser, or its lease, is over. */
const ENDED = ["CDP_CONNECTION_CLOSED", "LEASE_EXPIRED", "session_closed", "lease_lost", "not_found"];
const SESSION_ID = text();

/** For tools that change the page. Left out, they show what changed, as far as that is short. */
export const SNAPSHOT = bool("true: whole page, false: none, default: short changes");
export const LOOKS: Readonly<Record<string, "none" | "diff" | "full">> = {
  true: "full",
  false: "none",
  undefined: "diff",
};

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
    this.#browser ??=
      create?.() ?? createBrowser({ endpoint: "", warmPoolSize: 0, maxConcurrent: maxSessions });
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
    if (!found)
      throw new CliError(
        "unknown_session",
        `Unknown sessionId "${id}". browser_sessions lists those that are open, and browser_open starts one`,
      );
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
          const result = await run(on, args as Parameters<typeof run>[1], signal);
          if (result.isError) await this.#assertThere(on);
          return result;
        } catch (error) {
          await this.#assertOpen(on, error);
          await this.#assertThere(on);
          throw error;
        }
      },
    });
  }
  /** Throws if the clock or the machine has ended the session. */
  async #assertOpen({ id }: McpSession, error: unknown): Promise<void> {
    const isOver = error instanceof LeaseExpiredError || error instanceof SessionClosedError;
    const why = isOver ? overBecause(error.reason) : undefined;
    if (why) await this.#expired(id, why);
  }
  /** After a failure: what else it says does not matter when the browser is gone. */
  async #assertThere(on: McpSession): Promise<void> {
    try {
      await on.session.tabs();
    } catch (error) {
      await this.#assertOpen(on, error);
      const { code, retryable } = error as { code?: unknown; retryable?: unknown };
      const isUnreachable = code === "endpoint_unavailable";
      if (isUnreachable && !retryable) {
        await this.close(on.id).catch(ignored("mcp: lost server"));
        throw new CliError(
          "session_lost",
          `The Belljar server is gone, so session "${on.id}" ended. Start a new one with browser_open`,
        );
      }
      if (isUnreachable || isRefused(error))
        throw new CliError(
          "endpoint_unavailable",
          `The Belljar server does not answer, so nobody can say whether session "${on.id}" is still there. Try again, or start a new one with browser_open`,
        );
      if (!ENDED.includes(String(code))) return;
      await this.close(on.id).catch(ignored("mcp: lost session"));
      throw new CliError(
        "session_lost",
        `Its browser is gone, so session "${on.id}" ended. Start a new one with browser_open`,
      );
    }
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
    if (!wanted) return secrets.filter((secret) => isOfUse(allow, secret));
    return [...new Set(wanted)].map((name) => {
      const secret = secrets.find((one) => one.name === name);
      if (!secret) {
        throw unknownSecret(
          name,
          secrets.map((one) => one.name),
        );
      }
      if (isOfUse(allow, secret)) return secret;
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
      snapshot: isWanted = interactive,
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
    const { looks, profile, ttlMs = DEFAULT_TTL_MS } = request;
    const asked = normalizeSessionStealth(looks);
    const usual = normalizeSessionStealth(looks.stealth === false ? {} : defaultStealth);
    const stripResourceTypes: EgressPolicy["stripResourceTypes"] = stripResources
      ? ["image", "media", "font"]
      : undefined;
    const egressPolicy = { stripResourceTypes, maxBytes, readOnly };
    const session = await this.browser.open({
      allow,
      egressPolicy,
      enablePdfViewer,
      extensionIds,
      ttlMs,
      profile,
      persona: asked.persona ?? usual.persona,
      humanize: asked.humanize ?? usual.humanize,
    });
    try {
      for (const { name, value, ...scope } of secrets) await session.registerSecret(name, value, scope);
      const navigation = aboutNavigation(await session.goto(url).catch(withoutPage));
      // Also when nobody wants to read it: it has the title, and later answers tell what changed since.
      const page = await session.snapshot({ diff: false, interactive });
      const policy = { ...policyFor(allow), ...egressPolicy };
      const opened = new McpSession(session, policy, allowDynamicMutations, this.onToolsChange);
      const { id: sessionId } = opened;
      const { id, preset, geo } = session.persona ?? {};
      const { url: arrived, title } = page;
      const about = {
        sessionId,
        ok: navigation.outcome === "ok",
        ...navigation,
        url: arrived,
        title,
        readOnly,
        persona: id && { id, preset, geo },
        profile: session.profile && { name: session.profile.name, isNew: session.profile.isNew },
        secrets: secrets.length ? secrets.map(({ name }) => name) : undefined,
      };
      if (isWanted) {
        const shown = await opened.show({ ...about, ...aboutPage(page) }, page);
        this.#open.set(sessionId, opened);
        return shown;
      }
      opened.url = arrived;
      opened.hasUnread = true;
      await opened.site.refresh(page.webMcpTools);
      this.#open.set(sessionId, opened);
      return answer({ ...about, treeChars: page.tree.length, expiresInMs: opened.expiresInMs });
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

/** A secret goes by its name, and the names are no secret. */
export function unknownSecret(name: string, known: readonly string[]): CliError {
  const hint = known.length
    ? `This session has ${known.join(", ")}`
    : "It has none: the operator lists them in a file for belljar mcp --secrets-file";
  return new CliError("unknown_secret", `No secret ${JSON.stringify(name)} for this session. ${hint}`);
}

export const aboutPage = ({ url, title, snapshotId, nodes, truncated }: PageSnapshot) => ({
  url,
  title,
  snapshotId,
  refCount: Object.keys(nodes).length,
  truncated,
});
/** How it ended, and why when the page did not load. */
type Navigation = Pick<NavigateResult, "receipt" | "status" | "isLoading">;
export const aboutNavigation = ({ receipt: { outcome, detail }, status, isLoading }: Navigation) => ({
  outcome,
  detail,
  status,
  isLoading,
});
/** A site that was too slow leaves a session that can try again, or go somewhere else. */
function withoutPage(error: unknown): Navigation {
  const { receipt } = Object(error) as { receipt?: Navigation["receipt"] };
  if (receipt?.refusalReason === "timed_out") return { receipt };
  throw error;
}
