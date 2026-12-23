// SPDX-License-Identifier: Apache-2.0
// One object for a model: jobs 6 and 7 of the README as a new user writes them, and what happens when they fail.
import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  AgentRunError,
  type BrowserSession,
  createAgent,
  createBrowser,
  createOpenAICompatibleModel,
  modelPricingFromUsd,
  SpendingCapLedger,
} from "@belljar/sdk";

const PAGES: Record<string, string> = {
  "/": '<title>News</title><h1>Top stories</h1><a href="/story">Belljar is out</a> <a href="/comments">12 comments</a><button disabled>Vote</button>',
  "/comments": '<title>Comments</title><h1>Comments on Belljar</h1><p>First!</p><a href="/">Back</a>',
};
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) =>
    new Response(`<!doctype html>${PAGES[new URL(request.url).pathname] ?? "<h1>Nothing here</h1>"}`, {
      headers: { "content-type": "text/html" },
    }),
});
const { origin } = site.url;

/** Answers in turn. `{link:NAME}` stands for the ref that the page it was sent gives this link or button. */
let replies: object[] = [];
const requests: string[] = [];
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const asked = await request.text();
    requests.push(asked);
    const text = JSON.stringify(replies.shift() ?? { blocked: true, reason: "nothing left to say" });
    const shown = asked.replaceAll('\\"', '"');
    const content = text.replace(
      /\{at:([^}]+)\}/g,
      (_, name) => new RegExp(`"ref":"(@e\\d+)","role":"\\w+","name":"${name}"`).exec(shown)?.[1] ?? "@e999",
    );
    const usage = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };
    return Response.json({ choices: [{ message: { role: "assistant", content } }], usage });
  },
});
const model = createOpenAICompatibleModel({ baseUrl: `${provider.url.origin}/v1`, model: "scripted" });
const browser = createBrowser({ endpoint: "" });
let session: BrowserSession;
beforeEach(async () => {
  await session?.close();
  session = await browser.open({ allow: [origin] });
  await session.goto(origin);
  requests.length = 0;
});
afterAll(async () => {
  await browser.close();
  await Promise.all([site.stop(true), provider.stop(true)]);
});

test("job 6: data in the form of a schema, also one a schema library wrote", async () => {
  // As z.toJSONSchema(z.object({ heading: z.string() })) says it.
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { heading: { type: "string" } },
    required: ["heading"],
    additionalProperties: false,
  };
  replies = [{ data: { heading: "Top stories" } }, { data: { title: "Top stories" } }];
  const agent = createAgent(session, model);
  const data = await agent.extract<{ heading: string }>("the page heading", schema);
  expect(data).toEqual({ heading: "Top stories" });
  expect(requests[0]).not.toContain("$schema");
  await expect(agent.extract("the page heading", schema)).rejects.toMatchObject({
    code: "model_output_invalid",
  });
}, 60_000);

test("job 7: a task, with the same object", async () => {
  replies = [
    { action: { op: "click", ref: "{at:12 comments}" } },
    { done: true, summary: "The comments are open" },
  ];
  const agent = createAgent(session, model);
  const result = await agent.run("Open the comments of the top story", { maxSteps: 5 });
  expect(result).toMatchObject({ status: "completed", summary: "The comments are open" });
  expect((await session.snapshot()).url).toBe(`${origin}/comments`);
}, 60_000);

test("a task that did not get there throws, with every step it took", async () => {
  replies = [{ action: { op: "click", ref: "{at:12 comments}" } }, { blocked: true, reason: "a login wall" }];
  const agent = createAgent(session, model);
  const error = await agent.run("Vote for the top story").catch((error: unknown) => error);
  if (!(error instanceof AgentRunError)) throw error;
  expect(error.message).toBe('The task ended with "blocked_handoff": a login wall');
  expect(error.result.steps).toHaveLength(1);
  replies = [];
  const { status } = await agent.run("Vote for the top story", { throwOnRefusal: false });
  expect(status).toBe("blocked_handoff");
}, 60_000);

test("one step, the steps that would fit, and the same step again without the model", async () => {
  const agent = createAgent(session, model);
  await expect(agent.replay()).rejects.toMatchObject({ code: "nothing_recorded" });
  replies = [
    { candidates: [{ op: "click", ref: "{at:12 comments}" }] },
    { op: "click", ref: "{at:12 comments}" },
  ];
  const [candidate] = await agent.observe("the link to the comments");
  expect(candidate?.step.op).toBe("click");
  expect((await session.snapshot()).url).toBe(`${origin}/`);
  expect((await agent.act("open the comments")).receipt.effect).toBe("confirmed");
  await session.goto(origin);
  const asked = requests.length;
  await agent.replay();
  expect((await session.snapshot()).url).toBe(`${origin}/comments`);
  // On a page without that link it surely did not happen.
  await expect(agent.replay()).rejects.toMatchObject({ code: "ACTION_REFUSED" });
  expect(requests).toHaveLength(asked);
}, 60_000);

test("a step that is refused throws, and everything the agent asks shares one budget", async () => {
  const pricing = modelPricingFromUsd({ promptPerMillionUsd: 1, completionPerMillionUsd: 1 });
  const ledger = new SpendingCapLedger({ maxCostUsd: "0.01" });
  const agent = createAgent(session, model, { budget: { ledger, pricing, reserveMaxTokens: 100 } });
  replies = [
    { op: "click", ref: "{at:Vote}" },
    { data: { heading: "Top stories" } },
    { done: true, summary: "nothing to do" },
  ];
  await expect(agent.act("vote")).rejects.toMatchObject({ code: "ACTION_REFUSED" });
  await agent.extract("the heading", { type: "object", properties: { heading: { type: "string" } } });
  const { metrics } = await agent.run("Do nothing");
  expect(metrics.spentMicroUsd).toBe(1_100);
  expect(ledger.snapshot().spentMicroUsd).toBe(3_300);
}, 60_000);

test("an option that does not exist is refused by its name", async () => {
  const unknown = (call: string, name: string) =>
    expect.objectContaining({
      code: "unknown_option",
      message: expect.stringContaining(`${call} has no option "${name}". It takes `),
    });
  // As somebody without a type checker writes them.
  const loose = (options: object) => options as Record<string, never>;
  expect(() => createBrowser(loose({ headless: false }))).toThrow(unknown("createBrowser()", "headless"));
  await expect(browser.open(loose({ allowed: [origin] }))).rejects.toEqual(unknown("open()", "allowed"));
  // One that would have been believed: this session could write.
  await expect(browser.open({ allow: [origin], egressPolicy: loose({ readonly: true }) })).rejects.toEqual(
    unknown("open({ egressPolicy })", "readonly"),
  );
  const scope = { allowedOrigins: [origin], inject: ["header"] };
  await expect(session.registerSecret("pw", "Hunter2-zebra", scope)).rejects.toEqual(
    unknown('registerSecret("pw")', "inject"),
  );
  expect(await session.listSecrets()).toEqual([]);
  // One left undefined was not given.
  const other = await browser.open({ allow: [origin], ...loose({ nothing: undefined as never }) });
  expect(other.id).toBe(other.lease.leaseId);
}, 60_000);
