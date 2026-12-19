import { describe, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describeSessionCapabilities } from "@belljar/contracts";
import {
  type ActionStep,
  type BelljarBrowser,
  createOpenAICompatibleModel,
  UnsupportedRemoteOperationError,
} from "@belljar/sdk";
import { type AgentRunOp, runAgentCommand } from "../src/browse-agent.ts";
import { parseBrowse } from "../src/browse-args.ts";
import type { BrowseSessionCursor } from "../src/browse-state.ts";
import { createMcpHandler, DEFAULT_MCP_TTL_MS } from "../src/mcp.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");
const TREE = 'page "Fake"\n  button @e1 "Say \\"hi\\""\n  textbox @e2 "Email"';
const DIFF_TREE = '+ status "done"';

interface Reply {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
  };
  error?: { code: number; message: string };
}

interface FakeLog {
  opens: Array<Record<string, unknown>>;
  runs: Array<{ session: number; steps: unknown[]; options?: Record<string, unknown> }>;
  tabCalls: string[];
  handoffCalls: string[];
  endpointClosures: number;
  liveViewClosures: number;
}

/** Mutable knobs read at call time, so a test can change page state between calls. */
interface FakeControl {
  /** Declarative form names the page currently exposes (overrides `forms`). */
  formNames?: string[];
  gotoGate?: Promise<void>;
  failOpen?: boolean;
  liveViewGate?: Promise<void>;
  liveViewCloseFails?: boolean;
}
type FakeOptions = {
  forms?: boolean;
  api?: boolean;
  apiOrigin?: string;
  remote?: boolean;
  ctl?: FakeControl;
};

const formTool = (name: string) => ({
  name,
  source: "declarative_form",
  description: name === "add_item" ? "Add" : `Form ${name}`,
  inputSchema: { type: "object", properties: { title: { type: "string" } } },
});

/** Deterministic stand-in for the SDK browser: no Chrome, no network. */
function fakeBrowser(log: FakeLog, opts: FakeOptions = {}): () => BelljarBrowser {
  const ctl = opts.ctl ?? {};
  let opened = 0;
  return () =>
    ({
      async open(o: Record<string, unknown>) {
        log.opens.push(o);
        if (ctl.failOpen) throw new Error("open failed");
        const index = ++opened;
        const ttlMs = typeof o.ttlMs === "number" ? o.ttlMs : 0;
        const deadlineMs = Date.now() + ttlMs;
        const tabs = [{ targetId: "t1", url: "https://a.test/", title: "Fake", active: true }];
        let handoffState: "active" | "paused_for_human" = "active";
        const apiOrigin = opts.apiOrigin ?? "https://a.test";
        const webMcpTools = () => (ctl.formNames ?? (opts.forms ? ["add_item"] : [])).map(formTool);
        const personaSummary =
          o.persona !== undefined || o.stealth
            ? { id: "fake-desktop:de", preset: "desktop", geo: "DE" }
            : undefined;
        return {
          lease: { deadlineMs },
          ...(personaSummary ? { persona: personaSummary } : {}),
          capabilities: () =>
            describeSessionCapabilities({
              transport: opts.remote ? "remote" : "local",
              role: "owner",
              capability: "full",
            }),
          goto: async (url: string) => {
            await ctl.gotoGate;
            return { url, status: 200, receipt: { outcome: "ok" } };
          },
          snapshot: async () => ({
            snapshotId: 1,
            url: "https://a.test/",
            title: "Fake",
            diffMode: "full",
            nodes: { "@e1": {}, "@e2": {} },
            tree: TREE,
            webMcpTools: webMcpTools(),
          }),
          searchSnapshot: async () => ({
            matchText: 'button @e1 "Say \\"hi\\""',
            totalLines: 3,
            matchedLines: 1,
          }),
          armedOneShotDialogGen: () => null,
          expireOneShotDialog: async () => {},
          run: async (steps: Array<{ op: string }>, options?: Record<string, unknown>) => {
            log.runs.push({ session: index, steps, ...(options ? { options } : {}) });
            return {
              ok: true,
              outcome: "ok",
              url: "https://a.test/",
              title: "Fake",
              steps: steps.map((s, i) => ({ index: i, op: s.op, ok: true })),
              snapshot: { snapshotId: 2, diffMode: "diff", tree: DIFF_TREE, webMcpTools: webMcpTools() },
            };
          },
          apiExchanges: () => (opts.api ? [{}] : []),
          exportApiSpec: async () => ({
            endpoints: opts.api
              ? [
                  {
                    method: "GET",
                    origin: apiOrigin,
                    urlTemplate: `${apiOrigin}/api/items`,
                    sampleUrl: `${apiOrigin}/api/items`,
                    requestHeaders: {},
                    pathParams: [],
                    queryParams: {},
                  },
                ]
              : [],
          }),
          handoff: () => ({
            get state() {
              return handoffState;
            },
            pause: async (reason = "manual") => {
              log.handoffCalls.push(`pause:${reason}`);
              handoffState = "paused_for_human";
              return { state: handoffState };
            },
            resume: async () => {
              log.handoffCalls.push("resume");
              handoffState = "active";
              return { state: "resumed" };
            },
            cancel: async () => {
              log.handoffCalls.push("cancel");
              handoffState = "active";
              return { state: handoffState };
            },
          }),
          openHandoffEndpoint: async (
            ho: { reason?: string; ttlMs?: number; includeViewerUrl?: boolean } = {},
          ) => {
            if (opts.remote) throw new UnsupportedRemoteOperationError("openHandoffEndpoint");
            const reason = ho.reason ?? "manual";
            log.handoffCalls.push(`endpoint:${reason}`);
            handoffState = "paused_for_human";
            let closed = false;
            let status: "paused" | "resumed" | "cancelled" | "expired" = "paused";
            const baseUrl = `http://127.0.0.1:410${index}`;
            return {
              handoffId: `h_${index}`,
              reason,
              url: baseUrl,
              ...(ho.includeViewerUrl ? { viewerUrl: `${baseUrl}/view#token=tok_${index}` } : {}),
              expiresAtMs: Date.now() + (ho.ttlMs ?? 60_000),
              get status() {
                return status;
              },
              get isClosed() {
                return closed;
              },
              activeViewers: 0,
              close: async () => {
                if (closed) return;
                closed = true;
                status = "cancelled";
                log.endpointClosures += 1;
              },
            };
          },
          openLiveView: async (lv: { mode?: string; ttlMs?: number } = {}) => {
            log.handoffCalls.push(`live_view:${lv.mode ?? "watch"}`);
            await ctl.liveViewGate;
            let closed = false;
            return {
              url: `https://remote.test/live/${index}#token=lv_${index}`,
              expiresAtMs: Date.now() + (lv.ttlMs ?? 60_000),
              get isClosed() {
                return closed;
              },
              close: async () => {
                if (closed) return;
                if (ctl.liveViewCloseFails) throw new Error("revoke failed");
                closed = true;
                log.liveViewClosures += 1;
              },
            };
          },
          tabs: async () => {
            log.tabCalls.push("list");
            return tabs;
          },
          newTab: async (url?: string) => {
            log.tabCalls.push(`new:${url ?? ""}`);
            const tab = {
              targetId: `t${tabs.length + 1}`,
              url: url ?? "about:blank",
              title: "",
              active: false,
            };
            tabs.push(tab);
            return tab;
          },
          switchTab: async (id: string) => {
            log.tabCalls.push(`switch:${id}`);
            return tabs[0];
          },
          closeTab: async (id: string) => {
            log.tabCalls.push(`close:${id}`);
          },
          close: async () => ({ outcome: "ok" }),
        };
      },
      close: async () => {},
    }) as unknown as BelljarBrowser;
}

