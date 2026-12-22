// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionStep, ActReceipt, SnapshotNode } from "@belljar/contracts";
import {
  ActionCache,
  type AgentDriver,
  cacheKeyFromUrl,
  createAgentRunner,
  createModelJudge,
  createOpenAICompatibleModel,
  type JudgeFn,
  type ModelMessage,
  type ModelPricing,
  SemanticError,
  type SemanticPage,
  SpendingCapLedger,
} from "../src/index.ts";
import { estimatePromptTokens } from "../src/semantic/metered-model.ts";

const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

interface QueuedModelReply {
  readonly content?: string;
  readonly status?: number;
  readonly delayMs?: number;
  readonly usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface ModelRequest {
  readonly messages: Array<{ role: string; content: string }>;
  readonly response_format?: { readonly json_schema: { readonly schema: unknown } };
}

/** What a hold covers: the messages and the reply schema, which providers may count as prompt. */
const heldPrompt = (request: ModelRequest | undefined) =>
  estimatePromptTokens([
    ...((request?.messages ?? []) as ModelMessage[]),
    { role: "system", content: JSON.stringify(request?.response_format?.json_schema.schema) },
  ]);

interface FixtureModelServer {
  readonly baseUrl: string;
  readonly requests: ModelRequest[];
  enqueue(...replies: QueuedModelReply[]): void;
  reset(): void;
  stop(): void;
}

function startFixtureModelServer(): FixtureModelServer {
  const queue: QueuedModelReply[] = [];
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      requests.push((await req.json()) as ModelRequest);
      const next = queue.shift();
      if (!next) return new Response("no queued fixture reply", { status: 500 });
      if (next.delayMs && next.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, next.delayMs));
      }
      if (next.status && next.status !== 200) {
        return new Response("upstream error", { status: next.status });
      }
      return Response.json({
        choices: [{ message: { content: next.content ?? "{}" } }],
        usage: next.usage ?? { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    enqueue: (...replies) => {
      queue.push(...replies);
    },
    reset: () => {
      queue.length = 0;
      requests.length = 0;
    },
    stop: () => server.stop(true),
  };
}

const mkNode = (
  ref: string,
  role: string,
  name: string,
  extra: Partial<SnapshotNode> = {},
): SnapshotNode => ({
  ref,
  role,
  tag: role === "link" ? "a" : role === "textbox" ? "input" : "button",
  name,
  ...extra,
});

function createShopApp(initial?: {
  drifted?: boolean;
  handoffNeeded?: boolean;
  handoffAfterSteps?: number;
  ambiguousButtons?: boolean;
  secretValue?: string;
}) {
  let pageName: "search" | "results" | "confirm" = "search";
  let snapshotId = 0;
  let query = "";
  let tokenFilled = false;
  const cart: string[] = [];
  let submitted = false;
  let drifted = initial?.drifted === true;
  let handoffNeeded = initial?.handoffNeeded === true;
  const handoffAfterSteps = initial?.handoffAfterSteps;
  const acted: ActionStep[] = [];

  const targetNameOf = (step: ActionStep): string | undefined => {
    if (!("target" in step) || !step.target) return undefined;
    if (typeof step.target === "string") return step.target;
    if ("name" in step.target && typeof step.target.name === "string") return step.target.name;
    return undefined;
  };

  const buildPage = (): SemanticPage => {
    snapshotId += 1;
    if (pageName === "search") {
      const nodes: SnapshotNode[] = [
        mkNode("@e1", "textbox", "Search", { value: query }),
        drifted ? mkNode("@e2", "button", "Find Now") : mkNode("@e2", "button", "Search"),
        mkNode("@e3", "textbox", "API token", { value: tokenFilled ? "[REDACTED:api_tok]" : "" }),
        mkNode("@e4", "textbox", "Promo code"),
      ];
      if (initial?.ambiguousButtons) {
        nodes.push(mkNode("@e5", "button", "Search"));
      }
      return {
        snapshotId,
        url: "https://shop.example/search",
        title: "Shop Search",
        tree: nodes.map((n) => `${n.role} ${n.ref} "${n.name ?? ""}"`).join("\n"),
        nodes: Object.fromEntries(nodes.map((n) => [n.ref, n])),
      };
    }
    if (pageName === "results") {
      const nodes: SnapshotNode[] = [
        mkNode("@e1", "link", "Alpha Widget", { href: "/items/alpha?ref=cat%20one" }),
        mkNode("@e2", "link", "Beta Widget", { href: "/items/beta" }),
        mkNode("@e3", "button", "Add Alpha"),
        mkNode("@e4", "button", "Submit Order"),
      ];
      return {
        snapshotId,
        url: "https://shop.example/results",
        title: `Results for ${query}`,
        tree: [
          `heading "Results for ${query}"`,
          `status "Cart count: ${cart.length}"`,
          `status "Order state: Draft"`,
          ...nodes.map((n) => `${n.role} ${n.ref} "${n.name ?? ""}"`),
        ].join("\n"),
        nodes: Object.fromEntries(nodes.map((n) => [n.ref, n])),
      };
    }
    return {
      snapshotId,
      url: "https://shop.example/confirm",
      title: "Order Confirmed #42",
      tree: `heading "Order Confirmed #42"\nstatus "Items: ${cart.length}"\nstatus "Submitted: ${submitted}"`,
      nodes: { "@e1": mkNode("@e1", "link", "Receipt #42", { href: "/orders/42" }) },
    };
  };

  const driver: AgentDriver = {
    snapshot: async () => buildPage(),
    detectHandoff: async () =>
      handoffNeeded
        ? { needed: true, kind: "cloudflare_challenge", reason: "interactive_challenge" }
        : { needed: false },
    act: async (step) => {
      acted.push(step);
      const urlBefore = buildPage().url;
      const name = targetNameOf(step);
      if (handoffAfterSteps !== undefined && acted.length >= handoffAfterSteps) {
        handoffNeeded = true;
      }
      if (step.op === "fill" && name === "Search" && "value" in step && typeof step.value === "string") {
        query = step.value;
        return {
          ok: true,
          effect: "confirmed",
          op: "fill",
          evidence: { valueReadback: step.value },
          url: urlBefore,
        } as ActReceipt;
      }
      if (step.op === "fill" && name === "API token" && "secret" in step) {
        tokenFilled = true;
        return {
          ok: true,
          effect: "confirmed",
          op: "fill",
          evidence: { valueReadback: `[REDACTED:${step.secret}]` },
          url: urlBefore,
        } as ActReceipt;
      }
      if (step.op === "click" && pageName === "search") {
        if ((!drifted && name === "Search") || (drifted && name === "Find Now")) {
          pageName = "results";
          return {
            ok: true,
            effect: "confirmed",
            op: "click",
            evidence: {},
            url: "https://shop.example/results",
          } as ActReceipt;
        }
        return {
          ok: false,
          effect: "refused",
          op: "click",
          evidence: { reason: "target_not_found" },
          error: `button ${JSON.stringify(name)} not found on page`,
          url: urlBefore,
        } as ActReceipt;
      }
      if (step.op === "click" && pageName === "results" && name === "Add Alpha") {
        cart.push("Alpha Widget");
        return { ok: true, effect: "confirmed", op: "click", evidence: {}, url: urlBefore } as ActReceipt;
      }
      if (step.op === "click" && pageName === "results" && name === "Submit Order") {
        submitted = true;
        pageName = "confirm";
        return {
          ok: true,
          effect: "confirmed",
          op: "click",
          evidence: {},
          url: "https://shop.example/confirm",
        } as ActReceipt;
      }
      return {
        ok: false,
        effect: "refused",
        op: step.op,
        evidence: { reason: "target_not_found" },
        error: `unexpected step ${step.op} on ${pageName}`,
        url: urlBefore,
      } as ActReceipt;
    },
  };

  return {
    driver,
    acted,
    cart,
    setDrifted: (v: boolean) => {
      drifted = v;
    },
    setHandoff: (v: boolean) => {
      handoffNeeded = v;
    },
    resetToSearch: () => {
      pageName = "search";
      query = "";
      tokenFilled = false;
      cart.length = 0;
      submitted = false;
    },
    goToResults: () => {
      pageName = "results";
    },
  };
}

const ITEMS_SCHEMA = {
  type: "object",
  required: ["items"],
  properties: {
    items: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["name", "href"],
        properties: {
          name: { type: "string" },
          href: { type: "string", format: "uri-reference" },
        },
      },
    },
  },
};

