import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { BelljarBrowser } from "@belljar/sdk";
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
}

/** Deterministic stand-in for the SDK browser: no Chrome, no network. */
function fakeBrowser(log: FakeLog, opts: { forms?: boolean; api?: boolean } = {}): () => BelljarBrowser {
  let opened = 0;
  return () =>
    ({
      async open(o: Record<string, unknown>) {
        log.opens.push(o);
        const index = ++opened;
        const ttlMs = typeof o.ttlMs === "number" ? o.ttlMs : 0;
        const deadlineMs = Date.now() + ttlMs;
        const tabs = [{ targetId: "t1", url: "https://a.test/", title: "Fake", active: true }];
        const webMcpTools = opts.forms
          ? [
              {
                name: "add_item",
                source: "declarative_form",
                description: "Add",
                inputSchema: { type: "object", properties: { title: { type: "string" } } },
              },
            ]
          : [];
        const personaSummary =
          o.persona !== undefined || o.stealth
            ? { id: "fake-desktop:de", preset: "desktop", geo: "DE" }
            : undefined;
        return {
          lease: { deadlineMs },
          ...(personaSummary ? { persona: personaSummary } : {}),
          goto: async (url: string) => ({ url, status: 200, receipt: { outcome: "ok" } }),
          snapshot: async () => ({
            snapshotId: 1,
            url: "https://a.test/",
            title: "Fake",
            diffMode: "full",
            nodes: { "@e1": {}, "@e2": {} },
            tree: TREE,
            webMcpTools,
          }),
          searchSnapshot: async () => ({
            matchText: 'button @e1 "Say \\"hi\\""',
            totalLines: 3,
            matchedLines: 1,
          }),
          run: async (steps: Array<{ op: string }>, options?: Record<string, unknown>) => {
            log.runs.push({ session: index, steps, ...(options ? { options } : {}) });
            return {
              ok: true,
              outcome: "ok",
              url: "https://a.test/",
              title: "Fake",
              steps: steps.map((s, i) => ({ index: i, op: s.op, ok: true })),
              snapshot: { snapshotId: 2, diffMode: "diff", tree: DIFF_TREE, webMcpTools },
            };
          },
          apiExchanges: () => (opts.api ? [{}] : []),
          exportApiSpec: async () => ({
            endpoints: opts.api
              ? [
                  {
                    method: "GET",
                    origin: "https://a.test",
                    urlTemplate: "https://a.test/api/items",
                    pathParams: [],
                    queryParams: {},
                  },
                ]
              : [],
          }),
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

function harness(
  options: Parameters<typeof createMcpHandler>[0] = {},
  fake: { forms?: boolean; api?: boolean } = {},
) {
  const log: FakeLog = { opens: [], runs: [], tabCalls: [] };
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