function harness(options: Parameters<typeof createMcpHandler>[0] = {}, fake: FakeOptions = {}) {
  const log: FakeLog = {
    opens: [],
    runs: [],
    tabCalls: [],
    handoffCalls: [],
    endpointClosures: 0,
    liveViewClosures: 0,
  };
  const handler = createMcpHandler({ createBrowser: fakeBrowser(log, fake), ...options });
  let id = 0;
  const rpc = async (method: string, params?: unknown): Promise<Reply> =>
    (await handler.handle({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) })) as Reply;
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  const meta = (r: Reply): Record<string, unknown> => {
    expect(r.result?.isError).toBeUndefined();
    return JSON.parse(r.result?.content?.[0]?.text ?? "null");
  };
  const err = (r: Reply): { code: string; message: string } => {
    expect(r.result?.isError).toBe(true);
    return (JSON.parse(r.result?.content?.[0]?.text ?? "{}") as { error: { code: string; message: string } })
      .error;
  };
  const tools = async () => (await rpc("tools/list")).result?.tools ?? [];
  return { log, handler, rpc, call, meta, err, tools };
}

describe("MCP step ops (fake browser)", () => {
  test("hover, back, forward, upload, fill, and type parse into exact ActionSteps and reject secret", async () => {
    const h = harness();
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const steps = [
        { op: "hover", target: "@e1" },
        { op: "back" },
        { op: "forward", timeoutMs: 500 },
        { op: "upload", target: "@e2", files: ["/tmp/uploads/a.txt"] },
        { op: "fill", target: "@e2", value: "alice@example.test" },
        { op: "type", target: "@e2", text: "hi", delayMs: 5 },
      ];
      h.meta(await h.call("browser_act", { sessionId, steps }));
      expect(h.log.runs[0]?.steps).toEqual(steps);

      const bad = async (step: unknown): Promise<string> =>
        h.err(await h.call("browser_act", { sessionId, steps: [step] })).message;
      expect(await bad({ op: "upload", target: "@e2", files: [] })).toContain("files");
      expect(await bad({ op: "upload", target: "@e2" })).toContain("files");
      expect(await bad({ op: "fill", target: "@e2", secret: "s" })).toContain('unknown field "secret"');
      expect(await bad({ op: "type", target: "@e2", secret: "s" })).toContain('unknown field "secret"');
      expect(await bad({ op: "fill", target: "@e2" })).toContain("value is required");
      expect(await bad({ op: "type", target: "@e2" })).toContain("text is required");
      expect(await bad({ op: "hover", target: "@e1", files: ["/x"] })).toContain('unknown field "files"');
      expect(await bad({ op: "back", target: "@e1" })).toContain('unknown field "target"');
      expect(await bad({ op: "hover" })).toContain("target is required");
      expect(h.log.runs).toHaveLength(1);
    } finally {
      await h.handler.close();
    }
  });

  test("step schema documents every op and hides eval unless --allow-eval", async () => {
    for (const allowEval of [false, true]) {
      const h = harness({ allowEval });
      const act = (await h.tools()).find((t) => t.name === "browser_act");
      if (!act) throw new Error("browser_act missing");
      const item = (act.inputSchema.properties as { steps: { items: Record<string, unknown> } }).steps.items;
      const ops = (item.properties as { op: { enum: string[] } }).op.enum;
      expect(ops).toEqual(
        expect.arrayContaining([
          "click",
          "hover",
          "fill",
          "type",
          "press",
          "select",
          "scroll",
          "back",
          "forward",
          "upload",
          "waitFor",
          "extract",
          "goto",
        ]),
      );
      expect(ops.includes("eval")).toBe(allowEval);
      expect(Object.keys(item.properties as object)).not.toContain("secret");
      expect(Object.keys(item.properties as object).includes("fn")).toBe(allowEval);
      expect(String(item.description)).toContain("upload: target (file input) + files");
      expect(item.additionalProperties).toBe(false);
      await h.handler.close();
    }
  });
});

describe("MCP results (fake browser)", () => {
  test("snapshot tree is a raw text block after compact metadata; TTL defaults to 5 minutes", async () => {
    const h = harness();
    try {
      const openReply = await h.call("browser_open", { url: "https://a.test/", allow: ["https://a.test"] });
      expect(h.log.opens[0]?.ttlMs).toBe(DEFAULT_MCP_TTL_MS);
      expect(DEFAULT_MCP_TTL_MS).toBe(300_000);
      expect(openReply.result?.content).toHaveLength(2);
      expect(openReply.result?.content?.[1]).toEqual({ type: "text", text: TREE });
      const opened = h.meta(openReply);
      expect(opened).not.toHaveProperty("tree");
      expect(opened.treeChars).toBe(TREE.length);
      expect(opened.expiresInMs as number).toBeGreaterThan(DEFAULT_MCP_TTL_MS - 5_000);
      expect(opened.expiresInMs as number).toBeLessThanOrEqual(DEFAULT_MCP_TTL_MS);
      const sessionId = String(opened.sessionId);

      const snap = await h.call("browser_snapshot", { sessionId });
      expect(snap.result?.content?.[1]?.text).toBe(TREE);
      expect(h.meta(snap)).toMatchObject({ snapshotId: 1, diffMode: "full", refCount: 2 });

      const search = await h.call("browser_snapshot", { sessionId, search: "hi" });
      expect(search.result?.content?.[1]?.text).toBe('button @e1 "Say \\"hi\\""');
      expect(h.meta(search)).toMatchObject({ matchedLines: 1 });
      expect(h.meta(search)).not.toHaveProperty("matchText");

      const acted = await h.call("browser_act", { sessionId, steps: [{ op: "click", target: "@e1" }] });
      expect(acted.result?.content?.[1]?.text).toBe(DIFF_TREE);
      expect(h.meta(acted).snapshot).toEqual({ snapshotId: 2, diffMode: "diff" });

      const sessions = h.meta(await h.call("browser_sessions", {})) as unknown as Array<
        Record<string, unknown>
      >;
      expect(sessions[0]?.expiresInMs as number).toBeGreaterThan(0);
    } finally {
      await h.handler.close();
    }
  });

  test("tool errors are structured { error: { code, message } } JSON", async () => {
    const h = harness();
    try {
      expect(h.err(await h.call("browser_snapshot", { sessionId: "nope" }))).toMatchObject({
        code: "unknown_session",
        message: expect.stringContaining("Unknown sessionId"),
      });
      expect(h.err(await h.call("browser_open", { url: "https://a.test/" })).code).toBe("invalid_arguments");
      expect(
        h.err(await h.call("browser_open", { url: "http://127.0.0.1:1/", allow: ["http://127.0.0.1:1"] }))
          .code,
      ).toBe("loopback_refused");
    } finally {
      await h.handler.close();
    }
  });

  test("browser_tabs lists, opens, switches, and closes tabs", async () => {
    const h = harness();
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const listed = h.meta(await h.call("browser_tabs", { sessionId }));
      expect((listed.tabs as unknown[]).length).toBe(1);
      const created = h.meta(
        await h.call("browser_tabs", { sessionId, action: "new", url: "https://a.test/2" }),
      );
      expect((created.tabs as unknown[]).length).toBe(2);
      h.meta(await h.call("browser_tabs", { sessionId, action: "switch", targetId: "t2" }));
      h.meta(await h.call("browser_tabs", { sessionId, action: "close", targetId: "t2" }));
      expect(h.err(await h.call("browser_tabs", { sessionId, action: "close" })).message).toContain(
        "targetId",
      );
      expect(h.log.tabCalls.filter((c) => c !== "list")).toEqual([
        "new:https://a.test/2",
        "switch:t2",
        "close:t2",
      ]);
    } finally {
      await h.handler.close();
    }
  });
});

