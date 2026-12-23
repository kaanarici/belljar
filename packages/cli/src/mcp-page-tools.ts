// SPDX-License-Identifier: Apache-2.0
// MCP tools for sessions and their pages.
import {
  type DecodeResult,
  decodeHumanizeInput,
  decodePersonaInput,
  decodeStealthInput,
  durationText,
  type HandoffReason,
  hasFailed,
  ignored,
  MAX_EXTENSIONS_PER_LEASE,
  PAGE_OPS,
  type PageOp,
  type PageOpField,
  PERSONA_PRESET_NAMES,
  type SnapshotCatalogInput,
  summarizeSessionCapabilities,
  type WatchCatalogInput,
  WIRE_LIMITS,
} from "@belljar/contracts";

import {
  type FetchOutputFormat,
  fetchPage,
  MAX_FETCH_MAX_BYTES,
  type NetworkRequestPart,
} from "@belljar/sdk";
import { policyFor } from "./allow.ts";
import { CliError } from "./command.ts";
import {
  aboutPage,
  assertWebUrl,
  DEFAULT_TTL_MS,
  isFreed,
  type McpSession,
  type McpSessions,
  type Review,
} from "./mcp-sessions.ts";
import { compactRun, parseStep, stepsSchema } from "./mcp-steps.ts";
import {
  adding,
  answer,
  answerOf,
  bool,
  changing,
  type Fields,
  invalid,
  looking,
  loose,
  oneOf,
  type Tool,
  text,
  texts,
  tool,
  whole,
} from "./mcp-tool.ts";

const NAVIGATION = { waitUntil: "load", timeoutMs: 30_000 } as const;
const HUMANIZE = "(boolean or { speed?, seed?, pointer?, keyboard?, scroll? })";

function decoded<T>(name: string, decode: (raw: unknown) => DecodeResult<T>, raw: unknown): T | undefined {
  if (raw === undefined) return undefined;
  const result = decode(raw);
  if (result.ok) return result.value;
  throw invalid(`Invalid ${name}: ${result.reason}`);
}

