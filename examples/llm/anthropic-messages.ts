// SPDX-License-Identifier: Apache-2.0
// BYO-LLM recovery with the Anthropic Messages API (POST /v1/messages): plain fetch, zero SDK deps.
// ANTHROPIC_API_KEY=... bun examples/llm/anthropic-messages.ts [url] [stale-target]
import { once } from "node:events";
import { applySnapshotTokenBudget, createBrowser } from "@belljar/sdk";

const [url = "https://news.ycombinator.com", target = "#more-stories"] = process.argv.slice(2);
const model = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
if (!process.env.ANTHROPIC_API_KEY) throw new Error("Set ANTHROPIC_API_KEY");

async function ask(prompt: string, signal: AbortSignal): Promise<string> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "server-side-fallback-2026-07-01",
      "content-type": "application/json",
    },
    // Thinking off: a 64-token ref pick needs no reasoning budget. A safety refusal falls back server-side.
    body: JSON.stringify({
      model,
      max_tokens: 64,
      thinking: { type: "between_tools" },
      fallbacks: "default",
      messages: [{ role: "user", content: prompt }],
    }),
    signal,
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  const { content = [] } = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
  return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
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