describe("MCP operator --allow ceiling (fake browser)", () => {
  test("browser_open inherits the ceiling, may narrow it, and cannot widen it", async () => {
    const h = harness({ allowCeiling: ["https://a.test/", "https://b.test"] });
    try {
      const open = (await h.tools()).find((t) => t.name === "browser_open");
      expect(open?.inputSchema.required).toEqual(["url"]);
      h.meta(await h.call("browser_open", { url: "https://a.test/" }));
      expect(h.log.opens[0]?.allow).toEqual(["https://a.test", "https://b.test"]);
      h.meta(await h.call("browser_open", { url: "https://b.test/", allow: ["https://b.test"] }));
      expect(h.log.opens[1]?.allow).toEqual(["https://b.test"]);
      const widened = h.err(
        await h.call("browser_open", { url: "https://c.test/", allow: ["https://c.test"] }),
      );
      expect(widened.code).toBe("allow_outside_ceiling");
      expect(h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).code).toBe(
        "allow_outside_ceiling",
      );
      expect(h.log.opens).toHaveLength(2);
    } finally {
      await h.handler.close();
    }

    const pub = harness({ allowCeiling: ["*"] });
    try {
      pub.meta(await pub.call("browser_open", { url: "https://c.test/", allow: ["https://c.test"] }));
      pub.meta(await pub.call("browser_open", { url: "https://c.test/" }));
      expect(pub.log.opens.map((o) => o.allow)).toEqual([["https://c.test"], ["*"]]);
    } finally {
      await pub.handler.close();
    }
  });

  test("without a ceiling, allow stays required", async () => {
    const h = harness();
    try {
      const open = (await h.tools()).find((t) => t.name === "browser_open");
      expect(open?.inputSchema.required).toEqual(["url", "allow"]);
    } finally {
      await h.handler.close();
    }
  });
});

describe("MCP session-namespaced dynamic tools (fake browser)", () => {
  test("two sessions on the same site get distinct <sessionId>__ tools that route to their own session", async () => {
    const h = harness({ allowDynamicMutations: true }, { forms: true, api: true });
    try {
      const a = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const b = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      expect(a).not.toBe(b);
      const names = (await h.tools()).map((t) => t.name).filter((n) => n.includes("__"));
      expect(names.sort()).toEqual(
        [`${a}__add_item`, `${a}__get_api_items`, `${b}__add_item`, `${b}__get_api_items`].sort(),
      );
      for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);

      h.meta(await h.call(`${b}__add_item`, { title: "x" }));
      h.meta(await h.call(`${a}__add_item`, { title: "y" }));
      expect(h.log.runs.map((r) => r.session)).toEqual([2, 1]);

      h.meta(await h.call("browser_close", { sessionId: a }));
      expect((await h.call(`${a}__add_item`, { title: "z" })).error?.code).toBe(-32602);
      expect((await h.tools()).map((t) => t.name)).toContain(`${b}__add_item`);
    } finally {
      await h.handler.close();
    }
  });
});

describe("belljar mcp --print-config and --allow validation", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [CLI_ENTRY, "mcp", ...args], { encoding: "utf8", timeout: 10_000 });

  test("prints a ready-to-paste mcpServers snippet with absolute bun and cli.ts paths", () => {
    const res = cli("--print-config", "--allow", "https://a.test", "--allow-eval");
    expect(res.status).toBe(0);
    const config = JSON.parse(res.stdout) as { mcpServers: { belljar: { command: string; args: string[] } } };
    expect(config.mcpServers.belljar.command).toBe(process.execPath);
    expect(config.mcpServers.belljar.args).toEqual([
      CLI_ENTRY,
      "mcp",
      "--allow",
      "https://a.test",
      "--allow-eval",
    ]);
  });

  test("rejects --print-config with --http and bad or unflagged loopback --allow entries", () => {
    expect(cli("--print-config", "--http").status).toBe(1);
    const bad = cli("--print-config", "--allow", "ftp://x.test");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("Invalid --allow");
    const loop = cli("--print-config", "--allow", "http://127.0.0.1:9");
    expect(loop.status).toBe(1);
    expect(loop.stderr).toContain("--allow-loopback-egress");
    expect(cli("--print-config", "--allow", "http://127.0.0.1:9", "--allow-loopback-egress").status).toBe(0);
  });

  test("wires stealth, persona, and humanize through MCP server defaults, browser_open, browser_act, and --print-config", async () => {
    const h = harness({ defaultStealth: { stealth: true } });
    try {
      const opened = h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] }));
      expect(h.log.opens[0]).toMatchObject({ persona: "auto", humanize: true });
      expect(opened.persona).toEqual({ id: "fake-desktop:de", preset: "desktop", geo: "DE" });

      const sessionId = String(opened.sessionId);
      h.meta(
        await h.call("browser_act", {
          sessionId,
          steps: [{ op: "click", target: "@e1" }],
          humanize: { speed: 1.8, seed: 42 },
        }),
      );
      expect(h.log.runs[0]?.options).toMatchObject({ humanize: { speed: 1.8, seed: 42 } });

      // Explicit per-call stealth/persona overrides server defaults.
      h.meta(
        await h.call("browser_open", {
          url: "https://a.test/",
          allow: ["*"],
          persona: { preset: "desktop", geo: "DE", seed: "s1" },
          humanize: false,
        }),
      );
      expect(h.log.opens[1]).toMatchObject({
        persona: { preset: "desktop", geo: "DE", seed: "s1" },
        humanize: false,
      });

      // Invalid persona preset or humanize speed fails with structured invalid_arguments.
      expect(
        h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"], persona: "bogus" })).code,
      ).toBe("invalid_arguments");
      expect(
        h.err(
          await h.call("browser_act", {
            sessionId,
            steps: [{ op: "click", target: "@e1" }],
            humanize: { speed: 99 },
          }),
        ).code,
      ).toBe("invalid_arguments");
    } finally {
      await h.handler.close();
    }

    const res = cli("--print-config", "--allow", "*", "--stealth", "--geo", "DE", "--humanize-speed", "1.5");
    expect(res.status).toBe(0);
    const config = JSON.parse(res.stdout) as { mcpServers: { belljar: { args: string[] } } };
    expect(config.mcpServers.belljar.args).toEqual(
      expect.arrayContaining(["--stealth", "--geo", "DE", "--humanize-speed", "1.5"]),
    );
  });
});

