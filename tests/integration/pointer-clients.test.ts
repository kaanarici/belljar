// SPDX-License-Identifier: Apache-2.0
// The same clicks, drags and choices through every client, in one shape, on one daemon with real Chrome.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler } from "@belljar/cli";
import type { ActionStep } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createBrowser } from "@belljar/sdk";
import { spawned } from "../../packages/cli/test/cli-harness.ts";
import { KEY } from "../../packages/daemon/test/harness.ts";
import { servePointerPages } from "../../packages/runtime/test/pointer-pages.ts";
import { buildGo, CLIENTS } from "../../packages/sdk/test/clients.ts";

const site = servePointerPages();
const { origin } = site;
const daemon = startDaemon({
  nodeId: "n",
  apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true }],
  local: { warmPoolSize: 0, maxConcurrent: 2 },
});
const dir = mkdtempSync(join(tmpdir(), "belljar-pointer-"));
beforeAll(buildGo, 300_000);
afterAll(async () => {
  await daemon.close();
  site.stop();
  rmSync(dir, { recursive: true, force: true });
});

const lists = `["todo", "done"].map((id) => [...document.getElementById(id).children].map((li) => li.id).join("")).join("|")`;
/** Where, what, the same in the shell, and what the page then shows. */
const JOBS: readonly (readonly [
  path: string,
  step: ActionStep,
  shell: string[],
  look: string,
  seen: unknown,
])[] = [
  ["/followed", { op: "drag", target: "#a", to: "#done" }, ["drag", "#a", "#done"], lists, "b|ca"],
  ["/carried", { op: "drag", target: "#a", to: "#done" }, ["drag", "#a", "#done"], lists, "b|ca"],
  [
    "/canvas",
    { op: "drag", target: { x: 50, y: 50 }, to: { x: 300, y: 200 } },
    ["drag", "50,50", "300,200"],
    `document.getElementById("pad").getContext("2d").getImageData(170, 122, 10, 6).data.some(Boolean)`,
    true,
  ],
  [
    "/clicks",
    { op: "click", target: { x: 100, y: 30 }, button: "right" },
    ["click", "100,30", "--button", "right"],
    `document.getElementById("menu").hidden`,
    false,
  ],
  [
    "/clicks",
    { op: "click", target: "#cell", count: 2 },
    ["click", "#cell", "--count", "2"],
    `document.querySelectorAll("#cell input").length`,
    1,
  ],
  [
    "/clicks",
    { op: "click", target: { role: "button", name: "Three" }, modifiers: ["Shift"] },
    ["click", "--name", "Three", "--role", "button", "--modifiers", "Shift"],
    `document.querySelectorAll("#rows [aria-pressed=true]").length`,
    3,
  ],
  [
    "/lists",
    { op: "select", target: "#many", value: ["Ham", "c"] },
    ["select", "#many", "Ham", "c"],
    `[...document.getElementById("many").selectedOptions].map((option) => option.text).join()`,
    "Ham,Cheese",
  ],
];
const NO_POINT = { op: "fill", target: { x: 5, y: 5 }, value: "x" } as const;

/** Goes through all of it, with a client that takes steps and gives back receipts. */
async function doAll(take: (step: ActionStep, shell?: string[]) => Promise<Record<string, unknown>>) {
  const evaluate = async (code: string) => (await take({ op: "eval", fn: `() => ${code}` })).value;
  for (const [path, step, shell, look, seen] of JOBS) {
    await take({ op: "goto", url: origin + path });
    expect([step, (await take(step, shell)).effect]).toEqual([step, "confirmed"]);
    expect([step, await evaluate(look)]).toEqual([step, seen]);
  }
  await take({ op: "goto", url: `${origin}/count` });
  const count = `document.getElementById("n").textContent`;
  const before = await evaluate(count);
  expect((await take({ op: "reload" }, ["reload"])).effect).toBe("confirmed");
  expect(await evaluate(count)).not.toBe(before);
  await expect(take(NO_POINT)).rejects.toThrow(/click there first/);
}

test.each(CLIENTS)(
  "%s",
  async (_name, connect) => {
    const client = connect(daemon.origin, origin);
    try {
      expect(await client.tell("open")).toMatchObject({ ok: true });
      await doAll((step) => client.step(step) as never);
    } finally {
      await client.tell("close");
      await client.stop();
    }
  },
  90_000,
);

test("the shell", async () => {
  writeFileSync(join(dir, "key"), KEY, { mode: 0o600 });
  const env = {
    BELLJAR_RUNTIME_DIR: join(dir, "run"),
    BELLJAR_ENDPOINT: daemon.origin,
    BELLJAR_API_KEY_FILE: join(dir, "key"),
  };
  const browse = async (...args: string[]) => {
    const { stdout, stderr, code } = await spawned(["browse", ...args], env);
    if (code) throw new Error(stderr || stdout);
    return stdout;
  };
  await browse("open", `${origin}/clicks`, "--allow", origin);
  try {
    expect(await browse("click", "100,30", "--button", "right")).toContain(
      'Clicked point(100,30) on div#spot "Right here" (effect=confirmed',
    );
    await doAll(async (step, shell = ["act", JSON.stringify(step)]) => {
      const { receipt } = JSON.parse(await browse(...shell, "--json"));
      return receipt;
    });
  } finally {
    await browse("close");
  }
}, 120_000);

test("MCP", async () => {
  const handler = createMcpHandler({
    allowEval: true,
    allowLoopbackEgress: true,
    createBrowser: () => createBrowser({ endpoint: daemon.origin, apiKey: KEY }),
  });
  let id = 0;
  const call = async (name: string, args: object) => {
    const params = { name, arguments: args };
    const reply = await handler.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params });
    const { content = [], isError } = (
      reply as { result: { content?: { text: string }[]; isError?: boolean } }
    ).result;
    if (isError) throw new Error(content[0]?.text);
    return JSON.parse(content[0]?.text ?? "{}");
  };
  const { sessionId } = await call("browser_open", { url: `${origin}/clicks`, allow: [origin] });
  try {
    await doAll(async (step) => (await call("browser_act", { sessionId, steps: [step] })).steps[0]);
    const point = { op: "click", target: { x: 100, y: 30 }, button: "right" };
    const steps = [{ op: "goto", url: `${origin}/clicks` }, point];
    expect((await call("browser_act", { sessionId, steps })).steps[1].hit).toBe('div#spot "Right here"');
  } finally {
    await call("browser_close", { sessionId });
    await handler.close();
  }
}, 90_000);