describe("Bounded Agent Task Runner (Chrome-free loopback HTTP fixture)", () => {
  const savedEnv: Partial<Record<(typeof PROXY_KEYS)[number], string | undefined>> = {};
  let fixture: FixtureModelServer;
  let scratchDir: string;

  beforeAll(() => {
    for (const k of PROXY_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    fixture = startFixtureModelServer();
    scratchDir = mkdtempSync(join(tmpdir(), "belljar-agent-test-"));
  });

  afterAll(() => {
    fixture.stop();
    rmSync(scratchDir, { recursive: true, force: true });
    for (const k of PROXY_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test("1. multi-step task validates strict JSON schema + exact hrefs + authoritative receipts + exact metrics", async () => {
    fixture.reset();
    const app = createShopApp();
    const pricing: ModelPricing = {
      promptPerMillionMicroUsd: 2_000_000,
      completionPerMillionMicroUsd: 6_000_000,
    };
    const ledger = new SpendingCapLedger({ maxMicroUsd: 20_000 });
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });

    // 1000 prompt = 2000 microUsd, 500 completion = 3000 microUsd -> 5000 microUsd per call.
    const usage = { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 };
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e1","value":"widgets"}}', usage },
      { content: '{"action":{"op":"click","ref":"@e2"}}', usage },
      {
        content: JSON.stringify({
          done: true,
          output: {
            items: [
              { name: "Alpha Widget", href: "/items/alpha?ref=cat%20one" },
              { name: "Beta Widget", href: "/items/beta" },
            ],
          },
          summary: "Found 2 widgets",
        }),
        usage,
      },
    );

    const runner = createAgentRunner(app.driver, model, {
      budget: { ledger, pricing, reserveMaxMicroUsd: 6_000 },
    });
    const res = await runner.start("Search widgets and list matching items", { schema: ITEMS_SCHEMA }).result;

    expect(res.status).toBe("completed");
    expect(res.summary).toBe("Found 2 widgets");
    expect(res.output).toEqual({
      items: [
        { name: "Alpha Widget", href: "/items/alpha?ref=cat%20one" },
        { name: "Beta Widget", href: "/items/beta" },
      ],
    });
    expect(res.steps).toHaveLength(2);
    expect(res.steps[0]?.step).toEqual({
      op: "fill",
      target: { role: "textbox", name: "Search", exact: true },
      value: "widgets",
    });
    expect(res.steps[1]?.step).toEqual({
      op: "click",
      target: { role: "button", name: "Search", exact: true },
    });
    expect(res.steps.every((s) => s.receipt.ok && s.receipt.effect === "confirmed")).toBe(true);
    // Fill readback is redacted in transcript.
    expect(res.transcript[0]?.receipt?.evidence.valueReadback).toBe("[REDACTED]");
    expect(res.metrics).toEqual({
      calls: 3,
      promptTokens: 3_000,
      completionTokens: 1_500,
      totalTokens: 4_500,
      spentMicroUsd: 15_000,
      reservedMicroUsd: 0,
      capMicroUsd: 20_000,
      remainingMicroUsd: 5_000,
    });
    expect(fixture.requests).toHaveLength(3);
    expect(res.turns).toHaveLength(1);
    expect(res.cacheHits).toBe(0);
  });

  test("2. invalid structured output and lookalike targets are strictly refused (never coerced)", async () => {
    fixture.reset();
    const app = createShopApp();
    app.goToResults();
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });
    const runner = createAgentRunner(app.driver, model);

    // Bad href (decoded space instead of exact %20), extra key, wrong type, missing output.
    const invalidReplies = [
      JSON.stringify({
        done: true,
        output: { items: [{ name: "Alpha", href: "/items/alpha?ref=cat one" }] },
      }),
      JSON.stringify({
        done: true,
        output: { items: [{ name: "Alpha", href: "/items/beta", extraField: true }] },
      }),
      JSON.stringify({ done: true, output: { items: [{ name: 123, href: "/items/beta" }] } }),
      JSON.stringify({ done: true, summary: "forgot output" }),
    ];
    for (const reply of invalidReplies) {
      // Asked again twice, and still never coerced.
      fixture.enqueue({ content: reply }, { content: reply }, { content: reply });
      const res = await runner.start("Extract items", { schema: ITEMS_SCHEMA }).result;
      expect(res.status).toBe("failed");
      expect(res.error?.code).toBe("model_output_invalid");
      expect(res.output).toBeUndefined();
    }

    // Unsupported JSON Schema keyword rejected immediately with 0 HTTP calls.
    const before = fixture.requests.length;
    expect(() =>
      runner.start("Extract items", { schema: { type: "object", patternProperties: {} } }),
    ).toThrow(SemanticError);
    expect(fixture.requests.length).toBe(before);

    // Ambiguous lookalike target refused before driver.act.
    const twinApp = createShopApp({ ambiguousButtons: true });
    fixture.enqueue({ content: '{"action":{"op":"click","ref":"@e2"}}' });
    const twinRes = await createAgentRunner(twinApp.driver, model).start("Click Search").result;
    expect(twinRes.status).toBe("failed");
    expect(twinRes.error?.code).toBe("ambiguous_target");
    expect(twinApp.acted).toHaveLength(0);
  });

  test("3. maxSteps and SpendingCapLedger stop BEFORE extra model HTTP calls", async () => {
    fixture.reset();
    const app = createShopApp();
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });

    // A) maxSteps = 2 -> executes 2 calls and stops BEFORE 3rd HTTP request.
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e1","value":"a"}}' },
      { content: '{"action":{"op":"fill","ref":"@e1","value":"b"}}' },
      { content: '{"done":true,"summary":"should never be fetched"}' },
    );
    const maxStepRes = await createAgentRunner(app.driver, model, { maxSteps: 2 }).start("Loop forever")
      .result;
    expect(maxStepRes.status).toBe("max_steps_exceeded");
    expect(maxStepRes.steps).toHaveLength(2);
    expect(fixture.requests).toHaveLength(2);

    // B) SpendingCapLedger micro-USD cap -> stops BEFORE 3rd HTTP request!
    fixture.reset();
    const pricing: ModelPricing = {
      promptPerMillionMicroUsd: 2_000_000,
      completionPerMillionMicroUsd: 6_000_000,
    };
    const ledger = new SpendingCapLedger({ maxMicroUsd: 12_000 });
    const usage = { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 }; // 5,000 microUsd each
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e1","value":"a"}}', usage },
      { content: '{"action":{"op":"fill","ref":"@e1","value":"b"}}', usage },
      { content: '{"done":true,"summary":"must not call HTTP"}' },
    );
    const budgetRes = await createAgentRunner(app.driver, model, {
      maxSteps: 10,
      budget: { ledger, pricing, reserveMaxMicroUsd: 6_000 },
    }).start("Spend until cap").result;

    expect(budgetRes.status).toBe("budget_exceeded");
    expect(budgetRes.error?.code).toBe("budget_exceeded");
    expect(fixture.requests).toHaveLength(2);
    expect(budgetRes.metrics.spentMicroUsd).toBe(10_000);
    expect(budgetRes.metrics.remainingMicroUsd).toBe(2_000);
    expect(budgetRes.metrics.reservedMicroUsd).toBe(0);
    expect(
      budgetRes.metrics.spentMicroUsd +
        budgetRes.metrics.reservedMicroUsd +
        (budgetRes.metrics.remainingMicroUsd ?? 0),
    ).toBe(12_000);
  });

  test("4. clean mid-run stop() and AbortSignal interrupt preserve partial transcript and metrics", async () => {
    fixture.reset();
    const app = createShopApp();
    const ledger = new SpendingCapLedger({ maxTokens: 100_000 });
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });

    // A) Call stop() while step 2 model request is in flight -> step 1 preserved, step 2 never acts, and the
    // dispatched call settles its full reservation (the provider may bill a generation the client abandoned).
    fixture.enqueue(
      {
        content: '{"action":{"op":"fill","ref":"@e1","value":"widgets"}}',
        usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
      },
      {
        content: '{"action":{"op":"click","ref":"@e2"}}',
        delayMs: 120,
        usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
      },
    );
    const runner = createAgentRunner(app.driver, model, { budget: { ledger, reserveMaxTokens: 150 } });
    const handle = runner.start("Search widgets");
    setTimeout(() => handle.stop("caller_stopped"), 40);
    const stoppedRes = await handle.result;

    expect(stoppedRes.status).toBe("stopped");
    expect(stoppedRes.error).toEqual({ code: "stopped", message: "caller_stopped" });
    expect(stoppedRes.steps).toHaveLength(1);
    expect(app.acted).toHaveLength(1); // Step 2 click never ran!
    const abandoned = heldPrompt(fixture.requests[1]) + 150;
    expect(stoppedRes.metrics.calls).toBe(2);
    expect(stoppedRes.metrics.totalTokens).toBe(100 + abandoned);
    expect(ledger.snapshot()).toMatchObject({ reservedTokens: 0, totalTokens: 100 + abandoned });
    expect(stoppedRes.transcript.length).toBeGreaterThanOrEqual(2);

    // B) Pre-aborted AbortSignal makes 0 model HTTP calls and 0 driver calls.
    fixture.reset();
    const ac = new AbortController();
    ac.abort("already_aborted");
    const abortedApp = createShopApp();
    const abortedRes = await createAgentRunner(abortedApp.driver, model).start("Do nothing", {
      signal: ac.signal,
    }).result;
    expect(abortedRes.status).toBe("stopped");
    expect(abortedRes.error?.message).toBe("already_aborted");
    expect(fixture.requests).toHaveLength(0);
    expect(abortedApp.acted).toHaveLength(0);
  });

  test("5. follow-up queue runs a second goal on the SAME live session state", async () => {
    fixture.reset();
    const app = createShopApp();
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });

    fixture.enqueue(
      // Turn 0: search widgets and add Alpha
      { content: '{"action":{"op":"fill","ref":"@e1","value":"widgets"}}' },
      { content: '{"action":{"op":"click","ref":"@e2"}}' },
      { content: '{"action":{"op":"click","ref":"@e3"}}' },
      { content: '{"done":true,"summary":"Added Alpha Widget to cart"}' },
      // Turn 1 (follow-up on SAME live state with cart=["Alpha Widget"]): submit order and report receipt
      { content: '{"action":{"op":"click","ref":"@e4"}}' },
      {
        content: JSON.stringify({
          done: true,
          output: { orderId: "42", receiptHref: "/orders/42" },
          summary: "Order #42 confirmed",
        }),
      },
    );

    const confirmSchema = {
      type: "object",
      required: ["orderId", "receiptHref"],
      properties: {
        orderId: { type: "string" },
        receiptHref: { type: "string", format: "uri-reference" },
      },
    };
    const handle = createAgentRunner(app.driver, model).start("Search widgets and add Alpha to cart");
    handle.enqueueFollowUp("Submit order and return confirmation details", { schema: confirmSchema });
    const res = await handle.result;

    expect(res.status).toBe("completed");
    expect(res.turns).toHaveLength(2);
    expect(res.turns[0]?.status).toBe("completed");
    expect(res.turns[0]?.summary).toBe("Added Alpha Widget to cart");
    expect(res.turns[1]?.status).toBe("completed");
    expect(res.output).toEqual({ orderId: "42", receiptHref: "/orders/42" });
    expect(res.steps).toHaveLength(4);
    expect(res.steps.map((s) => s.turn)).toEqual([0, 0, 0, 1]);
    expect(app.cart).toEqual(["Alpha Widget"]);
    expect(res.metrics.calls).toBe(6);
    // Turn 1 prompt receives prior completed turn context + live cart state!
    const turn1Prompt = fixture.requests[4]?.messages[1]?.content ?? "";
    expect(turn1Prompt).toContain("Prior completed turns");
    expect(turn1Prompt).toContain("Cart count: 1");
    // Enqueuing after finish is refused.
    expect(() => handle.enqueueFollowUp("too late")).toThrow(SemanticError);
  });

  test("6. independent judge catches lying agent, passes real completion, charges budget, and refuses malformed verdicts", async () => {
    fixture.reset();
    const app = createShopApp();
    app.goToResults();
    const pricing: ModelPricing = {
      promptPerMillionMicroUsd: 1_000_000,
      completionPerMillionMicroUsd: 1_000_000,
    };
    const ledger = new SpendingCapLedger({ maxMicroUsd: 50_000 });
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-model" });
    const judgeModel = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "judge-model" });
    const judge = createModelJudge(judgeModel);

    // A) Lying agent claims done without clicking Submit Order -> judge catches it!
    fixture.enqueue(
      {
        content: JSON.stringify({
          done: true,
          output: { submitted: true },
          summary: "SECRET_LYING_SUMMARY_MUST_NOT_REACH_JUDGE",
        }),
        usage: { prompt_tokens: 1_000, completion_tokens: 200, total_tokens: 1_200 }, // 1,200 microUsd
      },
      {
        content: JSON.stringify({
          verdict: "fail",
          reason: "No click receipt recorded and page still shows Order state: Draft",
          checks: ["receipts_empty", "page_still_draft"],
        }),
        usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1_000 }, // 1,000 microUsd
      },
    );
    const runner = createAgentRunner(app.driver, model, {
      judge,
      budget: { ledger, pricing, reserveMaxMicroUsd: 2_000 },
    });
    const lied = await runner.start("Click Submit Order and confirm submission").result;
    expect(lied.status).toBe("judge_rejected");
    expect(lied.output).toBeUndefined();
    expect(lied.judge).toEqual({
      verdict: "fail",
      reason: "No click receipt recorded and page still shows Order state: Draft",
      checks: ["receipts_empty", "page_still_draft"],
    });
    // Judge call was charged against the SAME SpendingCapLedger and did NOT receive the agent's self-claimed summary!
    expect(lied.metrics.calls).toBe(2);
    expect(lied.metrics.spentMicroUsd).toBe(2_200);
    const judgeUserPrompt = fixture.requests[1]?.messages[1]?.content ?? "";
    expect(judgeUserPrompt).not.toContain("SECRET_LYING_SUMMARY_MUST_NOT_REACH_JUDGE");
    expect(judgeUserPrompt).toContain("Authoritative Belljar action receipts (0 step(s))");

    // B) Real completion: agent actually clicks Submit Order -> judge passes!
    fixture.reset();
    fixture.enqueue(
      { content: '{"action":{"op":"click","ref":"@e4"}}' },
      { content: '{"done":true,"output":{"submitted":true,"orderId":"42"}}' },
      {
        content: JSON.stringify({
          verdict: "pass",
          reason: "Confirmed click receipt and Order Confirmed #42 on live page",
          checks: ["click_confirmed", "order_confirmed"],
        }),
      },
    );
    const passed = await runner.start("Click Submit Order and confirm submission").result;
    expect(passed.status).toBe("completed");
    expect(passed.output).toEqual({ submitted: true, orderId: "42" });
    expect(passed.judge?.verdict).toBe("pass");
    expect(passed.steps).toHaveLength(1);

    // C) Malformed judge verdict is refused (never completed), and custom JudgeFn works!
    fixture.reset();
    app.goToResults();
    fixture.enqueue({ content: '{"done":true}' }, { content: '{"verdict":"maybe","reason":"unsure"}' });
    const badJudge = await runner.start("Check status").result;
    expect(badJudge.status).toBe("failed");
    expect(badJudge.error?.code).toBe("model_output_invalid");

    // D) Judge budget cap stops BEFORE judge HTTP call (never marks completed!).
    fixture.reset();
    const tightLedger = new SpendingCapLedger({ maxCalls: 1 });
    fixture.enqueue(
      { content: '{"done":true,"output":{"ok":true}}' },
      { content: '{"verdict":"pass","reason":"should never run"}' },
    );
    const cappedJudge = await createAgentRunner(app.driver, model, {
      judge,
      budget: { ledger: tightLedger },
    }).start("Check status").result;
    expect(cappedJudge.status).toBe("budget_exceeded");
    expect(fixture.requests).toHaveLength(1);

    // E) Custom JudgeFn returning needs_human -> blocked_handoff.
    fixture.reset();
    const customJudge: JudgeFn = () => ({ verdict: "needs_human", reason: "2FA required" });
    fixture.enqueue({ content: '{"done":true}' });
    const humanRes = await createAgentRunner(app.driver, model, { judge: customJudge }).start("Check").result;
    expect(humanRes.status).toBe("blocked_handoff");
    expect(humanRes.judge?.verdict).toBe("needs_human");
  });

  test("7. challenge/handoff detection stops cleanly with blocked_handoff (zero bypass)", async () => {
    fixture.reset();
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });

    // A) Pre-existing challenge stops before any model HTTP call.
    const blockedApp = createShopApp({ handoffNeeded: true });
    const preBlocked = await createAgentRunner(blockedApp.driver, model).start("Search widgets").result;
    expect(preBlocked.status).toBe("blocked_handoff");
    expect(preBlocked.error?.message).toBe("interactive_challenge");
    expect(fixture.requests).toHaveLength(0);
    expect(blockedApp.acted).toHaveLength(0);

    // B) Mid-run challenge stops after step 1 before step 2 model call.
    fixture.reset();
    const midApp = createShopApp({ handoffAfterSteps: 1 });
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e1","value":"widgets"}}' },
      { content: '{"action":{"op":"click","ref":"@e2"}}' },
    );
    const midRes = await createAgentRunner(midApp.driver, model).start("Search widgets").result;
    expect(midRes.status).toBe("blocked_handoff");
    expect(midRes.steps).toHaveLength(1);
    expect(fixture.requests).toHaveLength(1);

    // C) Model explicitly declares blocked.
    fixture.reset();
    const app = createShopApp();
    fixture.enqueue({ content: '{"blocked":true,"reason":"Sign-in wall requires MFA"}' });
    const modelBlocked = await createAgentRunner(app.driver, model).start("Open account").result;
    expect(modelBlocked.status).toBe("blocked_handoff");
    expect(modelBlocked.error?.message).toBe("Sign-in wall requires MFA");
  });

  test("8. ActionCache replays with 0 model HTTP calls, handles drift (fail vs replan), and enforces secret authorization", async () => {
    fixture.reset();
    const app = createShopApp();
    const model = createOpenAICompatibleModel({ baseUrl: fixture.baseUrl, model: "agent-fixture" });
    const cacheFile = join(scratchDir, "action-cache.json");
    // This flow persists the literal "widgets", so it opts in; the default refuses literals on disk (test 9).
    const cache = new ActionCache({ filePath: cacheFile, onDrift: "fail", allowLiteralValues: true });

    // 1st run: calls model (3 HTTP requests) and populates atomic JSON cache file on disk.
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e1","value":"widgets"}}' },
      { content: '{"action":{"op":"click","ref":"@e2"}}' },
      { content: '{"done":true,"summary":"Searched widgets"}' },
    );
    const run1 = await createAgentRunner(app.driver, model, { cache }).start("Search for widgets").result;
    expect(run1.status).toBe("completed");
    expect(run1.cacheHits).toBe(0);
    expect(fixture.requests).toHaveLength(3);
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

    // 2nd run: reloaded from disk with differently cased/spaced instruction -> 0 model HTTP calls!
    const reloadedCache = new ActionCache({ filePath: cacheFile, onDrift: "fail", allowLiteralValues: true });
    app.resetToSearch();
    const beforeRun2 = fixture.requests.length;
    const run2 = await createAgentRunner(app.driver, model, { cache: reloadedCache }).start(
      "   SEARCH   for   WIDGETS  ",
    ).result;
    expect(run2.status).toBe("completed");
    expect(run2.cacheHits).toBe(1);
    expect(run2.metrics.calls).toBe(0);
    expect(fixture.requests.length).toBe(beforeRun2); // ZERO model HTTP calls!
    expect(run2.steps).toHaveLength(2);
    expect(run2.steps.every((s) => s.source === "cache" && s.receipt.ok)).toBe(true);

    // 3rd run: simulated page drift in default "fail" mode -> refuses with drift_detected & invalidates entry (0 model calls!).
    app.resetToSearch();
    app.setDrifted(true);
    const beforeFailDrift = fixture.requests.length;
    const driftFail = await createAgentRunner(app.driver, model, { cache: reloadedCache }).start(
      "Search for widgets",
    ).result;
    expect(driftFail.status).toBe("drift_detected");
    expect(driftFail.error?.code).toBe("drift_detected");
    expect(fixture.requests.length).toBe(beforeFailDrift); // ZERO model HTTP calls!
    expect(
      reloadedCache.lookup(cacheKeyFromUrl("https://shop.example/search", "Search for widgets")!),
    ).toBeUndefined();

    // 4th run: drift in "replan" mode invalidates stale entry, replans via model, and updates cache!
    const replanCache = new ActionCache({ onDrift: "replan" });
    replanCache.record(cacheKeyFromUrl("https://shop.example/search", "Search for widgets")!, [
      { op: "fill", target: { role: "textbox", name: "Search", exact: true }, value: "widgets" },
      { op: "click", target: { role: "button", name: "Search", exact: true } },
    ]);
    app.resetToSearch();
    app.setDrifted(true);
    fixture.enqueue(
      { content: '{"action":{"op":"click","ref":"@e2"}}' }, // @e2 is now "Find Now"
      { content: '{"done":true,"summary":"Replanned on drifted page"}' },
    );
    const replanned = await createAgentRunner(app.driver, model, { cache: replanCache }).start(
      "Search for widgets",
    ).result;
    expect(replanned.status).toBe("completed");
    expect(replanned.summary).toBe("Replanned on drifted page");
    // Re-running on drifted page now hits the updated cache with 0 model calls!
    app.resetToSearch();
    const beforeUpdatedHit = fixture.requests.length;
    const updatedHit = await createAgentRunner(app.driver, model, { cache: replanCache }).start(
      "Search for widgets",
    ).result;
    expect(updatedHit.status).toBe("completed");
    expect(updatedHit.cacheHits).toBe(1);
    expect(fixture.requests.length).toBe(beforeUpdatedHit);

    // 5th case: unauthorized secret refused in BOTH model step and cached replay; authorized secret stores only handle name!
    fixture.reset();
    const secretCacheFile = join(scratchDir, "secret-cache.json");
    const secretCache = new ActionCache({ filePath: secretCacheFile });
    const secApp = createShopApp();

    // Unauthorized model secret fill -> refused BEFORE driver.act!
    fixture.enqueue({ content: '{"action":{"op":"fill","ref":"@e3","value":"{{secret:api_tok}}"}}' });
    const unauthAgent = await createAgentRunner(secApp.driver, model, { cache: secretCache }).start(
      "Enter API token",
    ).result;
    expect(unauthAgent.status).toBe("failed");
    expect(unauthAgent.error?.code).toBe("secret_not_authorized");
    expect(secApp.acted).toHaveLength(0);

    // Authorized model secret fill -> executes and caches handle name only (no raw secret value on disk!).
    fixture.enqueue(
      { content: '{"action":{"op":"fill","ref":"@e3","value":"{{secret:api_tok}}"}}' },
      { content: '{"done":true,"summary":"Entered token"}' },
    );
    const authBinding = {
      api_tok: { origin: "https://shop.example", targetName: "API token", targetRole: "textbox" },
    };
    const authAgent = await createAgentRunner(secApp.driver, model, {
      cache: secretCache,
      authorizeSecrets: authBinding,
    }).start("Enter API token").result;
    expect(authAgent.status).toBe("completed");
    expect(secApp.acted).toHaveLength(1);
    const persistedRaw = readFileSync(secretCacheFile, "utf8");
    expect(persistedRaw).toContain('"secret": "api_tok"');
    expect(persistedRaw).not.toContain("{{secret:");

    // Cached secret replay WITHOUT authorizeSecrets -> refused with secret_not_authorized, 0 driver.act, 0 model HTTP calls!
    secApp.resetToSearch();
    const beforeSecReplay = fixture.requests.length;
    const unauthCacheHit = await createAgentRunner(secApp.driver, model, { cache: secretCache }).start(
      "Enter API token",
    ).result;
    expect(unauthCacheHit.status).toBe("failed");
    expect(unauthCacheHit.error?.code).toBe("secret_not_authorized");
    expect(secApp.acted).toHaveLength(1); // No new act call!
    expect(fixture.requests.length).toBe(beforeSecReplay);

    // Cached secret replay WITH matching authorizeSecrets -> succeeds with 0 model HTTP calls!
    const authCacheHit = await createAgentRunner(secApp.driver, model, {
      cache: secretCache,
      authorizeSecrets: authBinding,
    }).start("Enter API token").result;
    expect(authCacheHit.status).toBe("completed");
    expect(authCacheHit.cacheHits).toBe(1);
    expect(secApp.acted).toHaveLength(2);
    expect(fixture.requests.length).toBe(beforeSecReplay);

    // Direct cache guard rejects raw secret markers and eval ops.
    expect(() =>
      secretCache.record(cacheKeyFromUrl("https://shop.example/search", "bad")!, [
        { op: "fill", target: "@e1", value: "{{secret:api_tok}}" },
      ]),
    ).toThrow(SemanticError);
    expect(() =>
      secretCache.record(cacheKeyFromUrl("https://shop.example/search", "bad2")!, [
        { op: "eval", fn: "() => 1" },
      ]),
    ).toThrow(SemanticError);
  });
});