describe("MCP browser_yield and static browser_call (fake browser)", () => {
  test("browser_yield supports local start/status/resume/cancel and cleans up endpoints on close", async () => {
    const h = harness();
    try {
      expect(h.handler.toolNames).toEqual(expect.arrayContaining(["browser_yield", "browser_call"]));
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        sessionId,
        state: "active",
        active: false,
      });

      const started = h.meta(
        await h.call("browser_yield", { sessionId, reason: "interactive_challenge", ttlMs: 30_000 }),
      );
      expect(started).toMatchObject({
        sessionId,
        status: "paused",
        handoffState: "paused_for_human",
        reason: "interactive_challenge",
        handoffId: "h_1",
        url: "http://127.0.0.1:4101",
        viewerUrl: "http://127.0.0.1:4101/view#token=tok_1",
      });
      expect(typeof started.expiresAtMs).toBe("number");

      // Idempotent while paused.
      const again = h.meta(await h.call("browser_yield", { sessionId }));
      expect(again.handoffId).toBe("h_1");

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        sessionId,
        state: "paused_for_human",
        active: true,
        endpointStatus: "paused",
        reason: "interactive_challenge",
      });

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        sessionId,
        status: "resumed",
        state: "active",
      });
      expect(h.log.endpointClosures).toBe(1);
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "active",
        active: false,
      });

      // Start again and cancel cleanly.
      h.meta(await h.call("browser_yield", { sessionId, action: "start", reason: "auth_required" }));
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }))).toMatchObject({
        sessionId,
        status: "cancelled",
        state: "active",
      });
      expect(h.log.endpointClosures).toBe(2);

      // Active endpoint is cleaned up on browser_close.
      h.meta(await h.call("browser_yield", { sessionId, action: "start" }));
      h.meta(await h.call("browser_close", { sessionId }));
      expect(h.log.endpointClosures).toBe(3);

      // Active endpoint is cleaned up on handler.close().
      const s2 = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      h.meta(await h.call("browser_yield", { sessionId: s2 }));
    } finally {
      await h.handler.close();
    }
    expect(h.log.endpointClosures).toBe(4);
    expect(h.log.handoffCalls).toEqual([
      "endpoint:interactive_challenge",
      "resume",
      "endpoint:auth_required",
      "cancel",
      "endpoint:manual",
      "endpoint:manual",
    ]);
  });

  test("browser_yield falls back to pause + interactive openLiveView on remote sessions", async () => {
    const h = harness({}, { remote: true });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const started = h.meta(
        await h.call("browser_yield", { sessionId, reason: "auth_required", ttlMs: 45_000 }),
      );
      expect(started).toMatchObject({
        sessionId,
        status: "paused",
        handoffState: "paused_for_human",
        reason: "auth_required",
        url: "https://remote.test/live/1#token=lv_1",
        viewerUrl: "https://remote.test/live/1#token=lv_1",
      });

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "paused_for_human",
        active: true,
        endpointStatus: "paused",
      });
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        status: "resumed",
        state: "active",
      });
      expect(h.log.liveViewClosures).toBe(1);

      h.meta(await h.call("browser_yield", { sessionId, reason: "security_block" }));
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }))).toMatchObject({
        status: "cancelled",
        state: "active",
      });
      expect(h.log.liveViewClosures).toBe(2);
      expect(h.log.handoffCalls).toEqual([
        "pause:auth_required",
        "live_view:interactive",
        "resume",
        "pause:security_block",
        "live_view:interactive",
        "cancel",
      ]);
    } finally {
      await h.handler.close();
    }
  });

  test("static browser_call routes discovered site tools by short or full name and enforces guards", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: ["alpha", "beta"] }));
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const origin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const h = harness(
      { allowDynamicMutations: true, allowLoopbackEgress: true },
      { forms: true, api: true, apiOrigin: origin },
    );
    const readOnlyH = harness({ allowDynamicMutations: false }, { forms: true });
    try {
      const a = String(
        h.meta(await h.call("browser_open", { url: `${origin}/`, allow: [origin] })).sessionId,
      );
      const b = String(
        h.meta(await h.call("browser_open", { url: `${origin}/`, allow: [origin] })).sessionId,
      );

      // Short name & full <sessionId>__<tool> name both route to the exact target session.
      h.meta(await h.call("browser_call", { sessionId: b, tool: "add_item", args: { title: "from-b" } }));
      h.meta(
        await h.call("browser_call", {
          sessionId: a,
          tool: `${a}__add_item`,
          args: { title: "from-a" },
        }),
      );
      expect(h.log.runs.map((r) => r.session)).toEqual([2, 1]);

      // Read-only GET API tool replay via static browser_call.
      const replayed = h.meta(await h.call("browser_call", { sessionId: a, tool: "get_api_items" }));
      expect(replayed).toMatchObject({ status: 200, ok: true, body: { items: ["alpha", "beta"] } });

      // Inner argument validation and unknown tool handling.
      expect(
        h.err(await h.call("browser_call", { sessionId: a, tool: "add_item", args: { extra: 1 } })).code,
      ).toBe("invalid_arguments");
      expect(h.err(await h.call("browser_call", { sessionId: a, tool: "nope" })).code).toBe("unknown_tool");

      // Mutating form tools stay blocked when allowDynamicMutations is false.
      const roSession = String(
        readOnlyH.meta(await readOnlyH.call("browser_open", { url: "https://a.test/", allow: ["*"] }))
          .sessionId,
      );
      expect(
        readOnlyH.err(
          await readOnlyH.call("browser_call", {
            sessionId: roSession,
            tool: "add_item",
            args: { title: "blocked" },
          }),
        ).code,
      ).toBe("dynamic_mutations_disabled");
    } finally {
      await h.handler.close();
      await readOnlyH.handler.close();
      await new Promise<void>((done) => fixture.close(() => done()));
    }
  });
});

