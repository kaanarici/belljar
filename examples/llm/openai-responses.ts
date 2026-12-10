// SPDX-License-Identifier: Apache-2.0
// BYO-LLM recovery with the OpenAI Responses API (POST /v1/responses): plain fetch, zero SDK deps.
// OPENAI_API_KEY=... [OPENAI_MODEL=gpt-4.1-mini] bun examples/llm/openai-responses.ts [url] [stale-target]
import { once } from "node:events";
import { applySnapshotTokenBudget, createBrowser } from "@belljar/sdk";

const [url = "https://news.ycombinator.com", target = "#more-stories"] = process.argv.slice(2);
const model = process.env.OPENAI_MODEL ?? "gpt-4.1-mini";
if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY");

type ResponsesOutput = { output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> };

async function ask(prompt: string, signal: AbortSignal): Promise<string> {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model, input: prompt }),
    signal,
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);
  const { output = [] } = (await res.json()) as ResponsesOutput;
  return output
    .flatMap((item) => (item.type === "message" ? (item.content ?? []) : []))
    .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
    .join("");
}

await using browser = createBrowser();
await using session = await browser.open({ allow: [new URL(url).origin] });
session.use(
  {
    onRefusal: async (ctx) => {
      // Cap the tree so one refusal never ships an unbounded page to the model.
      const { snapshot: snap } = applySnapshotTokenBudget(await ctx.snapshot(), 4_000);
      const prompt = `Page:\n${snap.tree}\n\n${JSON.stringify(ctx.step)} failed (${ctx.reason}). Reply with only the @eN ref to use.`;
      const ref = (await ask(prompt, ctx.signal)).match(/@e\d+/)?.[0];
      return ref && snap.nodes[ref] ? ctx.retryAt(ref) : ctx.giveUp();
    },
    // A human clears the gate in the live view; no Enter before the hook deadline ends the session.
    onGate: async (ctx) => {
      const live = await ctx.openLiveView({ mode: "interactive" });
      console.log(`${ctx.detection.kind} at ${ctx.url}: solve it in ${live.url} then press Enter`);
      const solved = await once(process.stdin, "data", { signal: ctx.signal }).catch(() => null);
      process.stdin.pause();
      await live.close();
      return solved ? ctx.continue() : ctx.end();
    },
  },
  { timeoutMs: 30_000 },
);

await session.goto(url);
const receipt = await session.act({ op: "click", target, timeoutMs: 1_000 });
console.log({ ok: receipt.ok, target: receipt.target, url: receipt.url, hooks: receipt.hooks });
