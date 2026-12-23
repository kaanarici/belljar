// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActionStep, ActReceipt, SnapshotNode } from "@belljar/contracts";
import {
  AgentError,
  BudgetExceededError,
  BudgetLedgerError,
  calculateMicroUsd,
  createAgentOn,
  createOpenAICompatibleModel,
  type ModelMessage,
  type ModelPricing,
  modelPricingFromUsd,
  type SemanticDriver,
  type SemanticPage,
  SpendingCapLedger,
  usdToMicroUsd,
} from "../src/index.ts";
import { estimatePromptTokens, ModelMeter } from "../src/model/meter.ts";

const NO_MODEL = { id: "none", complete: () => Promise.reject(new Error("asked")) };
const node = (ref: string, role: string, name: string, extra: Partial<SnapshotNode> = {}): SnapshotNode => ({
  ref,
  role,
  tag: role === "link" ? "a" : role === "textbox" ? "input" : "button",
  name,
  ...extra,
});

function makePage(url: string, nodes: SnapshotNode[], snapshotId = 1): SemanticPage {
  return {
    snapshotId,
    url,
    title: "Fixture",
    tree: nodes.map((n) => `${n.role} ${n.ref} "${n.name ?? ""}"`).join("\n"),
    nodes: Object.fromEntries(nodes.map((n) => [n.ref, n])),
  };
}

function makeDriver(pages: SemanticPage[]) {
  const acted: ActionStep[] = [];
  let idx = 0;
  const driver: SemanticDriver = {
    snapshot: async () => pages[Math.min(idx, pages.length - 1)]!,
    act: async (step) => {
      acted.push(step);
      const current = pages[Math.min(idx, pages.length - 1)]!;
      if (idx + 1 < pages.length) idx += 1;
      return { ok: true, effect: "confirmed", op: step.op, evidence: {}, url: current.url } as ActReceipt;
    },
  };
  return { driver, acted };
}

function assertMicroUsdConservation(ledger: SpendingCapLedger, cap: number): void {
  const snap = ledger.snapshot();
  expect(snap.capMicroUsd).toBe(cap);
  expect(snap.spentMicroUsd).toBeGreaterThanOrEqual(0);
  expect(snap.reservedMicroUsd).toBeGreaterThanOrEqual(0);
  expect(snap.remainingMicroUsd).toBeGreaterThanOrEqual(0);
  expect(snap.spentMicroUsd + snap.reservedMicroUsd).toBeLessThanOrEqual(cap);
  expect(snap.spentMicroUsd + snap.reservedMicroUsd + snap.remainingMicroUsd!).toBe(cap);
}