describe("MCP lifecycle races and stable tool identity (fake browser)", () => {
  const formOf = (h: ReturnType<typeof harness>): string | undefined =>
    String((h.log.runs.at(-1)?.steps.at(-1) as { target?: string } | undefined)?.target ?? "").match(
      /toolname="([^"]+)"/,
    )?.[1];

  test("colliding form slugs keep their tool names when the page reorders, drops, or adds forms", async () => {
    const ctl: FakeControl = { formNames: ["save-item", "save_item"] };
    const h = harness({ allowDynamicMutations: true }, { ctl });
    try {
      const s = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const bound = async (name: string): Promise<string | undefined> => {
        h.meta(await h.call(name, { title: "x" }));
        const direct = formOf(h);
        h.meta(await h.call("browser_call", { sessionId: s, tool: name, args: { title: "x" } }));
        expect(formOf(h)).toBe(direct);
        return direct;
      };
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");

      ctl.formNames = ["save_item", "save-item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      expect((await h.tools()).map((t) => t.name).filter((n) => n.startsWith(s))).toEqual([
        `${s}__save_item_2`,
        `${s}__save_item`,
      ]);
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");

      // A vanished form's name is never handed to a different form, and comes back with its form.
      ctl.formNames = ["save_item", "save.item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      const names = (await h.tools()).map((t) => t.name).filter((n) => n.startsWith(s));
      expect(names).toEqual([`${s}__save_item_2`, `${s}__save_item_3`]);
      expect((await h.call(`${s}__save_item`, { title: "x" })).error?.code).toBe(-32602);
      expect(await bound(`${s}__save_item_3`)).toBe("save.item");
      ctl.formNames = ["save-item", "save.item", "save_item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");
    } finally {
      await h.handler.close();
    }
  });

  test("concurrent browser_yield starts share one viewer (local endpoint and remote live view)", async () => {
    for (const remote of [false, true]) {
      const ctl: FakeControl = {};
      const h = harness({}, { remote, ctl });
      try {
        const sessionId = String(
          h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
        );
        const gate = Promise.withResolvers<void>();
        ctl.liveViewGate = gate.promise;
        const both = Promise.all([
          h.call("browser_yield", { sessionId, action: "start" }),
          h.call("browser_yield", { sessionId, action: "start" }),
        ]);
        gate.resolve();
        const [a, b] = (await both).map((r) => h.meta(r));
        expect(a?.url).toBe(b?.url);
        expect(a?.status).toBe("paused");
        const opened = h.log.handoffCalls.filter((c) => c.startsWith(remote ? "live_view" : "endpoint"));
        expect(opened).toHaveLength(1);
        h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }));
        expect(remote ? h.log.liveViewClosures : h.log.endpointClosures).toBe(1);
      } finally {
        await h.handler.close();
      }
    }
  });

  test("an expired remote viewer cancels the handoff out of paused_for_human (status check and timer)", async () => {
    const ctl: FakeControl = {};
    const h = harness({}, { remote: true, ctl });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      // Status path: the clock passes expiry before the timer fires.
      h.meta(await h.call("browser_yield", { sessionId, ttlMs: 60_000 }));
      try {
        setSystemTime(new Date(Date.now() + 61_000));
        // A failed revocation keeps the session paused and the viewer tracked.
        ctl.liveViewCloseFails = true;
        expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
          state: "paused_for_human",
          active: false,
          endpointStatus: "expired",
        });
        expect(h.log.handoffCalls).not.toContain("cancel");
        ctl.liveViewCloseFails = false;
        expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
          state: "active",
          active: false,
        });
      } finally {
        setSystemTime();
      }
      expect(h.log.liveViewClosures).toBe(1);
      expect(h.log.handoffCalls.filter((c) => c === "cancel")).toHaveLength(1);

      // Timer path: nobody polls; the expiry timer revokes and cancels on its own.
      h.meta(await h.call("browser_yield", { sessionId, ttlMs: 1_000 }));
      await Bun.sleep(1_150);
      expect(h.log.liveViewClosures).toBe(2);
      expect(h.log.handoffCalls.filter((c) => c === "cancel")).toHaveLength(2);
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "active",
        active: false,
      });
    } finally {
      await h.handler.close();
    }
  });

  test("maxSessions holds a slot for in-flight opens and releases it when an open fails", async () => {
    const ctl: FakeControl = {};
    const h = harness({ maxSessions: 1 }, { ctl });
    try {
      const gate = Promise.withResolvers<void>();
      ctl.gotoGate = gate.promise;
      const first = h.call("browser_open", { url: "https://a.test/", allow: ["*"] });
      const second = await h.call("browser_open", { url: "https://a.test/", allow: ["*"] });
      expect(h.err(second).code).toBe("session_cap_reached");
      gate.resolve();
      const sessionId = String(h.meta(await first).sessionId);
      expect(h.handler.activeSessionCount).toBe(1);
      expect(h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).code).toBe(
        "session_cap_reached",
      );
      h.meta(await h.call("browser_close", { sessionId }));

      ctl.failOpen = true;
      expect(h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).message).toContain(
        "open failed",
      );
      ctl.failOpen = false;
      h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] }));
      expect(h.handler.activeSessionCount).toBe(1);
    } finally {
      await h.handler.close();
    }
  });
});

