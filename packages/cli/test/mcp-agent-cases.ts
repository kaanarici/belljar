// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { describeSessionCapabilities } from "@belljar/contracts";
import { type ActionStep, type BelljarBrowser, createOpenAICompatibleModel } from "@belljar/sdk";
import { withUnsetProxy } from "./agent-cli-fixture.ts";
import { harness, type Reply } from "./mcp-harness.ts";

function agentFixture() {
  const state = { httpCalls: 0, replyDelayMs: 0, handoffNeeded: false };
  const queued: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      await req.text();
      state.httpCalls += 1;
      if (state.replyDelayMs > 0) await new Promise((r) => setTimeout(r, state.replyDelayMs));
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
            state.handoffNeeded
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

  return { state, agentBrowser, model, queued, acted, server };
}
async function checkAgent({ state, agentBrowser, model, queued, acted }: ReturnType<typeof agentFixture>) {
  const { handler, rpc, call, meta, err } = harness({ createBrowser: agentBrowser, model, env: {} });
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

    // Out-of-bounds maxSteps rejected before the first model HTTP call.
    expect(err(await call("browser_agent_run", { sessionId, goal: "x", maxSteps: 101 })).code).toBe(
      "invalid_arguments",
    );
    expect(state.httpCalls).toBe(0);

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
    const callsBeforeCacheHit = state.httpCalls;
    const c2 = meta(await call("browser_agent_run", { sessionId, goal: "  click   go ", useCache: true }));
    expect(c2.status).toBe("completed");
    expect(c2.cacheHits).toBe(1);
    expect((c2.metrics as { calls: number }).calls).toBe(0);
    expect(state.httpCalls).toBe(callsBeforeCacheHit);

    // Blocked handoff stops cleanly with 0 model HTTP calls.
    state.handoffNeeded = true;
    const callsBeforeBlocked = state.httpCalls;
    const blocked = meta(await call("browser_agent_run", { sessionId, goal: "Continue" }));
    expect(blocked.status).toBe("blocked_handoff");
    expect(state.httpCalls).toBe(callsBeforeBlocked);
    state.handoffNeeded = false;

    // A USD cap without server prices is refused before the first model HTTP call.
    const callsBeforeUnpriced = state.httpCalls;
    expect(err(await call("browser_agent_run", { sessionId, goal: "x", maxCostUsd: "0.10" })).code).toBe(
      "pricing_required_for_cost_cap",
    );
    expect(state.httpCalls).toBe(callsBeforeUnpriced);

    // Cancelling the MCP request stops the run mid model call; the pending click never runs.
    queued.push('{"action":{"op":"click","ref":"@e2"}}');
    state.replyDelayMs = 400;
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
    state.replyDelayMs = 0;
    queued.length = 0;
    expect(cancelled.status).toBe("stopped");
    expect((cancelled.error as { message: string }).message).toBe("user_cancelled");
    expect(acted.length).toBe(actedBefore);
  } finally {
    await handler.close();
  }
}
async function checkPrices({ state, agentBrowser, model, queued }: ReturnType<typeof agentFixture>) {
  const {
    handler: priced,
    call: pcall,
    meta,
  } = harness({
    createBrowser: agentBrowser,
    model,
    env: { BELLJAR_PRICE_INPUT_PER_M: "2.50", BELLJAR_PRICE_OUTPUT_PER_M: "10" },
  });
  try {
    const sid = String(
      meta(await pcall("browser_open", { url: "https://shop.example/search", allow: ["*"] })).sessionId,
    );
    const before = state.httpCalls;
    const tooSmall = meta(
      await pcall("browser_agent_run", { sessionId: sid, goal: "x", maxCostUsd: "0.001" }),
    );
    expect(tooSmall.status).toBe("budget_exceeded");
    expect(state.httpCalls).toBe(before);
    queued.push('{"done":true,"summary":"ok"}');
    const ran = meta(await pcall("browser_agent_run", { sessionId: sid, goal: "x", maxCostUsd: "0.10" }));
    expect(ran.status).toBe("completed");
    // 50 x $2.50/M + 25 x $10/M = 375 micro-USD.
    expect((ran.metrics as { spentMicroUsd: number; capMicroUsd: number }).spentMicroUsd).toBe(375);
    expect((ran.metrics as { spentMicroUsd: number; capMicroUsd: number }).capMicroUsd).toBe(100_000);
  } finally {
    await priced.close();
  }
}
test("browser_agent_run is listed ONLY when a model is configured, bounds maxSteps, runs tasks/cache/handoff", async () => {
  await withUnsetProxy(async () => {
    const noModel = harness();
    try {
      expect((await noModel.tools()).map((t) => t.name)).not.toContain("browser_agent_run");
    } finally {
      await noModel.handler.close();
    }

    const fixture = agentFixture();
    try {
      await checkAgent(fixture);
      await checkPrices(fixture);
    } finally {
      fixture.server.stop(true);
    }
  });
});
