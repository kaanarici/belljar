// SPDX-License-Identifier: Apache-2.0
// A multi-step observe-act agent: the model sees a budgeted snapshot, picks one typed action, and then
// sees only the diff its action caused. Plain fetch, zero SDK deps.
// bun examples/llm/agent-loop.ts --provider anthropic|openai|local "<task>" [start-url]
//   anthropic: ANTHROPIC_API_KEY [ANTHROPIC_MODEL=claude-sonnet-5-5]
//   openai:    OPENAI_API_KEY [OPENAI_MODEL=gpt-4.1-mini]   (Responses API)
//   local:     [LLM_BASE_URL=http://localhost:11434/v1] [LLM_MODEL=llama3.2]   (Ollama, vLLM, LM Studio)
import { parseArgs } from "node:util";
import { type ActionStep, applySnapshotTokenBudget, createBrowser, type PageSnapshot } from "@belljar/sdk";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { provider: { type: "string" } },
});
const provider = values.provider ?? "anthropic";
const [task = "Find the title of the top story", startUrl = "https://news.ycombinator.com"] = positionals;
const MAX_STEPS = 15;
const SNAPSHOT_TOKENS = 3_000;

/** Every action the model may take; refs are `@eN` (or `@fKeN` inside cross-origin frames). */
type Action =
  | { action: "goto"; url: string }
  | { action: "click" | "hover"; ref: string }
  | { action: "fill"; ref: string; value: string }
  | { action: "back" }
  | { action: "scroll"; deltaY: number }
  | { action: "done"; answer: string };

const SYSTEM = `You drive a web browser to complete a task. Each turn you get the page as text in reading order
(all of it on the first turn, then only the lines your last action changed). A control in a sentence is
[its words @e12 /address], on its own line: button @e12 "its words". Refs look like @e12 or @f1e3.
Reply with exactly one JSON object and nothing else, one of:
{"action":"goto","url":"https://..."} {"action":"click","ref":"@e1"} {"action":"hover","ref":"@e1"}
{"action":"fill","ref":"@e1","value":"text"} {"action":"back"} {"action":"scroll","deltaY":600}
{"action":"done","answer":"..."}`;

type Turn = { role: "user" | "assistant"; content: string };

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function complete(turns: Turn[]): Promise<string> {
  if (provider === "anthropic") {
    const { content = [] } = (await post(
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": process.env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01" },
      {
        model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
        max_tokens: 2_048,
        output_config: { effort: "low" },
        system: SYSTEM,
        messages: turns,
      },
    )) as { content?: Array<{ type: string; text?: string }> };
    return content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
  }
  if (provider === "openai") {
    const { output = [] } = (await post(
      "https://api.openai.com/v1/responses",
      { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      { model: process.env.OPENAI_MODEL ?? "gpt-4.1-mini", instructions: SYSTEM, input: turns },
    )) as { output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> };
    return output
      .flatMap((item) => (item.type === "message" ? (item.content ?? []) : []))
      .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
      .join("");
  }
  const baseUrl = (process.env.LLM_BASE_URL ?? "http://localhost:11434/v1").replace(/\/$/, "");
  const { choices = [] } = (await post(
    `${baseUrl}/chat/completions`,
    process.env.LLM_API_KEY ? { authorization: `Bearer ${process.env.LLM_API_KEY}` } : {},
    {
      model: process.env.LLM_MODEL ?? "llama3.2",
      temperature: 0,
      messages: [{ role: "system", content: SYSTEM }, ...turns],
    },
  )) as { choices?: Array<{ message?: { content?: string } }> };
  return choices[0]?.message?.content ?? "";
}

function parseAction(text: string): Action | null {
  try {
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Action;
    return typeof parsed?.action === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function toStep(a: Exclude<Action, { action: "done" }>): ActionStep {
  switch (a.action) {
    case "goto":
      return { op: "goto", url: a.url };
    case "click":
    case "hover":
      return { op: a.action, target: a.ref };
    case "fill":
      return { op: "fill", target: a.ref, value: a.value };
    case "back":
      return { op: "back" };
    case "scroll":
      return { op: "scroll", deltaY: a.deltaY };
  }
}

const view = (snap: PageSnapshot): string => {
  const { snapshot } = applySnapshotTokenBudget(snap, SNAPSHOT_TOKENS);
  return `URL: ${snapshot.url}\nTitle: ${snapshot.title}\n${snapshot.tree || "(no visible change)"}`;
};

await using browser = createBrowser();
// Starting origin plus public web; private, loopback, and metadata IPs stay blocked.
await using session = await browser.open({ allow: [new URL(startUrl).origin, "*"] });
await session.goto(startUrl);
const turns: Turn[] = [{ role: "user", content: `Task: ${task}\n\n${view(await session.snapshot())}` }];

let answer: string | undefined;
for (let step = 1; step <= MAX_STEPS && answer === undefined; step++) {
  const reply = await complete(turns);
  turns.push({ role: "assistant", content: reply });
  const action = parseAction(reply);
  if (!action) {
    turns.push({ role: "user", content: "That was not one valid JSON action. Reply with exactly one." });
    continue;
  }
  console.log(`step ${step}:`, JSON.stringify(action));
  if (action.action === "done") {
    answer = action.answer;
    break;
  }
  // The model reads what was refused and tries something else.
  const receipt = await session.act(toStep(action), { returnSnapshot: "diff", throwOnRefusal: false });
  const observed = receipt.snapshot ? view(receipt.snapshot) : view(await session.snapshot({ diff: true }));
  const status = receipt.ok ? "ok" : `refused: ${receipt.error ?? receipt.evidence.reason}`;
  turns.push({ role: "user", content: `Result: ${status}\n\n${observed}` });
}
console.log(answer === undefined ? `stopped after ${MAX_STEPS} steps without done` : `answer: ${answer}`);