describe("SpendingCapLedger invariants and exact integer accounting", () => {
  test("calls at the same time never hold or spend more than the cap, and what is not used comes back", async () => {
    const CAP = 5_000;
    const HOLD = 100;
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    let [refused, cancelled, spent, tokens] = [0, 0, 0, 0];
    const settled = new Set<string>();
    const call = async (i: number) => {
      const key = `call:${i}`;
      try {
        ledger.reserve({ key, maxMicroUsd: HOLD });
      } catch (error) {
        expect(error).toMatchObject({
          code: "budget_exceeded",
          limit: "micro_usd",
          requested: HOLD,
          cap: CAP,
        });
        refused += 1;
        return;
      }
      assertMicroUsdConservation(ledger, CAP);
      await Bun.sleep((i % 5) + 1);
      if (i % 5 === 0) {
        ledger.cancel(key);
        cancelled += 1;
        return assertMicroUsdConservation(ledger, CAP);
      }
      const [actualMicroUsd, promptTokens, completionTokens] = [60 + (i % 35), 40, 20 + (i % 10)];
      ledger.settle(key, { actualMicroUsd, promptTokens, completionTokens });
      settled.add(key);
      spent += actualMicroUsd;
      tokens += promptTokens + completionTokens;
      assertMicroUsdConservation(ledger, CAP);
    };
    await Promise.all(Array.from({ length: 100 }, (_, i) => call(i)));
    expect(refused).toBe(50);
    expect(cancelled).toBe(10);
    expect(ledger.snapshot()).toMatchObject({
      ...{ reservedMicroUsd: 0, spentMicroUsd: spent, calls: settled.size, totalTokens: tokens },
    });
  });

  test("each cap holds for itself, and a call is settled once", () => {
    const ledger = new SpendingCapLedger({ maxMicroUsd: 1_000, maxTokens: 500, maxCalls: 2 });
    const refusal = (work: () => void) => {
      try {
        work();
        return "none";
      } catch (error) {
        const { code, limit } = error as BudgetExceededError;
        return limit ? `${code}:${limit}` : code;
      }
    };
    ledger.reserve({ key: "a", maxMicroUsd: 400, maxTokens: 200 });
    expect(refusal(() => ledger.reserve({ key: "a", maxMicroUsd: 1 }))).toBe("budget_key_conflict");
    expect(refusal(() => ledger.reserve({ key: "b", maxMicroUsd: 601 }))).toBe("budget_exceeded:micro_usd");
    expect(refusal(() => ledger.reserve({ key: "b", maxTokens: 301 }))).toBe("budget_exceeded:tokens");
    expect(refusal(() => ledger.reserve({ key: "b", maxMicroUsd: -1 }))).toBe("budget_invalid_amount");
    ledger.reserve({ key: "b", maxMicroUsd: 600, maxTokens: 300 });
    expect(refusal(() => ledger.reserve({ key: "c" }))).toBe("budget_exceeded:calls");
    // One that was never made leaves room for another.
    ledger.cancel("b");
    expect(ledger.snapshot()).toMatchObject({ reservedMicroUsd: 400, remainingCalls: 1, calls: 0 });
    // What it really cost counts, also when that is more than was held.
    ledger.settle("a", { actualMicroUsd: 450, promptTokens: 100, completionTokens: 50 });
    expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 450, remainingMicroUsd: 550, totalTokens: 150 });
    for (const again of [() => ledger.settle("a", { actualMicroUsd: 1 }), () => ledger.cancel("a")])
      expect(refusal(again)).toBe("budget_reservation_not_found");
    assertMicroUsdConservation(ledger, 1_000);
  });

  test("a price is exact, and never rounded down", () => {
    const pricing = modelPricingFromUsd({ promptPerMillionUsd: "2.50", completionPerMillionUsd: "10" });
    // 100 x 2.5 + 50 x 10
    expect(calculateMicroUsd({ promptTokens: 100, completionTokens: 50 }, pricing)).toBe(750);
    expect(calculateMicroUsd({ promptTokens: 0, completionTokens: 0 }, pricing)).toBe(0);
    const cheap = { promptPerMillionMicroUsd: 500_000, completionPerMillionMicroUsd: 0 };
    expect(calculateMicroUsd({ promptTokens: 1, completionTokens: 0 }, cheap)).toBe(1);
  });

  test("ergonomic USD helpers and maxCostUsd preserve exact integer micro-USD", () => {
    expect(usdToMicroUsd("0.25")).toBe(250_000);
    expect(usdToMicroUsd(0.25)).toBe(250_000);
    expect(usdToMicroUsd(0.29)).toBe(290_000);
    expect(usdToMicroUsd(0.000001)).toBe(1);
    expect(usdToMicroUsd(1e-6)).toBe(1);
    expect(usdToMicroUsd(0)).toBe(0);
    expect(usdToMicroUsd(3)).toBe(3_000_000);
    expect(usdToMicroUsd(15.5)).toBe(15_500_000);
    expect(usdToMicroUsd(1_000)).toBe(1_000_000_000);
    expect(usdToMicroUsd(0.1) + usdToMicroUsd(0.2)).toBe(usdToMicroUsd(0.3));

    const badAmounts: Array<number | string> = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0.01,
      "",
      "1e5",
      "0.1234567",
      0.0000001,
      1e-7,
      1e-100,
      1e21,
      9_007_199_255,
      "9007199254.740992",
    ];
    for (const bad of badAmounts) {
      let caught: unknown;
      try {
        usdToMicroUsd(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BudgetLedgerError);
      expect((caught as BudgetLedgerError).code).toBe("budget_invalid_amount");
    }

    expect(modelPricingFromUsd({ promptPerMillionUsd: 3, completionPerMillionUsd: 15 })).toEqual({
      promptPerMillionMicroUsd: 3_000_000,
      completionPerMillionMicroUsd: 15_000_000,
    });
    expect(modelPricingFromUsd({ promptPerMillionUsd: "0.29", completionPerMillionUsd: "1.5" })).toEqual({
      promptPerMillionMicroUsd: 290_000,
      completionPerMillionMicroUsd: 1_500_000,
    });

    const fromString = new SpendingCapLedger({ maxCostUsd: "0.25" });
    expect(fromString.snapshot().capMicroUsd).toBe(250_000);
    const fromNumber = new SpendingCapLedger({ maxCostUsd: 0.29 });
    expect(fromNumber.snapshot().capMicroUsd).toBe(290_000);
    expect(() => fromNumber.reserve({ key: "over", maxMicroUsd: 290_001 })).toThrow(BudgetExceededError);

    let bothErr: unknown;
    try {
      new SpendingCapLedger({ maxMicroUsd: 1_000, maxCostUsd: 0.01 });
    } catch (err) {
      bothErr = err;
    }
    expect(bothErr).toBeInstanceOf(BudgetLedgerError);
    expect((bothErr as BudgetLedgerError).code).toBe("budget_invalid_amount");
  });
});

