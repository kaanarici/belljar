// SPDX-License-Identifier: Apache-2.0
// `belljar browse do` and `task`: what the model is asked, what that may cost, and what is written down of it.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTimeline } from "../src/timeline.ts";
import { Browse, run, scratch } from "./cli-harness.ts";

const dir = scratch();
const SHOP = "https://shop.example/search";
const replies: object[] = [];
let calls = 0;
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    await req.text();
    calls += 1;
    const content = JSON.stringify(replies.shift() ?? { done: true });
    const usage = { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 };
    return Response.json({ choices: [{ message: { content } }], usage });
  },
});
afterAll(() => model.stop(true));
const MODEL = ["--model-url", `http://127.0.0.1:${model.port}/v1`, "--model", "m"];
const FREE = { BELLJAR_PRICE_INPUT_PER_M: undefined, BELLJAR_PRICE_OUTPUT_PER_M: undefined };
const PRICED = { BELLJAR_PRICE_INPUT_PER_M: "2.50", BELLJAR_PRICE_OUTPUT_PER_M: "10" };
const modeOf = (path: string) => statSync(path).mode & 0o777;

async function shop(): Promise<Browse> {
  const node = (ref: string, role: string, name: string, more = {}) => ({
    ref,
    role,
    tag: role,
    name,
    ...more,
  });
  const nodes = {
    "@e1": node("@e1", "textbox", "Search"),
    "@e2": node("@e2", "button", "Go"),
    "@e3": node("@e3", "link", "Widget", { href: "/items/widget" }),
  };
  const tree = 'textbox @e1 "Search"\nbutton @e2 "Go"\nlink @e3 "Widget"';
  const browse = await Browse.start({
    snapshot: { snapshotId: 1, url: SHOP, title: "Shop", diffMode: "full", tree, nodes },
    handoffDetect: { needed: false, url: SHOP },
    tabList: [{ targetId: "t1", url: SHOP, title: "Shop", active: true }],
    act: ({ step }: { step: { op: string; value?: string } }) => ({
      ...{ ok: true, op: step.op, effect: "confirmed", url: SHOP },
      evidence: { valueReadback: step.value },
    }),
  });
  await browse.open();
  calls = 0;
  replies.length = 0;
  return browse;
}

