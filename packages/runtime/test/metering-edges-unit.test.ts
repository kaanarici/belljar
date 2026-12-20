// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import {
  BudgetExceededError,
  createOpenAICompatibleModel,
  type ModelMessage,
  type ModelPricing,
  SemanticError,
  SpendingCapLedger,
} from "../src/index.ts";
import { createModelMeter, estimatePromptTokens } from "../src/semantic/metered-model.ts";

const request: ModelMessage[] = [{ role: "user", content: "summarize the page" }];
const est = estimatePromptTokens(request);
// One micro-USD per prompt token, free completions: the prompt alone decides affordability.
const promptOnly: ModelPricing = { promptPerMillionMicroUsd: 1_000_000, completionPerMillionMicroUsd: 0 };

/** An in-process provider: counts every request that reached it and answers with exact usage. */
function provider() {
  const seen = { requests: 0 };
  const fetchImpl = (async () => {
    seen.requests += 1;
    return Response.json({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: est, completion_tokens: 3, total_tokens: est + 3 },
    });
  }) as unknown as typeof fetch;
  const model = createOpenAICompatibleModel({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "m",
    fetch: fetchImpl,
  });
  return { seen, model };
}

for (const [label, ceiling, admitted] of [
  ["smaller", est - 1, false],
  ["equal", est, true],
  ["larger", est + 50, true],
] as const) {
  test(`prompt-only pricing with a per-call ceiling ${label} than the prompt cost`, async () => {
    const { seen, model } = provider();
    const ledger = new SpendingCapLedger({ maxMicroUsd: 1_000 });
    const meter = createModelMeter(
      "prompt",
      { ledger, pricing: promptOnly, reserveMaxMicroUsd: ceiling },
      undefined,
    );
    const result = await meter.invoke(model, request).catch((e: unknown) => e);
    if (admitted) {
      expect(result).toMatchObject({ reply: "ok", costMicroUsd: est });
      expect(seen.requests).toBe(1);
      expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: est, reservedMicroUsd: 0 });
    } else {
      expect(result).toBeInstanceOf(BudgetExceededError);
      expect(seen.requests).toBe(0);
      expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0 });
    }
  });

  test(`prompt-only pricing with a remaining cap ${label} than the prompt cost`, async () => {
    const { seen, model } = provider();
    const ledger = new SpendingCapLedger({ maxMicroUsd: ceiling });
    const meter = createModelMeter("prompt", { ledger, pricing: promptOnly }, undefined);
    const result = await meter.invoke(model, request).catch((e: unknown) => e);
    expect(result instanceof BudgetExceededError).toBe(!admitted);
    expect(seen.requests).toBe(admitted ? 1 : 0);
    const { spentMicroUsd, capMicroUsd } = ledger.snapshot();
    expect(spentMicroUsd).toBeLessThanOrEqual(capMicroUsd ?? 0);
  });
}

const connectError = () =>
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
const pricing: ModelPricing = {
  promptPerMillionMicroUsd: 1_000_000,
  completionPerMillionMicroUsd: 1_000_000,
};

test("an abort after dispatch whose reason carries a connect code still settles the reservation", async () => {
  const received = Promise.withResolvers<void>();
  const fetchImpl = ((_url: string, init: RequestInit) => {
    received.resolve();
    const signal = init.signal as AbortSignal;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  }) as unknown as typeof fetch;
  const model = createOpenAICompatibleModel({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "m",
    fetch: fetchImpl,
  });
  const ledger = new SpendingCapLedger({ maxMicroUsd: 1_000_000 });
  const meter = createModelMeter("abort", { ledger, pricing, reserveMaxMicroUsd: 50_000 }, undefined);
  const ac = new AbortController();
  const call = meter.invoke(model, request, ac.signal).catch((e: unknown) => e);
  await received.promise;
  ac.abort(connectError());
  const error = await call;
  expect(error).toBeInstanceOf(SemanticError);
  expect((error as SemanticError).billing).toEqual({});
  expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 50_000, reservedMicroUsd: 0 });
});

test("a true connect refusal without any abort is still unbilled", async () => {
  const fetchImpl = (async () => {
    throw new TypeError("fetch failed", { cause: connectError() });
  }) as unknown as typeof fetch;
  const model = createOpenAICompatibleModel({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "m",
    fetch: fetchImpl,
  });
  const ledger = new SpendingCapLedger({ maxMicroUsd: 1_000_000 });
  const meter = createModelMeter("refused", { ledger, pricing, reserveMaxMicroUsd: 50_000 }, undefined);
  const error = await meter.invoke(model, request).catch((e: unknown) => e);
  expect((error as SemanticError).code).toBe("model_unavailable");
  expect((error as SemanticError).billing).toBeUndefined();
  expect(ledger.snapshot()).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0 });
});
