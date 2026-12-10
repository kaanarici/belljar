// SPDX-License-Identifier: Apache-2.0
// BYO-LLM recovery with any OpenAI-compatible server (Ollama, vLLM, LM Studio): plain fetch, zero SDK deps.
// Local servers all speak /chat/completions; for api.openai.com use openai-responses.ts instead.
// LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=llama3.2 bun examples/llm/openai-compatible-local.ts [url] [stale-target]
import { once } from "node:events";
import { applySnapshotTokenBudget, createBrowser } from "@belljar/sdk";

const [url = "https://news.ycombinator.com", target = "#more-stories"] = process.argv.slice(2);
const baseUrl = (process.env.LLM_BASE_URL ?? "http://localhost:11434/v1").replace(/\/$/, "");
const model = process.env.LLM_MODEL ?? "llama3.2";

async function ask(prompt: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.LLM_API_KEY ? { authorization: `Bearer ${process.env.LLM_API_KEY}` } : {}),
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0 }),
    signal,
  });
  if (!res.ok) throw new Error(`${baseUrl} ${res.status}: ${await res.text()}`);
  const { choices = [] } = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return choices[0]?.message?.content ?? "";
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
