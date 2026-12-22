import { debuglog } from "node:util";
import {
  CATALOG_MCP_TOOLS,
  type CatalogMcpToolSpec,
  decodeHumanizeInput,
  durationText,
  PERSONA_PRESET_NAMES,
  summarizeSessionCapabilities,
  WIRE_LIMITS,
} from "@belljar/contracts";
import {
  bool,
  enumStr,
  integer,
  interactive,
  networkParts,
  parseStep,
  readOnly,
  sessionSchema,
  stepItemSchema,
  toggle,
} from "./mcp-actions.ts";
import * as McpRegistry from "./mcp-registry.ts";
import {
  callSiteTool,
  compactRun,
  dynamicSummary,
  type JsonSchema,
  objectSchema,
  opt,
  str,
  type ToolDef,
  ToolError,
  textResult,
  treeResult,
} from "./mcp-tools.ts";
import { HANDOFF_REASONS, runBrowserYield } from "./mcp-yield.ts";

export function openTool(reg: McpRegistry.SessionRegistry): ToolDef {
  const { ceiling } = reg;
  return {
    name: "browser_open",
    description: `Open a fresh, isolated Chrome session, navigate to url, and return metadata JSON followed by the raw accessibility tree as a second text block. Egress is deny-by-default: ${
      ceiling
        ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it`
        : 'allow must list origins (or "*" for public internet)'
    }; private, loopback, and metadata IPs stay blocked.`,
    inputSchema: objectSchema(
      {
        url: str("Absolute http(s) URL"),
        interactive,
        allow: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: 'Allowed origins, or ["*"]',
        },
        stripResources: bool("Block images, media, and fonts"),
        readOnly: bool("Read-only egress: only GET/HEAD/OPTIONS leave the browser; writes are refused"),
        enablePdfViewer: bool(
          "Chrome's built-in PDF viewer (default true); false downloads application/pdf pages for browser_downloads",
        ),
        extensionIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 8,
          description:
            "Uploaded confined MV3 extension ids to load (max 8; upload with `belljar extension upload`)",
        },
        engineLabel: str(
          "Optional custom engine slot label ([A-Za-z0-9][A-Za-z0-9._-]{0,63}) for fleet/daemon affinity",
        ),
        secrets: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional subset of operator-preloaded secret handle names to bind to this session; defaults to secrets overlapping allow",
        },
        maxBytes: integer(1, undefined, "Egress byte budget for the session"),
        ttlMs: integer(
          1_000,
          WIRE_LIMITS.MAX_TTL_MS,
          `Session lifetime in ms (default ${McpRegistry.DEFAULT_MCP_TTL_MS}). It ends sooner after ${durationText(WIRE_LIMITS.SESSION_IDLE_MS)} without use`,
        ),
        stealth: toggle(
          "Enable host-coherent persona ('auto') plus humanized input physics (true, false, or { persona, humanize })",
        ),
        persona: {
          type: ["string", "object"],
          description: `Persona preset (${PERSONA_PRESET_NAMES.join("|")}) or PersonaOptions object ({ preset?, geo?, seed?, locale?, timeZone?, colorScheme?, viewport?, screen?, windowPosition?, hardwareConcurrency? })`,
        },
        humanize: toggle(
          "Default human input physics for this session (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
        ),
      },
      ceiling ? ["url"] : ["url", "allow"],
    ),
    annotations: { title: "Open browser session", destructiveHint: false, openWorldHint: true },
    run: (args) => reg.openSession(args),
  };
}

function toMcpJsonSchema(spec: CatalogMcpToolSpec["inputSchema"]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  for (const [k, prop] of Object.entries(spec.properties)) {
    properties[k] = {
      type: prop.type,
      description: prop.description,
      ...(prop.enum ? { enum: [...prop.enum] } : {}),
      ...(prop.minimum !== undefined ? { minimum: prop.minimum } : {}),
      ...(prop.maximum !== undefined ? { maximum: prop.maximum } : {}),
    };
  }
  return {
    type: "object",
    properties,
    required: [...spec.required],
    additionalProperties: false,
  };
}

function catalogObservationTools(reg: McpRegistry.SessionRegistry): ToolDef[] {
  const { withSession, refreshDynamic } = reg;
  return CATALOG_MCP_TOOLS.map((spec): ToolDef => {
    const inputSchema = toMcpJsonSchema(spec.inputSchema);
    const annotations = readOnly(spec.title);
    if (spec.op === "snapshot") {
      return {
        name: spec.name,
        description: spec.description,
        inputSchema,
        annotations,
        run: withSession(async (session, args, entry) => {
          const search = args.str("search");
          const snapshotOptions = {
            ...opt("maxNodes", args.num("maxNodes")),
            ...opt("interactive", args.bool("interactive")),
          };
          if (search !== undefined) {
            const found = await session.searchSnapshot(search, {
              ...opt("contextLines", args.num("contextLines")),
              snapshotOptions,
            });
            await refreshDynamic(args.need("sessionId"), entry);
            const { matchText, ...meta } = found;
            return treeResult({ ...meta, expiresInMs: McpRegistry.expiresInMs(entry) }, matchText);
          }
          const snap = await session.snapshot({
            ...snapshotOptions,
            diff: args.bool("diffOnly") === true,
          });
          entry.url = snap.url;
          await refreshDynamic(args.need("sessionId"), entry, snap.webMcpTools);
          return treeResult({ ...McpRegistry.snapshotMeta(entry, snap), diffMode: snap.diffMode }, snap.tree);
        }),
      };
    }
    return {
      name: spec.name,
      description: spec.description,
      inputSchema,
      annotations,
      run: withSession(async (session, args, entry) => {
        const result = await session.watchPoll({
          ...opt("after", args.num("after")),
          ...opt("limit", args.num("limit")),
          ...opt("waitMs", args.num("waitMs")),
          ...opt("pollIntervalMs", args.num("pollIntervalMs")),
          ...opt("debounceMs", args.num("debounceMs")),
          ...opt("query", args.str("query")),
          ...opt("budgetTokens", args.num("budgetTokens")),
          ...opt("interactive", args.bool("interactive")),
        });
        return textResult({ ...result, expiresInMs: McpRegistry.expiresInMs(entry) });
      }),
    };
  });
}

export function pageTools(reg: McpRegistry.SessionRegistry, allowEval: boolean): ToolDef[] {
  const { withSession, refreshDynamic } = reg;
  return [
    ...catalogObservationTools(reg),
    {
      name: "browser_act",
      description:
        "Optionally navigate (gotoUrl), then run action steps (click, hover, fill, type, press, select, scroll, back, forward, upload, waitFor, extract, goto). Returns per-step receipts as JSON, then the snapshot diff as a raw text block.",
      inputSchema: sessionSchema({
        gotoUrl: str("Navigate here before running steps"),
        steps: { type: "array", items: stepItemSchema(allowEval) },
        humanize: toggle(
          "Override session human input physics for this call (boolean or { speed?, seed?, pointer?, keyboard?, scroll? })",
        ),
      }),
      annotations: {
        title: "Act on page",
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: expiringOneShotOnError(reg, async (args) => {
        const steps = (args.list("steps") ?? []).map((raw, i) => parseStep(raw, i, allowEval));
        const gotoUrl = args.str("gotoUrl");
        if (steps.length === 0 && gotoUrl === undefined) throw new ToolError("Provide steps and/or gotoUrl");
        const sessionId = args.need("sessionId");
        const entry = await reg.liveEntry(sessionId);
        const { session } = entry;
        const nav = gotoUrl ? await session.goto(gotoUrl) : undefined;
        const navSummary = nav && { url: nav.url, ...McpRegistry.navigationOutcome(nav) };
        if (steps.length === 0) {
          const snap = await session.snapshot({ diff: true });
          entry.url = snap.url;
          await refreshDynamic(sessionId, entry, snap.webMcpTools);
          return treeResult(
            {
              ...dynamicSummary(entry),
              ok: nav?.receipt.outcome === "ok",
              navigation: navSummary,
              snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode },
              expiresInMs: McpRegistry.expiresInMs(entry),
            },
            snap.tree,
          );
        }
        const humanize = args.decode("humanize", decodeHumanizeInput);
        const receipt = await session.run(steps, {
          returnSnapshot: "diff",
          throwOnRefusal: false,
          ...opt("humanize", humanize),
        });
        entry.url = receipt.url;
        await refreshDynamic(sessionId, entry, receipt.snapshot?.webMcpTools);
        const snap = receipt.snapshot;
        return treeResult(
          {
            ...compactRun(receipt),
            ...dynamicSummary(entry),
            ...opt("navigation", navSummary),
            ...(snap ? { snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode } } : {}),
            expiresInMs: McpRegistry.expiresInMs(entry),
          },
          snap?.tree,
        );
      }),
    },
    {
      name: "browser_screenshot",
      description: "Capture a PNG screenshot of the current viewport.",
      inputSchema: sessionSchema(),
      annotations: readOnly("Screenshot"),
      run: withSession(async (session) => ({
        content: [
          {
            type: "image",
            data: Buffer.from(await session.screenshot()).toString("base64"),
            mimeType: "image/png",
          },
        ],
      })),
    },
    {
      name: "browser_tabs",
      description:
        "Manage tabs: list (default), new (optional url), switch (targetId), or close (targetId). Returns the tab list afterwards.",
      inputSchema: sessionSchema({
        action: enumStr(["list", "new", "switch", "close"]),
        url: str("For new: URL to open (must be allowed by the session)"),
        targetId: str("For switch/close: tab targetId from list"),
      }),
      annotations: { title: "Manage tabs", destructiveHint: false, openWorldHint: true },
      run: withSession(async (session, args, entry) => {
        const action = args.str("action") ?? "list";
        const needTarget = (): string => {
          const id = args.str("targetId");
          if (!id) throw new ToolError(`action "${action}" requires targetId`);
          return id;
        };
        if (action === "new") await session.newTab(args.str("url"));
        else if (action === "switch") await session.switchTab(needTarget());
        else if (action === "close") await session.closeTab(needTarget());
        const tabs = await session.tabs();
        entry.url = tabs.find((t) => t.active)?.url ?? entry.url;
        return textResult({ action, tabs, expiresInMs: McpRegistry.expiresInMs(entry) });
      }),
    },
    dialogTool(reg),
  ];
}

/**
 * A `browser_act` that fails before its steps run (bad arguments, failed navigation) must not leave the
 * session's one-shot dialog accept armed for a later, unrelated step. Persistent or newer policies stay.
 */
function expiringOneShotOnError(reg: McpRegistry.SessionRegistry, run: ToolDef["run"]): ToolDef["run"] {
  return async (args) => {
    const id = args.str("sessionId");
    const session = id === undefined ? undefined : reg.sessions.get(id)?.session;
    const armed = session?.armedOneShotDialogGen() ?? null;
    try {
      return await run(args);
    } catch (error) {
      if (session && armed !== null) {
        await session
          .expireOneShotDialog(armed)
          .catch((cause) => debuglog("belljar")("mcp: one-shot dialog expiry failed: %O", cause));
      }
      throw error;
    }
  };
}

/** `browser_dialog`: sets how future JS dialogs are answered, or lists the ones answered so far. */
function dialogTool(reg: McpRegistry.SessionRegistry): ToolDef {
  return {
    name: "browser_dialog",
    description:
      "Native alert/confirm/prompt dialogs never block: they are dismissed by default. Set the answer before the step that opens a dialog. accept answers only the next dialog (later ones are dismissed) unless persist is true; promptText fills a prompt; dismiss restores the default; list returns the dialogs answered so far. browser_act also reports dialogs its steps triggered.",
    inputSchema: sessionSchema(
      {
        action: enumStr(["accept", "dismiss", "list"]),
        promptText: str("For accept: text entered into prompt() dialogs"),
        persist: bool("For accept: keep accepting every later dialog instead of only the next one"),
      },
      "action",
    ),
    annotations: { title: "Handle dialogs", destructiveHint: false, openWorldHint: false },
    run: reg.withSession(async (session, args) => {
      const action = args.need("action");
      const promptText = args.str("promptText");
      const persist = args.bool("persist") === true;
      if ((promptText !== undefined || persist) && action !== "accept")
        throw new ToolError('promptText and persist only apply to action "accept"');
      if (action === "dismiss") await session.setDialogPolicy("dismiss");
      else if (action === "accept")
        await session.setDialogPolicy({
          accept: true,
          ...opt("promptText", promptText),
          ...(persist ? {} : { once: true }),
        });
      return textResult({ action, dialogs: await session.dialogs() });
    }),
  };
}

export function inspectAndHandoffTools(
  reg: McpRegistry.SessionRegistry,
  allowDynamicMutations: boolean,
): ToolDef[] {
  const { withSession } = reg;
  return [
    {
      name: "browser_network_requests",
      description:
        "List captured network requests as compact summaries. Use browser_network_request for details.",
      inputSchema: sessionSchema({
        urlPattern: str("Case-insensitive URL substring"),
        resourceType: str("e.g. document, xhr, fetch, image, script"),
        statusMin: integer(0),
        statusMax: integer(0),
        onlyFailed: { type: "boolean" },
        limit: integer(1, 500),
      }),
      annotations: readOnly("List network requests"),
      run: withSession(async (session, args) =>
        textResult(
          session.listNetworkRequests({
            ...opt("urlPattern", args.str("urlPattern")),
            ...opt("resourceType", args.str("resourceType")),
            ...opt("statusMin", args.num("statusMin")),
            ...opt("statusMax", args.num("statusMax")),
            ...opt("onlyFailed", args.bool("onlyFailed")),
            ...opt("limit", args.num("limit")),
          }),
        ),
      ),
    },
    {
      name: "browser_network_request",
      description:
        "Read one part of a captured request: summary, request_headers, response_headers, or response_body.",
      inputSchema: sessionSchema(
        { requestId: { type: "string" }, part: enumStr(networkParts), maxBodyChars: integer(0, 1_000_000) },
        "requestId",
        "part",
      ),
      annotations: readOnly("Inspect network request"),
      run: withSession(async (session, args) => {
        const requestId = args.need("requestId");
        const raw = args.need("part");
        const part = networkParts.find((value) => value === raw);
        if (!part) throw new ToolError(`Invalid part "${raw}"`);
        const detail = session.inspectNetworkRequest(
          requestId,
          part,
          opt("maxBodyChars", args.num("maxBodyChars")),
        );
        if (!detail) throw new ToolError(`Unknown requestId "${requestId}" (see browser_network_requests)`);
        return textResult(detail);
      }),
    },
    {
      name: "browser_detect_handoff",
      description:
        "Classify whether the page is a challenge, login wall, or block that needs a human handoff.",
      inputSchema: sessionSchema(),
      annotations: readOnly("Detect handoff"),
      run: withSession(async (session) => textResult(await session.detectHandoff())),
    },
    {
      name: "browser_yield",
      description:
        "Pause automation for human-in-the-loop gate resolution (CAPTCHA, login, 2FA, payment) and return a viewer URL for the person. resume works only after they press Return control (or Resume) on that page; until then it answers waiting_for_person and the session stays paused, also after cancel.",
      inputSchema: sessionSchema({
        action: enumStr(["start", "status", "resume", "cancel"], 'Handoff action (default: "start")'),
        reason: enumStr(HANDOFF_REASONS, 'Pause reason for start (default: "manual")'),
        ttlMs: integer(1_000, WIRE_LIMITS.MAX_TTL_MS, "Viewer URL lifetime in ms"),
      }),
      annotations: { title: "Human handoff", destructiveHint: false, openWorldHint: false },
      run: withSession((_session, args, entry) =>
        runBrowserYield(
          args.need("sessionId"),
          entry,
          { action: args.str("action") ?? "start", reason: args.str("reason"), ttlMs: args.num("ttlMs") },
          () => McpRegistry.expiresInMs(entry),
        ),
      ),
    },
    {
      name: "browser_call",
      description:
        "Invoke a discovered site API or WebMCP form tool by short name or <sessionId>__<tool> from dynamicTools without requiring dynamic tool list reloads.",
      inputSchema: sessionSchema(
        {
          tool: str("Discovered tool name (short name or <sessionId>__<tool> from dynamicTools)"),
          args: { type: "object", description: "Arguments for the discovered tool" },
        },
        "tool",
      ),
      annotations: { title: "Call site tool", destructiveHint: true, openWorldHint: true },
      run: withSession((_session, args, entry) =>
        callSiteTool(
          args.need("sessionId"),
          entry,
          args.need("tool").trim(),
          args.get("args"),
          allowDynamicMutations,
        ),
      ),
    },
  ];
}

export function sessionListTools(reg: McpRegistry.SessionRegistry): ToolDef[] {
  return [
    {
      name: "browser_sessions",
      description: "List active browser sessions with the features each one cannot use.",
      inputSchema: objectSchema({}),
      annotations: readOnly("List sessions"),
      run: async () => {
        await reg.sweep();
        return textResult(
          [...reg.sessions].map(([sessionId, entry]) => ({
            sessionId,
            url: entry.url,
            createdAtMs: entry.createdAtMs,
            expiresInMs: McpRegistry.expiresInMs(entry),
            capabilities: summarizeSessionCapabilities(McpRegistry.mcpCapabilities(entry.session)),
          })),
        );
      },
    },
    {
      name: "browser_capabilities",
      description:
        "Which session features MCP tools can use on this session (dialogs, tabs, handoff, humanize) and why the rest are unavailable.",
      inputSchema: sessionSchema(),
      annotations: readOnly("Session capabilities"),
      run: reg.withSession(async (session) => textResult(McpRegistry.mcpCapabilities(session))),
    },
    {
      name: "browser_close",
      description: "Close a session and reap its Chrome process. Closing an unknown session is a no-op.",
      inputSchema: sessionSchema(),
      annotations: { title: "Close session", idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const sessionId = args.need("sessionId");
        const entry = reg.sessions.get(sessionId);
        if (!entry) return textResult({ sessionId, closed: false, reason: "unknown_session" });
        const { outcome } = await reg.closeSession(sessionId, entry);
        return textResult({ sessionId, closed: true, outcome });
      },
    },
  ];
}