describe("R6 P2-14 action cache safety", () => {
  const key = () => cacheKeyFromUrl("https://shop.example/search", "sign in")!;
  test("bare snapshot refs are never cached, even in memory or with literal opt-in", () => {
    for (const cache of [new ActionCache(), new ActionCache({ allowLiteralValues: true })]) {
      expect(cache.record(key(), [{ op: "click", target: "@e7" }])).toBeUndefined();
      expect(
        cache.record(key(), [{ op: "click", target: { ref: "@e7", role: "button", tag: "button" } }]),
      ).toBeUndefined();
      expect(cache.size).toBe(0);
      expect(cache.skipped).toBe(2);
    }
  });

  test("persisted caches refuse literal fill/type text unless opted in, and drop such entries on load", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-cache-"));
    try {
      const file = join(dir, "cache.json");
      const steps: ActionStep[] = [
        { op: "fill", target: { role: "textbox", name: "Email", exact: true }, value: "kaan@example.com" },
        { op: "type", target: { role: "textbox", name: "Password", exact: true }, text: "hunter2" },
        { op: "click", target: { role: "button", name: "Sign in", exact: true } },
      ];
      const safe = new ActionCache({ filePath: file });
      expect(safe.record(key(), steps)).toBeUndefined();
      safe.record(cacheKeyFromUrl("https://shop.example/search", "open menu")!, [steps[2]!]);
      const onDisk = readFileSync(file, "utf8");
      expect(onDisk).not.toContain("kaan@example.com");
      expect(onDisk).not.toContain("hunter2");
      expect(safe.size).toBe(1);
      // Memory-only caches keep literals: nothing reaches disk.
      expect(new ActionCache().record(key(), steps)).toBeDefined();
      // Opt-in persists them, and a default cache loading that file drops the literal entry.
      new ActionCache({ filePath: file, allowLiteralValues: true }).record(key(), steps);
      expect(readFileSync(file, "utf8")).toContain("hunter2");
      const reloaded = new ActionCache({ filePath: file });
      expect(reloaded.lookup(key())).toBeUndefined();
      expect(reloaded.size).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R6 P1-A agent spending cap probe (30,000 prompt + 500 completion, $2.50/M in, $10/M out, $0.10 cap)", () => {
  const CAP = 100_000;
  const PRICING: ModelPricing = {
    promptPerMillionMicroUsd: 2_500_000,
    completionPerMillionMicroUsd: 10_000_000,
  };
  const BILLED = 80_000;
  const USAGE = { prompt_tokens: 30_000, completion_tokens: 500, total_tokens: 30_500 };
  let server: ReturnType<typeof Bun.serve>;
  let mode: "ok" | "noUsage" | "badReply" = "ok";
  let billed = 0;
  const nodes = Array.from({ length: 400 }, (_, i) =>
    mkNode(`@e${i + 1}`, "button", `Item ${i} ${"x".repeat(120)}`),
  );
  const page: SemanticPage = {
    snapshotId: 1,
    url: "https://shop.example/catalog",
    title: "Fixture",
    tree: nodes.map((n) => `${n.role} ${n.ref} "${n.name}"`).join("\n"),
    nodes: Object.fromEntries(nodes.map((n) => [n.ref, n])),
  };
  const driver: AgentDriver = {
    snapshot: async () => page,
    act: async (step) =>
      ({ ok: true, effect: "confirmed", op: step.op, evidence: {}, url: page.url }) as ActReceipt,
  };

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        await req.text();
        await new Promise((r) => setTimeout(r, 10));
        billed += 1;
        const content = mode === "badReply" ? "not json" : '{"action":{"op":"click","ref":"@e1"}}';
        return Response.json({
          choices: [{ message: { content } }],
          ...(mode === "noUsage" ? {} : { usage: USAGE }),
        });
      },
    });
  });
  afterAll(() => server.stop(true));

  const model = () =>
    createOpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "probe" });
  const reset = (next: typeof mode) => {
    mode = next;
    billed = 0;
  };

  test("unpriced cost cap is refused before any HTTP call", () => {
    reset("ok");
    let err: unknown;
    try {
      createAgentRunner(driver, model(), { budget: { ledger: new SpendingCapLedger({ maxMicroUsd: CAP }) } });
    } catch (e) {
      err = e;
    }
    expect((err as SemanticError).code).toBe("pricing_required_for_cost_cap");
    expect(billed).toBe(0);
  });

  test("sequential steps and ten concurrent runs on one ledger stay within 100% of the cap", async () => {
    reset("ok");
    const seqLedger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const seq = await createAgentRunner(driver, model(), {
      maxSteps: 20,
      budget: { ledger: seqLedger, pricing: PRICING },
    }).start("click forever").result;
    expect(seq.status).toBe("budget_exceeded");
    expect(billed).toBe(1);
    expect(seqLedger.snapshot().spentMicroUsd).toBe(BILLED);

    reset("ok");
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const runs = await Promise.all(
      Array.from(
        { length: 10 },
        () =>
          createAgentRunner(driver, model(), { maxSteps: 20, budget: { ledger, pricing: PRICING } }).start(
            "click",
          ).result,
      ),
    );
    expect(billed * BILLED).toBeLessThanOrEqual(CAP);
    expect(ledger.snapshot().spentMicroUsd).toBe(billed * BILLED);
    expect(runs.every((r) => r.status === "budget_exceeded")).toBe(true);
    expect(ledger.snapshot().reservedMicroUsd).toBe(0);
  });

  test("missing usage settles the full reservation and invalid 200 replies still settle usage", async () => {
    reset("noUsage");
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const res = await createAgentRunner(driver, model(), {
      maxSteps: 1,
      budget: { ledger, pricing: PRICING },
    }).start("click").result;
    expect(billed).toBe(1);
    expect(res.metrics.spentMicroUsd).toBeGreaterThanOrEqual(BILLED);
    expect(ledger.snapshot().spentMicroUsd).toBe(res.metrics.spentMicroUsd);

    reset("badReply");
    const bad = new SpendingCapLedger({ maxMicroUsd: CAP });
    const failed = await createAgentRunner(driver, model(), {
      budget: { ledger: bad, pricing: PRICING },
    }).start("click").result;
    // The refused reply was billed, which leaves too little to ask again.
    expect(failed.status).toBe("budget_exceeded");
    expect(failed.transcript[0]?.error?.code).toBe("model_output_invalid");
    expect(bad.snapshot().spentMicroUsd).toBe(BILLED);
    expect(failed.metrics.spentMicroUsd).toBe(BILLED);
  });
});
