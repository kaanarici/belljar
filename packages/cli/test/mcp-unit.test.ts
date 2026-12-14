import { describe, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { resolve } from "node:path";
import { describeSessionCapabilities } from "@belljar/contracts";
import { type BelljarBrowser, UnsupportedRemoteOperationError } from "@belljar/sdk";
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
  test("hover, back, forward, upload, and secret fill parse into exact ActionSteps", async () => {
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
        { op: "fill", target: "@e2", secret: "work_email" },
        { op: "type", target: "@e2", text: "hi", delayMs: 5 },
      ];
      h.meta(await h.call("browser_act", { sessionId, steps }));
      expect(h.log.runs[0]?.steps).toEqual(steps);

      const bad = async (step: unknown): Promise<string> =>
        h.err(await h.call("browser_act", { sessionId, steps: [step] })).message;
      expect(await bad({ op: "upload", target: "@e2", files: [] })).toContain("files");
      expect(await bad({ op: "upload", target: "@e2" })).toContain("files");
      expect(await bad({ op: "fill", target: "@e2", value: "x", secret: "s" })).toContain("exactly one");
      expect(await bad({ op: "fill", target: "@e2" })).toContain("exactly one");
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
      expect(Object.keys(item.properties as object)).toContain("secret");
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