describe("SemanticSession metering and pre-call budget gate over local HTTP fixture", () => {
  let server: ReturnType<typeof Bun.serve>;
  let requestCount = 0;
  let nextStatus = 200;
  let nextReply = '{"op":"click","ref":"@e1"}';
  let nextUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined = {
    prompt_tokens: 1_000,
    completion_tokens: 500,
    total_tokens: 1_500,
  };
  let responseDelayMs = 0;
  let lastMessages: ModelMessage[] = [];

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        requestCount += 1;
        const body = (await req.json()) as {
          messages: ModelMessage[];
          response_format?: { json_schema: { schema: unknown } };
        };
        // A hold covers the reply schema too: providers may count it as prompt.
        const schema = body.response_format?.json_schema.schema;
        lastMessages = [
          ...body.messages,
          ...(schema ? [{ role: "system" as const, content: JSON.stringify(schema) }] : []),
        ];
        if (responseDelayMs > 0) await new Promise((r) => setTimeout(r, responseDelayMs));
        if (nextStatus !== 200) return new Response("upstream boom", { status: nextStatus });
        return Response.json({
          choices: [{ message: { content: nextReply } }],
          ...(nextUsage ? { usage: nextUsage } : {}),
        });
      },
    });
  });

  afterAll(() => server.stop(true));

  test("records exact tokens and micro-dollar spend, refuses BEFORE HTTP when cap exceeded, and cancels on 500", async () => {
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const model = createOpenAICompatibleModel({ baseUrl, model: "fixture-v1" });
    const pricing: ModelPricing = {
      promptPerMillionMicroUsd: 2_000_000, // $2 / 1M -> 1000 prompt = 2000 microUsd
      completionPerMillionMicroUsd: 6_000_000, // $6 / 1M -> 500 completion = 3000 microUsd
    };
    // Exact cost per call: 2000 + 3000 = 5000 microUsd.
    const cap = 12_000;
    const ledger = new SpendingCapLedger({ maxMicroUsd: cap });
    const catalog = makePage("https://shop.example/items", [
      node("@e1", "button", "Load"),
      node("@e2", "link", "Alpha", { href: "/alpha" }),
    ]);
    const { driver } = makeDriver([catalog]);
    const nl = createAgentOn(driver, model, {
      budget: { ledger, pricing, reserveMaxMicroUsd: 6_000 },
    });

    // 1. Server 500 cancels reservation and restores full 12,000 microUsd headroom.
    requestCount = 0;
    nextStatus = 500;
    const failErr = await nl.act("click Load").catch((e: unknown) => e);
    expect(failErr).toBeInstanceOf(AgentError);
    expect((failErr as AgentError).code).toBe("model_unavailable");
    expect(requestCount).toBe(1);
    expect(nl.metrics()).toEqual({
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      capMicroUsd: cap,
      remainingMicroUsd: cap,
    });
    assertMicroUsdConservation(ledger, cap);

    // 2. Call 1 (act) succeeds: reserves 6,000, settles exact 5,000, refunds 1,000 (remaining = 7,000).
    nextStatus = 200;
    nextReply = '{"op":"click","ref":"@e1"}';
    nextUsage = { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 };
    await nl.act("click Load");
    expect(requestCount).toBe(2);
    expect(nl.metrics()).toEqual({
      calls: 1,
      promptTokens: 1_000,
      completionTokens: 500,
      totalTokens: 1_500,
      spentMicroUsd: 5_000,
      reservedMicroUsd: 0,
      capMicroUsd: cap,
      remainingMicroUsd: 7_000,
    });
    expect(nl.transcript.at(-1)?.usage).toEqual({
      promptTokens: 1_000,
      completionTokens: 500,
      totalTokens: 1_500,
    });
    expect(nl.transcript.at(-1)?.costMicroUsd).toBe(5_000);

    // 3. Call 2 (observe) succeeds: reserves 6,000 (<= 7,000), settles 5,000 (remaining = 2,000).
    nextReply = '{"candidates":[{"op":"click","ref":"@e1","description":"Load button"}]}';
    const candidates = await nl.observe("find Load");
    expect(candidates).toHaveLength(1);
    expect(requestCount).toBe(3);
    expect(nl.metrics()).toEqual({
      calls: 2,
      promptTokens: 2_000,
      completionTokens: 1_000,
      totalTokens: 3_000,
      spentMicroUsd: 10_000,
      reservedMicroUsd: 0,
      capMicroUsd: cap,
      remainingMicroUsd: 2_000,
    });

    // 4. Call 3 (extract) needs reserveMaxMicroUsd=6,000 > remaining=2,000 -> refused BEFORE any HTTP call!
    const countBeforeCapHit = requestCount;
    const capErr = await nl
      .extract("get items", { type: "object", properties: { name: { type: "string" } }, required: ["name"] })
      .catch((e: unknown) => e);
    expect(capErr).toBeInstanceOf(BudgetExceededError);
    expect((capErr as BudgetExceededError).code).toBe("budget_exceeded");
    expect((capErr as BudgetExceededError).remaining).toBe(2_000);
    expect((capErr as BudgetExceededError).requested).toBe(6_000);
    expect((capErr as BudgetExceededError).cap).toBe(cap);
    expect(requestCount).toBe(countBeforeCapHit); // ZERO HTTP requests sent after cap hit!
    expect(nl.transcript.at(-1)?.error?.code).toBe("budget_exceeded");
    assertMicroUsdConservation(ledger, cap);
  });

  test("zero-pricing token cap tracks exact tokens without guessing prices and blocks concurrent bursts before HTTP", async () => {
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const model = createOpenAICompatibleModel({ baseUrl, model: "local-qwen" });
    const page = makePage("https://shop.example/", [node("@e1", "button", "Go")]);
    nextStatus = 200;
    nextReply = '{"op":"click","ref":"@e1"}';
    // Learn the prompt this act sends: under a token cap each call reserves its prompt estimate plus 100.
    await createAgentOn(makeDriver([page]).driver, model).act("click Go");
    const est = estimatePromptTokens(lastMessages);
    const perCall = est + 100;
    const ledger = new SpendingCapLedger({ maxTokens: 3 * perCall });
    const { driver } = makeDriver([page]);
    const nl = createAgentOn(driver, model, {
      budget: { ledger, reserveMaxTokens: 100 },
    });

    requestCount = 0;
    nextUsage = { prompt_tokens: est, completion_tokens: 100, total_tokens: perCall };
    responseDelayMs = 15;
    try {
      // 10 concurrent calls against a 3-call token cap -> strictly 3 hit HTTP, 7 refused pre-HTTP!
      const outcomes = await Promise.allSettled(Array.from({ length: 10 }, () => nl.act("click Go")));
      const okCount = outcomes.filter((o) => o.status === "fulfilled").length;
      const exceeded = outcomes.filter(
        (o): o is PromiseRejectedResult => o.status === "rejected" && o.reason instanceof BudgetExceededError,
      );
      expect(okCount).toBe(3);
      expect(exceeded).toHaveLength(7);
      expect(requestCount).toBe(3); // ZERO over-cap HTTP requests!
      expect(nl.metrics()).toEqual({
        calls: 3,
        promptTokens: 3 * est,
        completionTokens: 300,
        totalTokens: 3 * perCall,
        spentMicroUsd: 0, // Never guesses vendor pricing when ModelPricing is omitted!
        reservedMicroUsd: 0,
        capTokens: 3 * perCall,
        remainingTokens: 0,
      });

      // Any follow-up call hits budget_exceeded with 0 additional HTTP requests.
      const followUp = await nl.act("click Go again").catch((e: unknown) => e);
      expect(followUp).toBeInstanceOf(BudgetExceededError);
      expect(requestCount).toBe(3);
    } finally {
      responseDelayMs = 0;
    }
  });
});