describe("MCP browser_agent_run and CLI browse task (Chrome-free)", () => {
  const PROXY_KEYS = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ] as const;

  function withUnsetProxy<T>(fn: () => Promise<T>): Promise<T> {
    const saved: Partial<Record<(typeof PROXY_KEYS)[number], string | undefined>> = {};
    for (const k of PROXY_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    return fn().finally(() => {
      for (const k of PROXY_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
  }

  test("browser_agent_run is listed ONLY when a model is configured, bounds maxSteps, runs tasks/cache/handoff", async () => {
    await withUnsetProxy(async () => {
      const noModel = harness();
      try {
        expect((await noModel.tools()).map((t) => t.name)).not.toContain("browser_agent_run");
      } finally {
        await noModel.handler.close();
      }

      const queued: string[] = [];
      let httpCalls = 0;
      let replyDelayMs = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          await req.text();
          httpCalls += 1;
          if (replyDelayMs > 0) await new Promise((r) => setTimeout(r, replyDelayMs));
          const content = queued.shift() ?? '{"done":true}';
          return Response.json({
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 50, completion_tokens: 25, total_tokens: 75 },
          });
        },
      });
      const model = createOpenAICompatibleModel({
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        model: "mcp-agent-fixture",
      });

      let handoffNeeded = false;
      const acted: ActionStep[] = [];
      let stepState = "start";
      const agentBrowser = (): BelljarBrowser =>
        ({
          async open() {
            return {
              lease: { deadlineMs: Date.now() + 60_000 },
              capabilities: () =>
                describeSessionCapabilities({ transport: "local", role: "owner", capability: "full" }),
              goto: async (url: string) => ({ url, status: 200, receipt: { outcome: "ok" } }),
              snapshot: async () => ({
                snapshotId: acted.length + 1,
                url: "https://shop.example/search",
                title: `State ${stepState}`,
                diffMode: "full",
                tree: `textbox @e1 "Search"\nbutton @e2 "Go"\nlink @e3 "Widget"`,
                nodes: {
                  "@e1": { ref: "@e1", role: "textbox", tag: "input", name: "Search" },
                  "@e2": { ref: "@e2", role: "button", tag: "button", name: "Go" },
                  "@e3": { ref: "@e3", role: "link", tag: "a", name: "Widget", href: "/items/widget" },
                },
                webMcpTools: [],
              }),
              act: async (step: ActionStep) => {
                acted.push(step);
                if (step.op === "click") stepState = "clicked";
                return {
                  ok: true,
                  effect: "confirmed",
                  op: step.op,
                  url: "https://shop.example/search",
                  evidence: step.op === "fill" && "value" in step ? { valueReadback: step.value } : {},
                };
              },
              detectHandoff: async () =>
                handoffNeeded
                  ? { needed: true, reason: "interactive_challenge", url: "https://shop.example/search" }
                  : { needed: false, url: "https://shop.example/search" },
              apiExchanges: () => [],
              exportApiSpec: async () => ({ endpoints: [] }),
              armedOneShotDialogGen: () => null,
              expireOneShotDialog: async () => {},
              tabs: async () => [],
              close: async () => ({ outcome: "ok" }),
            };
          },
          close: async () => {},
        }) as unknown as BelljarBrowser;

      const handler = createMcpHandler({ createBrowser: agentBrowser, model, env: {} });
      let id = 0;
      const rpc = async (method: string, params?: unknown): Promise<Reply> =>
        (await handler.handle({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) })) as Reply;
      const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
      const meta = (r: Reply): Record<string, unknown> => {
        expect(r.result?.isError).toBeUndefined();
        return JSON.parse(r.result?.content?.[0]?.text ?? "null");
      };
      const err = (r: Reply): { code: string; message: string } => {
        expect(r.result?.isError).toBe(true);
        return (
          JSON.parse(r.result?.content?.[0]?.text ?? "{}") as { error: { code: string; message: string } }
        ).error;
      };

      try {
        const listed = (await rpc("tools/list")).result?.tools ?? [];
        const agentTool = listed.find((t) => t.name === "browser_agent_run");
        expect(agentTool).toBeDefined();
        const maxStepsProp = (agentTool?.inputSchema.properties as { maxSteps?: Record<string, unknown> })
          ?.maxSteps;
        expect(maxStepsProp?.minimum).toBe(1);
        expect(maxStepsProp?.maximum).toBe(100);

        const sessionId = String(
          meta(await call("browser_open", { url: "https://shop.example/search", allow: ["*"] })).sessionId,
        );

        // Out-of-bounds maxSteps rejected before any model HTTP call.
        expect(err(await call("browser_agent_run", { sessionId, goal: "x", maxSteps: 101 })).code).toBe(
          "invalid_arguments",
        );
        expect(httpCalls).toBe(0);

        // Multi-step task + strict schema + redacted fill readback + follow-up.
        queued.push(
          '{"action":{"op":"fill","ref":"@e1","value":"secret-query"}}',
          '{"action":{"op":"click","ref":"@e2"}}',
          JSON.stringify({
            done: true,
            output: { title: "Widget", href: "/items/widget" },
            summary: "Found Widget",
          }),
          '{"done":true,"summary":"Follow-up confirmed"}',
        );
        const runRes = meta(
          await call("browser_agent_run", {
            sessionId,
            goal: "Search for Widget",
            schema: {
              type: "object",
              required: ["title", "href"],
              properties: {
                title: { type: "string" },
                href: { type: "string", format: "uri-reference" },
              },
            },
            followUps: ["Confirm state"],
            maxSteps: 5,
          }),
        );
        expect(runRes.status).toBe("completed");
        expect(runRes.summary).toBe("Follow-up confirmed");
        expect((runRes.turns as Array<{ status: string; output?: unknown }>)[0]?.output).toEqual({
          title: "Widget",
          href: "/items/widget",
        });
        const steps = runRes.steps as Array<{ receipt: { evidence: { valueReadback?: string } } }>;
        expect(steps).toHaveLength(2);
        expect(steps[0]?.receipt.evidence.valueReadback).toBe("[REDACTED]");
        expect((runRes.metrics as { calls: number; totalTokens: number }).calls).toBe(4);
        expect((runRes.metrics as { calls: number; totalTokens: number }).totalTokens).toBe(300);

        // Cache hit on 2nd call makes 0 model HTTP calls!
        queued.push('{"action":{"op":"click","ref":"@e2"}}', '{"done":true,"summary":"Clicked Go"}');
        const c1 = meta(await call("browser_agent_run", { sessionId, goal: "Click Go", useCache: true }));
        expect(c1.status).toBe("completed");
        expect(c1.cacheHits).toBe(0);
        const callsBeforeCacheHit = httpCalls;
        const c2 = meta(
          await call("browser_agent_run", { sessionId, goal: "  click   go ", useCache: true }),
        );
        expect(c2.status).toBe("completed");
        expect(c2.cacheHits).toBe(1);
        expect((c2.metrics as { calls: number }).calls).toBe(0);
        expect(httpCalls).toBe(callsBeforeCacheHit);

        // Blocked handoff stops cleanly with 0 model HTTP calls.
        handoffNeeded = true;
        const callsBeforeBlocked = httpCalls;
        const blocked = meta(await call("browser_agent_run", { sessionId, goal: "Continue" }));
        expect(blocked.status).toBe("blocked_handoff");
        expect(httpCalls).toBe(callsBeforeBlocked);
        handoffNeeded = false;

        // A USD cap without server prices is refused before any model HTTP call.
        const callsBeforeUnpriced = httpCalls;
        expect(err(await call("browser_agent_run", { sessionId, goal: "x", maxCostUsd: "0.10" })).code).toBe(
          "pricing_required_for_cost_cap",
        );
        expect(httpCalls).toBe(callsBeforeUnpriced);

        // Cancelling the MCP request stops the run mid model call; the pending click never runs.
        queued.push('{"action":{"op":"click","ref":"@e2"}}');
        replyDelayMs = 400;
        const actedBefore = acted.length;
        const pending = handler.handle({
          jsonrpc: "2.0",
          id: "cancel-me",
          method: "tools/call",
          params: { name: "browser_agent_run", arguments: { sessionId, goal: "Click Go slowly" } },
        }) as Promise<Reply>;
        await new Promise((r) => setTimeout(r, 60));
        await handler.handle({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "cancel-me", reason: "user_cancelled" },
        });
        const cancelled = meta(await pending);
        replyDelayMs = 0;
        queued.length = 0;
        expect(cancelled.status).toBe("stopped");
        expect((cancelled.error as { message: string }).message).toBe("user_cancelled");
        expect(acted.length).toBe(actedBefore);
      } finally {
        await handler.close();
      }

      // With server prices, per-run caps are enforced before HTTP and spend is priced.
      const priced = createMcpHandler({
        createBrowser: agentBrowser,
        model,
        env: { BELLJAR_PRICE_INPUT_PER_M: "2.50", BELLJAR_PRICE_OUTPUT_PER_M: "10" },
      });
      const pcall = async (name: string, args: unknown): Promise<Reply> =>
        (await priced.handle({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as Reply;
      try {
        const sid = String(
          meta(await pcall("browser_open", { url: "https://shop.example/search", allow: ["*"] })).sessionId,
        );
        const before = httpCalls;
        const tooSmall = meta(
          await pcall("browser_agent_run", { sessionId: sid, goal: "x", maxCostUsd: "0.001" }),
        );
        expect(tooSmall.status).toBe("budget_exceeded");
        expect(httpCalls).toBe(before);
        queued.push('{"done":true,"summary":"ok"}');
        const ran = meta(await pcall("browser_agent_run", { sessionId: sid, goal: "x", maxCostUsd: "0.10" }));
        expect(ran.status).toBe("completed");
        // 50 x $2.50/M + 25 x $10/M = 375 micro-USD.
        expect((ran.metrics as { spentMicroUsd: number; capMicroUsd: number }).spentMicroUsd).toBe(375);
        expect((ran.metrics as { spentMicroUsd: number; capMicroUsd: number }).capMicroUsd).toBe(100_000);
      } finally {
        await priced.close();
        server.stop(true);
      }
    });
  });

  test("CLI browse task parses flags, runs with schema/cache/transcript, and replays with 0 model HTTP calls", async () => {
    await withUnsetProxy(async () => {
      const dir = mkdtempSync(join(tmpdir(), "belljar-cli-agent-unit-"));
      const schemaPath = join(dir, "schema.json");
      const cachePath = join(dir, "cache.json");
      const transcriptPath = join(dir, "transcript.jsonl");
      writeFileSync(
        schemaPath,
        JSON.stringify({
          type: "object",
          required: ["name", "href"],
          properties: {
            name: { type: "string" },
            href: { type: "string", format: "uri-reference" },
          },
        }),
      );

      const queued: string[] = [
        '{"action":{"op":"fill","ref":"@e1","value":"hello"}}',
        '{"action":{"op":"click","ref":"@e2"}}',
        '{"done":true,"output":{"name":"Widget","href":"/items/widget"},"summary":"Done"}',
      ];
      let httpCalls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (req) => {
          await req.text();
          httpCalls += 1;
          return Response.json({
            choices: [{ message: { content: queued.shift() ?? '{"done":true}' } }],
            usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
          });
        },
      });
      const baseUrl = `http://127.0.0.1:${server.port}/v1`;
      const cursor: BrowseSessionCursor = {
        sessionName: "demo",
        endpoint: "http://127.0.0.1:9999",
        isLocalDaemon: true,
        handle: "h1",
        leaseId: "l1",
        generation: 1,
        deadlineMs: Date.now() + 60_000,
        latestSnapshotId: 1,
        humanInteractionSeq: 0,
        updatedAtMs: Date.now(),
      };
      const fakeRunOp: AgentRunOp = (async (op: string, args: unknown) => {
        const meta = {
          seq: 1,
          latestSnapshotId: 1,
          humanInteractionSeq: 0,
          handoffState: "active" as const,
          networkEnabled: false,
        };
        if (op === "snapshot") {
          return {
            ok: true as const,
            reply: {
              meta,
              value: {
                snapshotId: 1,
                url: "https://shop.example/search",
                title: "Shop",
                diffMode: "full" as const,
                tree: 'textbox @e1 "Search"\nbutton @e2 "Go"\nlink @e3 "Widget"',
                nodes: {
                  "@e1": { ref: "@e1", role: "textbox", tag: "input", name: "Search" },
                  "@e2": { ref: "@e2", role: "button", tag: "button", name: "Go" },
                  "@e3": { ref: "@e3", role: "link", tag: "a", name: "Widget", href: "/items/widget" },
                },
              },
            },
          };
        }
        if (op === "handoffDetect") {
          return {
            ok: true as const,
            reply: { meta, value: { needed: false, url: "https://shop.example/search" } },
          };
        }
        const step = (args as { step: ActionStep }).step;
        return {
          ok: true as const,
          reply: {
            meta,
            value: {
              ok: true,
              effect: "confirmed" as const,
              op: step.op,
              url: "https://shop.example/search",
              evidence: step.op === "fill" && "value" in step ? { valueReadback: step.value } : {},
            },
          },
        };
      }) as unknown as AgentRunOp;

      const origLog = console.log;
      const origErr = console.error;
      const logs: string[] = [];
      const errs: string[] = [];
      console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
      console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
      const savedPrices = [process.env.BELLJAR_PRICE_INPUT_PER_M, process.env.BELLJAR_PRICE_OUTPUT_PER_M];
      try {
        // 0. A USD cap without explicit prices is refused before any model HTTP call.
        delete process.env.BELLJAR_PRICE_INPUT_PER_M;
        delete process.env.BELLJAR_PRICE_OUTPUT_PER_M;
        const unpriced = parseBrowse([
          "task",
          "x",
          "--model-url",
          baseUrl,
          "--model",
          "m",
          "--max-cost-usd",
          "0.05",
          "--json",
        ]);
        if (typeof unpriced === "number") throw new Error("expected BrowseRequest");
        expect(await runAgentCommand(unpriced, fakeRunOp, cursor)).toBe(1);
        expect(errs.join("\n") + logs.join("\n")).toContain("pricing_required_for_cost_cap");
        expect(httpCalls).toBe(0);
        process.env.BELLJAR_PRICE_INPUT_PER_M = "2.50";
        process.env.BELLJAR_PRICE_OUTPUT_PER_M = "10";
        // A 500-token cap cannot hold this prompt's worst case, so it stops before any HTTP call.
        const tiny = parseBrowse([
          "task",
          "x",
          "--model-url",
          baseUrl,
          "--model",
          "m",
          "--max-tokens",
          "500",
          "--json",
        ]);
        if (typeof tiny === "number") throw new Error("expected BrowseRequest");
        expect(await runAgentCommand(tiny, fakeRunOp, cursor)).toBe(1);
        expect(logs.at(-1) ?? "").toContain("budget_exceeded");
        expect(httpCalls).toBe(0);

        // 1. Valid CLI task run with schema, budget, cache, and transcript. The flow fills a literal,
        // which the cache file stores only with the explicit opt-in.
        process.env.BELLJAR_CACHE_LITERAL_VALUES = "1";
        const req1 = parseBrowse([
          "task",
          "Search widgets",
          "--model-url",
          baseUrl,
          "--model",
          "cli-fixture",
          "--schema",
          schemaPath,
          "--max-steps",
          "5",
          "--max-tokens",
          "20000",
          "--max-cost-usd",
          "0.05",
          "--cache",
          cachePath,
          "--transcript",
          transcriptPath,
          "--json",
        ]);
        expect(typeof req1).toBe("object");
        if (typeof req1 === "number") throw new Error("expected BrowseRequest");
        const rc1 = await runAgentCommand(req1, fakeRunOp, cursor);
        expect(rc1).toBe(0);
        const out1 = JSON.parse(logs.at(-1) ?? "{}") as {
          ok: boolean;
          status: string;
          output?: unknown;
          steps: Array<{ receipt: { evidence: { valueReadback?: string } } }>;
          metrics: { calls: number; totalTokens: number; spentMicroUsd: number; capMicroUsd: number };
        };
        expect(out1.ok).toBe(true);
        // 3 calls x (40 x $2.50/M + 20 x $10/M) = 900 micro-USD, priced and inside the $0.05 cap.
        expect(out1.metrics.spentMicroUsd).toBe(900);
        expect(out1.metrics.capMicroUsd).toBe(50_000);
        expect(out1.status).toBe("completed");
        expect(out1.output).toEqual({ name: "Widget", href: "/items/widget" });
        expect(out1.steps[0]?.receipt.evidence.valueReadback).toBe("[REDACTED]");
        expect(out1.metrics.calls).toBe(3);
        expect(httpCalls).toBe(3);
        expect(statSync(cachePath).mode & 0o777).toBe(0o600);
        expect(statSync(transcriptPath).mode & 0o777).toBe(0o600);
        expect(readFileSync(transcriptPath, "utf8")).not.toContain('"valueReadback":"hello"');

        // 2. Second CLI task run (same goal + --cache, no schema) makes 0 model HTTP calls!
        const req2 = parseBrowse([
          "task",
          "search widgets",
          "--model-url",
          baseUrl,
          "--model",
          "cli-fixture",
          "--cache",
          cachePath,
          "--json",
        ]);
        if (typeof req2 === "number") throw new Error("expected BrowseRequest");
        const rc2 = await runAgentCommand(req2, fakeRunOp, cursor);
        expect(rc2).toBe(0);
        const out2 = JSON.parse(logs.at(-1) ?? "{}") as {
          status: string;
          cacheHits: number;
          metrics: { calls: number };
        };
        expect(out2.status).toBe("completed");
        expect(out2.cacheHits).toBe(1);
        expect(out2.metrics.calls).toBe(0);
        expect(httpCalls).toBe(3);

        // 3. Invalid --max-steps and --on-drift rejected with exit 1.
        const badSteps = parseBrowse(["task", "x", "--max-steps", "101", "--json"]);
        if (typeof badSteps === "number") throw new Error("expected BrowseRequest");
        expect(await runAgentCommand(badSteps, fakeRunOp, cursor)).toBe(1);
        const badDrift = parseBrowse(["task", "x", "--on-drift", "ignore", "--json"]);
        if (typeof badDrift === "number") throw new Error("expected BrowseRequest");
        expect(await runAgentCommand(badDrift, fakeRunOp, cursor)).toBe(1);
      } finally {
        delete process.env.BELLJAR_CACHE_LITERAL_VALUES;
        const [inPrice, outPrice] = savedPrices;
        if (inPrice === undefined) delete process.env.BELLJAR_PRICE_INPUT_PER_M;
        else process.env.BELLJAR_PRICE_INPUT_PER_M = inPrice;
        if (outPrice === undefined) delete process.env.BELLJAR_PRICE_OUTPUT_PER_M;
        else process.env.BELLJAR_PRICE_OUTPUT_PER_M = outPrice;
        console.log = origLog;
        console.error = origErr;
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

/** A fake browser with downloads and PDF; `race` names a path the fake fills just before returning. */
function fileBrowser(race: { path?: string }): () => BelljarBrowser {
  const data = new TextEncoder().encode("%PDF-1.4 fake");
  return () =>
    ({
      async open() {
        return {
          lease: { deadlineMs: Date.now() + 60_000 },
          capabilities: () =>
            describeSessionCapabilities({ transport: "local", role: "owner", capability: "full" }),
          goto: async (url: string) => ({ url, status: 200, receipt: { outcome: "ok" } }),
          snapshot: async () => ({
            snapshotId: 1,
            url: "https://a.test/",
            title: "Files",
            diffMode: "full",
            tree: 'button @e1 "Go"',
            nodes: { "@e1": { ref: "@e1", role: "button", tag: "button", name: "Go" } },
            webMcpTools: [],
          }),
          apiExchanges: () => [],
          exportApiSpec: async () => ({ endpoints: [] }),
          armedOneShotDialogGen: () => null,
          expireOneShotDialog: async () => {},
          detectHandoff: async () => ({ needed: false, url: "https://a.test/" }),
          act: async (step: ActionStep) => ({
            ok: true,
            effect: "confirmed",
            op: step.op,
            url: "https://a.test/",
            evidence: {},
          }),
          tabs: async () => [],
          downloadFile: async (filename: string, dest: string) => {
            writeFileSync(dest, `bytes of ${filename}`);
            if (race.path) writeFileSync(race.path, "raced");
            return { filename, path: dest, bytes: 9 + filename.length, sha256: "f".repeat(64) };
          },
          pdf: async () => {
            if (race.path) writeFileSync(race.path, "raced");
            return {
              data,
              pageCount: 1,
              bytes: data.byteLength,
              sha256: "e".repeat(64),
              mimeType: "application/pdf",
            };
          },
          close: async () => ({ outcome: "ok" }),
        };
      },
      close: async () => {},
    }) as unknown as BelljarBrowser;
}

describe("MCP file outputs stay inside the output dir (fake browser)", () => {
  test("browser_download and browser_pdf refuse host paths, .. and symlink escapes, and never overwrite", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "belljar-mcp-out-unit-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "belljar-mcp-outside-")));
    symlinkSync(outside, join(root, "link"));
    const race: { path?: string } = {};
    const h = { ...harness({ createBrowser: fileBrowser(race), outputDir: root }) };
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const fresh = h.meta(await h.call("browser_download", { sessionId, filename: "a.txt" }));
      expect(String(fresh.path).startsWith(`${root}/out-`)).toBe(true);
      expect(readFileSync(String(fresh.path), "utf8")).toBe("bytes of a.txt");
      const nested = h.meta(
        await h.call("browser_download", { sessionId, filename: "a.txt", outPath: "sub/a.txt" }),
      );
      expect(nested.path).toBe(join(root, "sub", "a.txt"));
      const absolute = h.meta(await h.call("browser_pdf", { sessionId, outPath: join(root, "page.pdf") }));
      expect([absolute.path, readFileSync(join(root, "page.pdf"), "utf8")]).toEqual([
        join(root, "page.pdf"),
        "%PDF-1.4 fake",
      ]);

      const escapes = [
        "/tmp/outside.pdf",
        join(outside, "x.pdf"),
        join(homedir(), ".ssh", "authorized_keys"),
        "../escape.pdf",
        "sub/../../escape.pdf",
        join(root, "sub", "..", "..", "escape.pdf"),
        "link/x.pdf",
        "link/deeper/x.pdf",
        root,
      ];
      for (const outPath of escapes) {
        for (const tool of ["browser_pdf", "browser_download"]) {
          const args =
            tool === "browser_pdf" ? { sessionId, outPath } : { sessionId, filename: "a.txt", outPath };
          expect([tool, outPath, h.err(await h.call(tool, args)).code]).toEqual([
            tool,
            outPath,
            "out_path_outside_root",
          ]);
        }
      }
      expect(readdirSync(outside)).toEqual([]);

      writeFileSync(join(root, "taken.pdf"), "keep");
      expect(h.err(await h.call("browser_pdf", { sessionId, outPath: "taken.pdf" })).code).toBe(
        "out_path_exists",
      );
      // A file created after the existence check is not replaced either (the final step is link, not rename).
      for (const tool of ["browser_pdf", "browser_download"]) {
        race.path = join(root, `${tool}-race.bin`);
        const args = {
          sessionId,
          outPath: race.path,
          ...(tool === "browser_pdf" ? {} : { filename: "a.txt" }),
        };
        expect(h.err(await h.call(tool, args)).code).toBe("out_path_exists");
        expect(readFileSync(race.path, "utf8")).toBe("raced");
      }
      race.path = undefined;
      expect(readFileSync(join(root, "taken.pdf"), "utf8")).toBe("keep");
      expect(readdirSync(root).filter((n) => n.startsWith(".stage-") || n.endsWith(".partial"))).toEqual([]);
    } finally {
      await h.handler.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("without --output-dir, outputs land in one private temp dir and absolute host paths are refused", async () => {
    const h = harness({ createBrowser: fileBrowser({}) });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const first = String(h.meta(await h.call("browser_pdf", { sessionId })).path);
      const second = String(h.meta(await h.call("browser_pdf", { sessionId })).path);
      const dir = join(first, "..", "..");
      expect(join(second, "..", "..")).toBe(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const target = join(tmpdir(), `belljar-mcp-host-${process.pid}.pdf`);
      expect(h.err(await h.call("browser_pdf", { sessionId, outPath: target })).code).toBe(
        "out_path_outside_root",
      );
      rmSync(dir, { recursive: true, force: true });
    } finally {
      await h.handler.close();
    }
  });
});

describe("MCP cancellation is scoped per client", () => {
  test("client A cancelling JSON-RPC id 7 cannot stop client B's id 7", async () => {
    const started: string[] = [];
    const tool = (scope: string) => ({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "browser_agent_run", arguments: { sessionId: scope, goal: "g" } },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        await req.text();
        started.push("call");
        await Bun.sleep(300);
        return Response.json({ choices: [{ message: { content: '{"done":true,"summary":"ok"}' } }] });
      },
    });
    const model = createOpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "m" });
    const h = harness({ createBrowser: fileBrowser({}), model, env: {} });
    try {
      const open = async (scope: string) =>
        JSON.parse(
          (
            (await h.handler.handle(
              {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "browser_open", arguments: { url: "https://a.test/", allow: ["*"] } },
              },
              scope,
            )) as Reply
          ).result?.content?.[0]?.text ?? "{}",
        ).sessionId as string;
      const [sa, sb] = [await open("A"), await open("B")];
      const runA = h.handler.handle(
        { ...tool("A"), params: { name: "browser_agent_run", arguments: { sessionId: sa, goal: "g" } } },
        "A",
      ) as Promise<Reply>;
      const runB = h.handler.handle(
        { ...tool("B"), params: { name: "browser_agent_run", arguments: { sessionId: sb, goal: "g" } } },
        "B",
      ) as Promise<Reply>;
      while (started.length < 2) await Bun.sleep(10);
      await h.handler.handle(
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7, reason: "a_cancelled" },
        },
        "A",
      );
      const status = async (p: Promise<Reply>) =>
        JSON.parse((await p).result?.content?.[0]?.text ?? "{}").status;
      expect([await status(runA), await status(runB)]).toEqual(["stopped", "completed"]);
    } finally {
      await h.handler.close();
      server.stop(true);
    }
  });
});