describe("a task", () => {
  test("that may cost only so much asks nothing it cannot pay for", async () => {
    await using browse = await shop();
    const task = (...flags: string[]) => browse.json(["task", "x", ...MODEL, ...flags], FREE);
    const unpriced = await task("--max-cost-usd", "0.05");
    expect(unpriced).toMatchObject({ exit: 1, code: "pricing_required_for_cost_cap" });
    expect(unpriced.error).toContain("BELLJAR_PRICE_INPUT_PER_M");
    expect(await task("--max-tokens", "500")).toMatchObject({ exit: 1, code: "budget_exceeded" });
    expect((await task("--max-steps", "101")).exit).toBe(1);
    expect((await task("--on-drift", "ignore")).exit).toBe(1);
    expect((await task("--schema", join(dir, "none.json"))).exit).toBe(1);
    expect(await browse.json(["task", "x"], { BELLJAR_MODEL_URL: undefined })).toMatchObject({
      ...{ exit: 1, code: "model_not_configured" },
    });
    expect(calls).toBe(0);
  });

  test("is done step by step, counted, written down without what was typed, and done again from the cache", async () => {
    await using browse = await shop();
    const [schema, cache, transcript] = ["schema.json", "cache.json", "transcript.jsonl"].map((name) =>
      join(browse.dir, name),
    ) as [string, string, string];
    const properties = { name: { type: "string" }, href: { type: "string", format: "uri-reference" } };
    writeFileSync(schema, JSON.stringify({ type: "object", required: ["name", "href"], properties }));
    const plan = () => [
      { action: { op: "fill", ref: "@e1", value: "hello" } },
      { action: { op: "click", ref: "@e2" } },
      { done: true, output: { name: "Widget", href: "/items/widget" }, summary: "Done" },
    ];
    const task = (goal: string, env: object, ...flags: string[]) =>
      browse.json(["task", goal, ...MODEL, "--cache", cache, ...flags], { ...PRICED, ...env });
    const caps = ["--max-steps", "5", "--max-tokens", "20000", "--max-cost-usd", "0.05"];

    replies.push(...plan());
    const done = await task("Search widgets", {}, "--schema", schema, "--transcript", transcript, ...caps);
    // 3 calls x (40 x $2.50/M + 20 x $10/M) = 900 micro-USD.
    expect(done).toMatchObject({
      ...{ exit: 0, ok: true, status: "completed", output: { name: "Widget", href: "/items/widget" } },
      metrics: { calls: 3, spentMicroUsd: 900, capMicroUsd: 50_000 },
    });
    expect(done.steps[0].receipt.evidence.valueReadback).toBe("[REDACTED]");
    expect(modeOf(transcript)).toBe(0o600);
    expect(readFileSync(transcript, "utf8")).not.toContain('"valueReadback":"hello"');
    // Without being told so, it keeps nothing that was typed.
    expect(existsSync(cache) ? readFileSync(cache, "utf8") : "").not.toContain("hello");

    const keeps = { BELLJAR_CACHE_LITERAL_VALUES: "1" };
    replies.push(...plan());
    expect((await task("Search widgets", keeps, "--schema", schema)).exit).toBe(0);
    expect(modeOf(cache)).toBe(0o600);
    calls = 0;
    expect(await task("search widgets", keeps)).toMatchObject({
      ...{ exit: 0, status: "completed", cacheHits: 1, metrics: { calls: 0 } },
    });
    expect(calls).toBe(0);
  });

  test("on a session that is over ends like any other command", async () => {
    await using browse = await shop();
    const answers = browse.relay.instead;
    browse.relay.instead = (request) =>
      request.body.op === "snapshot"
        ? Response.json({ error: { code: "lease_expired" } }, { status: 410 })
        : answers(request);
    expect(await browse.json(["task", "Click", ...MODEL], FREE)).toMatchObject({
      ...{ exit: 2, ok: false, status: "failed", code: "lease_expired" },
    });
  });

  test("a judge does not believe ends with an error, and `view` shows what it was", async () => {
    await using browse = await shop();
    const [transcript, html] = [join(browse.dir, "task.jsonl"), join(browse.dir, "out.html")];
    replies.push(
      { action: { op: "click", ref: "@e2" } },
      { done: true, summary: "Clicked" },
      { verdict: "fail", reason: "No order confirmation" },
    );
    const flags = ["--judge", "--transcript", transcript];
    expect(await browse.json(["task", "Submit order", ...MODEL, ...flags], FREE)).toMatchObject({
      ...{ exit: 1, ok: false, status: "judge_rejected", session: "default" },
      judge: { verdict: "fail" },
    });
    const text = readFileSync(transcript, "utf8");
    expect(text).toContain("BEGIN UNTRUSTED PAGE SNAPSHOT");
    const { events } = parseTimeline(text, transcript);
    expect(events.map((event) => [event.kind, event.ok, event.turn, event.stepIndex])).toEqual([
      ["action", true, 0, 0],
      ["note", true, 0, 1],
      ["judge", false, 0, 1],
    ]);
    expect((await run(["view", transcript, "--out", html])).code).toBe(0);
    const shown = readFileSync(html, "utf8");
    expect(shown).toContain('class="ev ok" data-kind="action"');
    expect(shown).toContain('class="ev bad" data-kind="judge"');
    expect(shown).toContain("No order confirmation");
    expect(shown).not.toContain("BEGIN UNTRUSTED PAGE SNAPSHOT");
  });
});

test("a step that a model picked ends like any other", async () => {
  await using browse = await shop();
  const answers = browse.relay.instead;
  const endsWith = async (answer: () => Response | "lost") => {
    replies.push({ op: "click", ref: "@e2" });
    browse.relay.instead = (request) => (request.body.op === "act" ? answer() : answers(request));
    return (await browse.json(["do", "search", ...MODEL], FREE)).exit;
  };
  const taken = (effect: string, outcome: string) => () =>
    Response.json({ value: { ok: false, op: "click", effect, outcome, url: SHOP, evidence: {} }, meta: {} });
  expect(await endsWith(taken("unverifiable", "action_unknown_after_dispatch"))).toBe(0);
  expect(await endsWith(taken("refused", "action_failed"))).toBe(1);
  expect(await endsWith(() => "lost")).toBe(4);
  expect(browse.relay.op("act")).toHaveLength(3);
});

test("a model may fill a secret only by a name the user gave, and only on the site that is open", async () => {
  await using browse = await shop();
  const fill = { op: "fill", ref: "@e1", value: "{{secret:shop_password}}" };
  const say = (...flags: string[]) => {
    replies.push(fill);
    return browse.json(["do", "log in", ...MODEL, ...flags], FREE);
  };
  const refused = { exit: 1, code: "secret_not_authorized" };
  expect(await say()).toMatchObject(refused);
  expect(await say("--allow-secret", "another")).toMatchObject(refused);
  expect(await say("--allow-secret", "no name")).toMatchObject({ exit: 1, code: "bad_request" });
  replies.length = 0;
  expect(browse.relay.op("act")).toHaveLength(0);
  expect(await say("--allow-secret", "shop_password")).toMatchObject({ exit: 0 });
  expect(browse.relay.op("act")[0]?.body.args.step).toMatchObject({ op: "fill", secret: "shop_password" });
  const answers = browse.relay.instead;
  browse.relay.instead = (request) =>
    request.body.op === "tabList"
      ? Response.json({ value: [{ targetId: "t1", url: "about:blank", active: true }], meta: {} })
      : answers(request);
  expect(await say("--allow-secret", "shop_password")).toMatchObject(refused);
  expect(browse.relay.op("act")).toHaveLength(1);
});