describe("replay: secret authorization (R5B parity)", () => {
  const loginPage = makePage("https://vault.example/login", [
    node("@e1", "textbox", "API token"),
    node("@e2", "textbox", "Promo code"),
    node("@e3", "button", "Continue"),
  ]);
  const fillSecretStep: ActionStep = {
    op: "fill",
    target: { role: "textbox", name: "API token", exact: true },
    secret: "api_tok",
  };
  const typeSecretStep: ActionStep = {
    op: "type",
    target: { role: "textbox", name: "API token", exact: true },
    secret: "api_tok",
  };

  test("refuses secret fill/type on replay when authorizeSecrets is omitted or mismatched", async () => {
    const { driver, acted } = makeDriver([loginPage]);

    // 1. Omitted authorizeSecrets (default) -> refused before driver.act!
    const noAuthFill = await createAgentOn(driver, NO_MODEL)
      .replay([fillSecretStep])
      .catch((e: unknown) => e);
    expect(noAuthFill).toBeInstanceOf(AgentError);
    expect((noAuthFill as AgentError).code).toBe("secret_not_authorized");

    const noAuthType = await createAgentOn(driver, NO_MODEL)
      .replay([typeSecretStep])
      .catch((e: unknown) => e);
    expect(noAuthType).toBeInstanceOf(AgentError);
    expect((noAuthType as AgentError).code).toBe("secret_not_authorized");

    // 2. Wrong origin -> refused
    const wrongOrigin = await createAgentOn(driver, NO_MODEL)
      .replay([fillSecretStep], {
        authorizeSecrets: { api_tok: { origin: "https://other.example", targetName: "API token" } },
      })
      .catch((e: unknown) => e);
    expect((wrongOrigin as AgentError).code).toBe("secret_not_authorized");

    // 3. Wrong targetName -> refused
    const wrongTarget = await createAgentOn(driver, NO_MODEL)
      .replay([fillSecretStep], {
        authorizeSecrets: { api_tok: { origin: "https://vault.example", targetName: "Promo code" } },
      })
      .catch((e: unknown) => e);
    expect((wrongTarget as AgentError).code).toBe("secret_not_authorized");

    // 4. Wrong targetRole -> refused
    const wrongRole = await createAgentOn(driver, NO_MODEL)
      .replay([fillSecretStep], {
        authorizeSecrets: {
          api_tok: { origin: "https://vault.example", targetName: "API token", targetRole: "combobox" },
        },
      })
      .catch((e: unknown) => e);
    expect((wrongRole as AgentError).code).toBe("secret_not_authorized");

    // 5. Tampered CSS selector, point target, or forged SnapshotNode name -> all refused!
    const tamperedSteps: ActionStep[] = [
      { op: "fill", target: "#promo", secret: "api_tok" },
      { op: "fill", target: { x: 10, y: 20 }, secret: "api_tok" },
      {
        op: "fill",
        // Forged SnapshotNode claiming name="API token" on ref @e2 (which is actually "Promo code" on live page!)
        target: { ref: "@e2", role: "textbox", tag: "input", name: "API token" },
        secret: "api_tok",
      },
    ];
    for (const tampered of tamperedSteps) {
      const err = await createAgentOn(driver, NO_MODEL)
        .replay([tampered], {
          authorizeSecrets: {
            api_tok: { origin: "https://vault.example", targetName: "API token", targetRole: "textbox" },
          },
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AgentError);
      expect((err as AgentError).code).toBe("secret_not_authorized");
    }

    expect(acted).toEqual([]);
  });

  test("refuses secret replay if an earlier step navigates to an attacker origin, and allows matching binding", async () => {
    const attackerPage = makePage("https://evil.example/phish", [node("@e1", "textbox", "API token")], 2);
    const { driver: navDriver, acted: navActed } = makeDriver([loginPage, attackerPage]);
    const crossOriginErr = await createAgentOn(navDriver, NO_MODEL)
      .replay([{ op: "click", target: { role: "button", name: "Continue", exact: true } }, fillSecretStep], {
        authorizeSecrets: { api_tok: { origin: "https://vault.example", targetName: "API token" } },
      })
      .catch((e: unknown) => e);
    expect(crossOriginErr).toBeInstanceOf(AgentError);
    expect((crossOriginErr as AgentError).code).toBe("secret_not_authorized");
    expect(navActed).toHaveLength(1); // Click ran, secret fill on evil.example was blocked!

    // Exact matching origin + targetName + targetRole succeeds.
    const { driver: okDriver, acted: okActed } = makeDriver([loginPage]);
    const receipts = await createAgentOn(okDriver, NO_MODEL).replay([fillSecretStep], {
      authorizeSecrets: {
        api_tok: { origin: "https://vault.example", targetName: "API token", targetRole: "textbox" },
      },
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.ok).toBe(true);
    expect(okActed).toEqual([fillSecretStep]);
  });
});

describe("R6 P1-A spending cap probe (30,000 prompt + 500 completion, $2.50/M in, $10/M out, $0.10 cap)", () => {
  const CAP = 100_000;
  const PRICING: ModelPricing = {
    promptPerMillionMicroUsd: 2_500_000,
    completionPerMillionMicroUsd: 10_000_000,
  };
  const BILLED_PER_CALL = 80_000; // 30,000 x 2.5 + 500 x 10
  const USAGE = { prompt_tokens: 30_000, completion_tokens: 500, total_tokens: 30_500 };
  let server: ReturnType<typeof Bun.serve>;
  let mode: "ok" | "noUsage" | "badBody" | "badReply" = "ok";
  let billedResponses = 0;
  let maxTokensSeen: Array<number | undefined> = [];
  // 400 named nodes so the prompt estimate (about 33,000 tokens) honestly bounds the 30,000-token bill.
  const bigPage = makePage(
    "https://shop.example/catalog",
    Array.from({ length: 400 }, (_, i) => node(`@e${i + 1}`, "button", `Item ${i} ${"x".repeat(120)}`)),
  );

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { max_tokens?: number };
        maxTokensSeen.push(body.max_tokens);
        await new Promise((r) => setTimeout(r, 10));
        billedResponses += 1;
        if (mode === "badBody")
          return Response.json({ choices: [{ message: { content: 42 } }], usage: USAGE });
        const content = mode === "badReply" ? "not json at all" : '{"op":"click","ref":"@e1"}';
        return Response.json({
          choices: [{ message: { content } }],
          ...(mode === "noUsage" ? {} : { usage: USAGE }),
        });
      },
    });
  });
  afterAll(() => server.stop(true));

  const reset = (next: typeof mode) => {
    mode = next;
    billedResponses = 0;
    maxTokensSeen = [];
  };
  const session = (ledger: SpendingCapLedger, pricing?: ModelPricing) =>
    createAgentOn(
      makeDriver([bigPage]).driver,
      createOpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "probe" }),
      { budget: { ledger, ...(pricing ? { pricing } : {}) } },
    );

  test("1. an unpriced cost cap is refused synchronously with zero HTTP calls", () => {
    reset("ok");
    const err = (() => {
      try {
        session(new SpendingCapLedger({ maxMicroUsd: CAP }));
        return undefined;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(AgentError);
    expect((err as AgentError).code).toBe("pricing_required_for_cost_cap");
    expect(billedResponses).toBe(0);
  });

  test("2. sequential priced calls never exceed 100% of the cap and send max_tokens", async () => {
    reset("ok");
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const nl = session(ledger, PRICING);
    for (let i = 0; i < 20; i++) await nl.act("click Item 0").catch(() => undefined);
    expect(billedResponses * BILLED_PER_CALL).toBeLessThanOrEqual(CAP);
    expect(ledger.snapshot().spentMicroUsd).toBe(billedResponses * BILLED_PER_CALL);
    expect(billedResponses).toBe(1);
    expect(maxTokensSeen.every((t) => typeof t === "number" && t >= 1)).toBe(true);
    assertMicroUsdConservation(ledger, CAP);
  });

  test("3. ten concurrent priced calls never exceed 100% of the cap", async () => {
    reset("ok");
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const nl = session(ledger, PRICING);
    const out = await Promise.allSettled(Array.from({ length: 10 }, () => nl.act("click Item 0")));
    expect(billedResponses * BILLED_PER_CALL).toBeLessThanOrEqual(CAP);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(billedResponses);
    expect(ledger.snapshot().spentMicroUsd).toBe(billedResponses * BILLED_PER_CALL);
    assertMicroUsdConservation(ledger, CAP);
  });

  test("4. a reply with no usage settles the full reservation, never $0", async () => {
    reset("noUsage");
    const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
    const nl = session(ledger, PRICING);
    await nl.act("click Item 0");
    expect(billedResponses).toBe(1);
    expect(ledger.snapshot().spentMicroUsd).toBeGreaterThanOrEqual(BILLED_PER_CALL);
    expect(nl.metrics().spentMicroUsd).toBe(ledger.snapshot().spentMicroUsd);
    assertMicroUsdConservation(ledger, CAP);
  });

  test("5. HTTP 200 with an invalid body or reply still settles the reported usage", async () => {
    for (const bad of ["badBody", "badReply"] as const) {
      reset(bad);
      const ledger = new SpendingCapLedger({ maxMicroUsd: CAP });
      const nl = session(ledger, PRICING);
      const err = await nl.act("click Item 0").catch((e: unknown) => e);
      expect((err as AgentError).code).toBe("model_output_invalid");
      expect(billedResponses).toBe(1);
      expect(ledger.snapshot().spentMicroUsd).toBe(BILLED_PER_CALL);
      expect(ledger.snapshot().reservedMicroUsd).toBe(0);
      expect(nl.metrics().spentMicroUsd).toBe(BILLED_PER_CALL);
    }
  });
});

describe("interrupted calls and token reservations stay inside a hard cap", () => {
  let server: ReturnType<typeof Bun.serve>;
  let hits = 0;
  let delayMs = 0;
  const request = [{ role: "user" as const, content: "click the load button" }];
  const pricing: ModelPricing = {
    promptPerMillionMicroUsd: 2_000_000,
    completionPerMillionMicroUsd: 6_000_000,
  };
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        hits += 1;
        await req.text();
        await Bun.sleep(delayMs);
        return Response.json({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });
  });
  afterAll(() => server.stop(true));
  const model = (timeoutMs?: number) =>
    createOpenAICompatibleModel({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      model: "slow",
      ...(timeoutMs ? { timeoutMs } : {}),
    });

  test("a timeout or abort after dispatch settles the full reservation; never-sent calls cancel it", async () => {
    delayMs = 400;
    const ledger = new SpendingCapLedger({ maxMicroUsd: 1_000_000 });
    const meter = new ModelMeter({ ledger, pricing, reserveMaxMicroUsd: 50_000 });
    const code = (e: unknown) => (e as AgentError).code;

    expect(code(await meter.ask(model(100), request).catch((e: unknown) => e))).toBe("model_unavailable");
    expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 50_000, reservedMicroUsd: 0 });

    const ac = new AbortController();
    setTimeout(() => ac.abort("user_cancelled"), 100);
    expect(code(await meter.ask(model(), request, { signal: ac.signal }).catch((e: unknown) => e))).toBe(
      "model_unavailable",
    );
    expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 100_000, reservedMicroUsd: 0 });

    // Aborted before dispatch, or refused at connect: the provider never saw it, so nothing is spent.
    const before = hits;
    const early = await meter
      .ask(model(), request, { signal: AbortSignal.abort("early") })
      .catch((e: unknown) => e);
    const refused = createOpenAICompatibleModel({ baseUrl: "http://127.0.0.1:1/v1", model: "down" });
    const down = await meter.ask(refused, request).catch((e: unknown) => e);
    expect([code(early), code(down), hits - before]).toEqual(["model_unavailable", "model_unavailable", 0]);
    expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 100_000, reservedMicroUsd: 0 });
    delayMs = 0;
  });

  test("reserveMaxTokens under a token cap also reserves the prompt estimate", async () => {
    const est = estimatePromptTokens(request);
    const tight = new SpendingCapLedger({ maxTokens: est + 50 });
    const before = hits;
    const refused = await new ModelMeter({ ledger: tight, reserveMaxTokens: 100 })
      .ask(model(), request)
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BudgetExceededError);
    expect(hits).toBe(before);

    delayMs = 150;
    const roomy = new SpendingCapLedger({ maxTokens: est + 100 });
    const call = new ModelMeter({ ledger: roomy, reserveMaxTokens: 100 }).ask(model(), request);
    await Bun.sleep(50);
    expect(roomy.snapshot().reservedTokens).toBe(est + 100);
    await call;
    expect(roomy.snapshot()).toMatchObject({ reservedTokens: 0, totalTokens: 15 });
    delayMs = 0;
  });
});