function openTool(sessions: McpSessions, ceiling: readonly string[]): Tool {
  const how = ceiling.length
    ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it`
    : 'allow must list origins (or "*" for public internet)';
  return tool({
    name: "browser_open",
    description: `Open a fresh, isolated Chrome session, navigate to url, and return metadata JSON followed by the page as text, in reading order with @eN refs, as a second text block. Egress is deny-by-default: ${how}; private, loopback, and metadata IPs stay blocked.`,
    fields: {
      url: text("Absolute http(s) URL"),
      interactive: bool("Only show controls and their ancestors. Omit to read status text."),
      allow: texts('Allowed origins, or ["*"]', { minItems: 1 }),
      stripResources: bool("Block images, media, and fonts"),
      readOnly: bool("Read-only egress: only GET/HEAD/OPTIONS leave the browser; writes are refused"),
      enablePdfViewer: bool(
        "Chrome's built-in PDF viewer (default true); false downloads application/pdf pages for browser_downloads",
      ),
      extensionIds: texts(
        "Uploaded confined MV3 extension ids to load (max 8; upload with `belljar extension upload`)",
        { maxItems: MAX_EXTENSIONS_PER_LEASE },
      ),
      secrets: texts(
        "Optional subset of operator-preloaded secret handle names to bind to this session; defaults to secrets overlapping allow",
      ),
      maxBytes: whole(1, undefined, "Egress byte budget for the session"),
      ttlMs: whole(
        1_000,
        WIRE_LIMITS.MAX_TTL_MS,
        `Session lifetime in ms (default ${DEFAULT_TTL_MS}). It ends sooner after ${durationText(WIRE_LIMITS.SESSION_IDLE_MS)} without use`,
      ),
      stealth: loose(
        "Enable host-coherent persona ('auto') plus humanized input physics (true, false, or { persona, humanize })",
        ...["boolean", "object"],
      ),
      persona: loose(
        `Persona preset (${PERSONA_PRESET_NAMES.join("|")}) or PersonaOptions object ({ preset?, geo?, seed?, locale?, timeZone?, colorScheme?, viewport?, screen?, windowPosition?, hardwareConcurrency? })`,
        ...["string", "object"],
      ),
      humanize: loose(`Default human input physics for this session ${HUMANIZE}`, "boolean", "object"),
    },
    needs: ceiling.length ? ["url"] : ["url", "allow"],
    hints: { title: "Open browser session", destructiveHint: false, openWorldHint: true },
    run: ({ stealth, persona, humanize, ...request }) => {
      const looks = {
        stealth: decoded("stealth", decodeStealthInput, stealth),
        persona: decoded("persona", decodePersonaInput, persona),
        humanize: decoded("humanize", decodeHumanizeInput, humanize),
      };
      return sessions.open({ ...request, url: request.url ?? "", looks });
    },
  });
}

/** Its fields are those of the HTTP and CLI forms. */
function readTool<T>(
  sessions: McpSessions,
  op: PageOp,
  read: (on: McpSession, args: T) => ReturnType<Tool["call"]>,
): Tool {
  const { title, description, fields } = PAGE_OPS[op];
  const offered = Object.entries<PageOpField>(fields)
    .filter(([, { mcp }]) => mcp)
    .map(([name, { type, min = 0, max, description }]) => [
      name,
      type === "integer" ? whole(min, max, description) : { type, description },
    ]);
  return sessions.tool<Fields>({
    name: `browser_${op}`,
    description,
    fields: Object.fromEntries(offered),
    hints: looking(title),
    run: (on, args) => read(on, args as T),
  });
}

const actTool = (sessions: McpSessions, allowEval: boolean): Tool =>
  sessions.tool({
    name: "browser_act",
    description:
      "Optionally navigate (gotoUrl), then run action steps (click, hover, fill, type, press, select, scroll, back, forward, upload, waitFor, extract, goto). Returns per-step receipts as JSON, then the snapshot diff as a raw text block. The result is an error when a step was refused or failed. A click that opens a tab names it in openedTab.",
    fields: {
      gotoUrl: text("Navigate here before running steps"),
      steps: stepsSchema(allowEval),
      humanize: loose(`Override session human input physics for this call ${HUMANIZE}`, "boolean", "object"),
    },
    hints: changing("Act on page"),
    async run(on, { gotoUrl, steps: raw = [], humanize }) {
      const { session } = on;
      try {
        const steps = (raw as unknown[]).map((step, i) => parseStep(step, i, allowEval));
        if (!steps.length && gotoUrl === undefined) throw invalid("Provide steps and/or gotoUrl");
        const how = decoded("humanize", decodeHumanizeInput, humanize);
        const went = gotoUrl === undefined ? undefined : await session.goto(gotoUrl, NAVIGATION);
        const { url, status, receipt } = went ?? {};
        const navigation = receipt && { url, outcome: receipt.outcome, status };
        const run = steps.length
          ? await session.run(steps, { returnSnapshot: "diff", throwOnRefusal: false, humanize: how })
          : undefined;
        const page = run ? run.snapshot : await session.snapshot({ diff: true });
        on.url = run?.url ?? on.url;
        const about = run ? compactRun(run) : { ok: receipt?.outcome === "ok" };
        const snapshot = page && { snapshotId: page.snapshotId, diffMode: page.diffMode };
        return answerOf(!!run && hasFailed(run), await on.show({ ...about, navigation, snapshot }, page));
      } catch (error) {
        // To accept the next dialog was meant for this call, also when it did not get far.
        if (on.hasOneShotDialog) await session.setDialogPolicy("dismiss").catch(ignored("mcp: dialog"));
        throw error;
      } finally {
        on.hasOneShotDialog = false;
      }
    },
  });

const dialogTool = (sessions: McpSessions): Tool =>
  sessions.tool({
    name: "browser_dialog",
    description:
      "Native alert/confirm/prompt dialogs never block: they are dismissed by default. Set the answer before the step that opens a dialog. accept answers only the next dialog (later ones are dismissed) unless persist is true; promptText fills a prompt; dismiss restores the default; list returns the dialogs answered so far. browser_act also reports dialogs its steps triggered.",
    fields: {
      action: oneOf(["accept", "dismiss", "list"]),
      promptText: text("For accept: text entered into prompt() dialogs"),
      persist: bool("For accept: keep accepting every later dialog instead of only the next one"),
    },
    needs: ["action"],
    hints: { title: "Handle dialogs", destructiveHint: false, openWorldHint: false },
    async run(on, { action, promptText, persist = false }) {
      if ((promptText !== undefined || persist) && action !== "accept")
        throw invalid('promptText and persist only apply to action "accept"');
      const once = persist ? undefined : true;
      if (action === "dismiss") await on.session.setDialogPolicy(action);
      if (action === "accept") await on.session.setDialogPolicy({ accept: true, promptText, once });
      if (action !== "list") on.hasOneShotDialog = action === "accept" && !persist;
      return answer({ action, dialogs: await on.session.dialogs() });
    },
  });

const tabsTool = (sessions: McpSessions): Tool =>
  sessions.tool({
    name: "browser_tabs",
    description:
      "Manage tabs: list (default), new (optional url), switch (targetId), or close (targetId). Returns the tab list afterwards.",
    fields: {
      action: oneOf(["list", "new", "switch", "close"]),
      url: text("For new: URL to open (must be allowed by the session)"),
      targetId: text("For switch/close: tab targetId from list"),
    },
    hints: { title: "Manage tabs", destructiveHint: false, openWorldHint: true },
    async run(on, { action = "list", url, targetId }) {
      if (action === "new") await on.session.newTab(url);
      else if (action !== "list" && !targetId) throw invalid(`action "${action}" requires targetId`);
      else if (action === "switch") await on.session.switchTab(targetId ?? "");
      else if (action === "close") await on.session.closeTab(targetId ?? "");
      const tabs = await on.session.tabs();
      on.url = tabs.find(({ active }) => active)?.url ?? on.url;
      return answer({ action, tabs, expiresInMs: on.expiresInMs });
    },
  });

const PARTS: readonly NetworkRequestPart[] = [
  "summary",
  "request_headers",
  "response_headers",
  "response_body",
];
const networkTools = (sessions: McpSessions): Tool[] => [
  sessions.tool({
    name: "browser_network_requests",
    description:
      "List captured network requests as compact summaries. Use browser_network_request for details.",
    fields: {
      urlPattern: text("Case-insensitive URL substring"),
      resourceType: text("e.g. document, xhr, fetch, image, script"),
      statusMin: whole(0),
      statusMax: whole(0),
      onlyFailed: bool(),
      limit: whole(1, 500),
    },
    hints: looking("List network requests"),
    run: async ({ session }, filter) => answer(session.listNetworkRequests(filter)),
  }),
  sessions.tool({
    name: "browser_network_request",
    description:
      "Read one part of a captured request: summary, request_headers, response_headers, or response_body.",
    fields: { requestId: text(), part: oneOf(PARTS), maxBodyChars: whole(0, 1_000_000) },
    needs: ["requestId", "part"],
    hints: looking("Inspect network request"),
    async run({ session }, { requestId, part, maxBodyChars }) {
      const found = session.inspectNetworkRequest(requestId, part, { maxBodyChars });
      if (found) return answer(found);
      throw invalid(`Unknown requestId "${requestId}" (see browser_network_requests)`);
    },
  }),
];

const REASONS = [
  "manual",
  "auth_required",
  "interactive_challenge",
  "security_block",
] as const satisfies HandoffReason[];
const NOT_APPROVED =
  "The person has not returned control. Ask them to press Return control (or Resume) on the review page, or start another review. Only they can do this.";
const isExpired = ({ view }: Review) => Date.now() >= view.expiresAtMs;

const yieldTool = (sessions: McpSessions): Tool =>
  sessions.tool({
    name: "browser_yield",
    description:
      "Pause automation for human-in-the-loop gate resolution (CAPTCHA, login, 2FA, payment) and return a viewer URL for the person. resume works only after they press Return control (or Resume) on that page; until then it answers waiting_for_person and the session stays paused, also after cancel.",
    fields: {
      action: oneOf(["start", "status", "resume", "cancel"], 'Handoff action (default: "start")'),
      reason: oneOf(REASONS, 'Pause reason for start (default: "manual")'),
      ttlMs: whole(1_000, WIRE_LIMITS.MAX_TTL_MS, "Viewer URL lifetime in ms"),
    },
    hints: { title: "Human handoff", destructiveHint: false, openWorldHint: false },
    async run(on, { action = "start", reason = "manual", ttlMs }) {
      const handoff = on.session.handoff();
      const isPaused = () => handoff.state === "paused_for_human";
      const tell = (more: object, review?: Review) => {
        const { url, expiresAtMs } = review?.view ?? {};
        const endpointStatus = review && (isExpired(review) ? "expired" : "paused");
        const page = { reason: review?.reason, url, viewerUrl: url, expiresAtMs, endpointStatus };
        const { id: sessionId, expiresInMs } = on;
        return answer({ sessionId, ...page, ...more, state: handoff.state, expiresInMs });
      };
      const review = await on.review?.catch(ignored("mcp: review"));
      if (action === "status") return tell({ active: isPaused() && !!review && !isExpired(review) }, review);
      if (action === "resume") {
        if (isPaused() && !(await isFreed(handoff.resume())))
          return tell({ status: "waiting_for_person", hint: NOT_APPROVED }, review);
        await on.endReview();
        return tell({ status: "resumed" });
      }
      if (action === "cancel") {
        await on.endReview();
        const isFree = !isPaused() || (await isFreed(handoff.cancel()));
        return tell({ status: "cancelled", hint: isFree ? undefined : NOT_APPROVED });
      }
      if (review && (isExpired(review) || !isPaused())) await on.endReview();
      on.review ??= on.startReview(reason, ttlMs);
      const starting = on.review;
      try {
        return tell({ status: "paused", handoffState: handoff.state }, await starting);
      } catch (error) {
        if (on.review === starting) on.review = undefined;
        throw error;
      }
    },
  });

export const pageTools = (
  sessions: McpSessions,
  { ceiling, allowEval }: { ceiling: readonly string[]; allowEval: boolean },
): Tool[] => [
  openTool(sessions, ceiling),
  readTool<SnapshotCatalogInput & { diffOnly?: boolean }>(
    sessions,
    "snapshot",
    async (on, { diffOnly: diff = false, ...options }) => {
      const page = await on.session.snapshot({ ...options, diff });
      if (!page.searchMatch) return on.show({ ...aboutPage(page), diffMode: page.diffMode }, page);
      const { matchText, ...found } = page.searchMatch;
      await on.site.refresh();
      const { expiresInMs } = on;
      const about = { snapshotId: page.snapshotId, ...found, expiresInMs, treeChars: matchText.length };
      return answer(about, matchText);
    },
  ),
  readTool<WatchCatalogInput>(sessions, "watch", async (on, args) =>
    answer({ ...(await on.session.watchPoll(args)), expiresInMs: on.expiresInMs }),
  ),
  actTool(sessions, allowEval),
  sessions.tool({
    name: "browser_screenshot",
    description:
      "Capture a PNG screenshot of the current viewport. A striped box covers each place where a registered secret can be read.",
    hints: looking("Screenshot"),
    async run({ session }) {
      const data = Buffer.from(await session.screenshot()).toString("base64");
      return { content: [{ type: "image", data, mimeType: "image/png" }] };
    },
  }),
  tabsTool(sessions),
  dialogTool(sessions),
  ...networkTools(sessions),
  sessions.tool({
    name: "browser_detect_handoff",
    description: "Classify whether the page is a challenge, login wall, or block that needs a human handoff.",
    hints: looking("Detect handoff"),
    run: async ({ session }) => answer(await session.detectHandoff()),
  }),
  yieldTool(sessions),
  sessions.tool({
    name: "browser_call",
    description:
      "Invoke a discovered site API or WebMCP form tool by short name or <sessionId>__<tool> from dynamicTools without requiring dynamic tool list reloads.",
    fields: {
      tool: text("Discovered tool name (short name or <sessionId>__<tool> from dynamicTools)"),
      args: loose("Arguments for the discovered tool"),
    },
    needs: ["tool"],
    hints: { title: "Call site tool", destructiveHint: true, openWorldHint: true },
    run: ({ site }, { tool: name, args }, signal) => site.call(name.trim(), args, signal),
  }),
  tool({
    name: "browser_sessions",
    description: "List active browser sessions with the features each one cannot use.",
    hints: looking("List sessions"),
    run: async () => {
      await sessions.sweep();
      return answer(
        sessions.all.map(({ id: sessionId, url, createdAtMs, expiresInMs, capabilities }) => ({
          sessionId,
          url,
          createdAtMs,
          expiresInMs,
          capabilities: summarizeSessionCapabilities(capabilities),
        })),
      );
    },
  }),
  sessions.tool({
    name: "browser_capabilities",
    description:
      "Which session features MCP tools can use on this session (dialogs, tabs, handoff, humanize) and why the rest are unavailable.",
    hints: looking("Session capabilities"),
    run: async ({ capabilities }) => answer(capabilities),
  }),
  tool({
    name: "browser_close",
    description: "Close a session and reap its Chrome process. Closing an unknown session is a no-op.",
    fields: { sessionId: text("Session id from browser_open") },
    needs: ["sessionId"],
    hints: { title: "Close session", idempotentHint: true, openWorldHint: false },
    async run({ sessionId }) {
      const closed = await sessions.close(sessionId);
      return closed
        ? answer({ sessionId, closed: true, outcome: closed.outcome })
        : answer({ sessionId, closed: false, reason: "unknown_session" });
    },
  }),
];

const FORMATS: readonly FetchOutputFormat[] = ["markdown", "text", "html", "json"];

/** Needs no session, and no browser. */
export function fetchTool(sessions: McpSessions, ceiling: readonly string[], isRemote: boolean): Tool {
  const how = ceiling.length
    ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it.`
    : 'allow must list origins (or "*" for public internet).';
  return tool({
    name: "browser_fetch",
    description: `Fetch a URL directly to markdown, text, html, or json without launching Chrome, enforcing SSRF guards and egress allow-lists. ${how} Returns metadata JSON followed by the raw fetched content as a second text block.`,
    fields: {
      url: text("Absolute http(s) URL"),
      allow: texts('Allowed origins, or ["*"]', { minItems: 1 }),
      format: oneOf(FORMATS, "Output format (default: markdown)"),
      readOnly: bool("Refuse non-GET/HEAD HTTP methods"),
      profileId: text("Remote encrypted profile id for cookie injection (requires remote endpoint)"),
      maxBytes: whole(1, MAX_FETCH_MAX_BYTES, "Maximum response body size in bytes"),
      timeoutMs: whole(1, 120_000, "Request timeout in milliseconds"),
    },
    needs: ceiling.length ? ["url"] : ["url", "allow"],
    hints: { ...adding("Fetch URL without browser", true), readOnlyHint: true },
    async run({ url = "", allow: given, profileId, ...how }) {
      assertWebUrl(url);
      const allow = sessions.allow(given);
      const { allowPublicInternet, allowedOrigins = [], allowLoopbackOrigins } = policyFor(allow);
      if (profileId && !isRemote)
        throw new CliError(
          "profile_store_unavailable",
          "profileId requires a remote endpoint or configured profile store",
        );
      const {
        content,
        headers: _,
        json: _json,
        ...about
      } = isRemote
        ? await sessions.browser.fetch(url, {
            ...how,
            profile: profileId,
            allowPublicInternet,
            allowedOrigins,
            allowLoopbackOrigins,
          })
        : await fetchPage(url, {
            ...how,
            allowedOrigins: allowPublicInternet ? [...allowedOrigins, "*"] : allowedOrigins,
            allowLoopbackOrigins,
          });
      return answer({ ...about, contentChars: content.length }, content);
    },
  });
}
