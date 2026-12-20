// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentCommand } from "../src/browse-agent.ts";
import { parseBrowse } from "../src/browse-args.ts";
import { cliFixture, withUnsetProxy } from "./agent-cli-fixture.ts";

function startTaskFixture() {
  const dir = mkdtempSync(join(tmpdir(), "belljar-cli-agent-unit-"));
  const schemaPath = join(dir, "schema.json");
  const cachePath = join(dir, "cache.json");
  const transcriptPath = join(dir, "transcript.jsonl");
  writeFileSync(
    schemaPath,
    JSON.stringify({
      type: "object",
      required: ["name", "href"],
      properties: {
        name: { type: "string" },
        href: { type: "string", format: "uri-reference" },
      },
    }),
  );

  const queued: string[] = [
    '{"action":{"op":"fill","ref":"@e1","value":"hello"}}',
    '{"action":{"op":"click","ref":"@e2"}}',
    '{"done":true,"output":{"name":"Widget","href":"/items/widget"},"summary":"Done"}',
  ];
  let httpCalls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      await req.text();
      httpCalls += 1;
      return Response.json({
        choices: [{ message: { content: queued.shift() ?? '{"done":true}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}/v1`;
  return { dir, schemaPath, cachePath, transcriptPath, server, baseUrl, httpCalls: () => httpCalls };
}
test("CLI browse task parses flags, runs with schema/cache/transcript, and replays with 0 model HTTP calls", async () => {
  await withUnsetProxy(async () => {
    const { dir, schemaPath, cachePath, transcriptPath, server, baseUrl, httpCalls } = startTaskFixture();
    const { cursor, fakeRunOp } = cliFixture();
    const origLog = console.log;
    const origErr = console.error;
    const logs: string[] = [];
    const errs: string[] = [];
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
    const savedPrices = [process.env.BELLJAR_PRICE_INPUT_PER_M, process.env.BELLJAR_PRICE_OUTPUT_PER_M];
    try {
      // 0. A USD cap without explicit prices is refused before the first model HTTP call.
      delete process.env.BELLJAR_PRICE_INPUT_PER_M;
      delete process.env.BELLJAR_PRICE_OUTPUT_PER_M;
      const unpriced = parseBrowse([
        "task",
        "x",
        "--model-url",
        baseUrl,
        "--model",
        "m",
        "--max-cost-usd",
        "0.05",
        "--json",
      ]);
      if (typeof unpriced === "number") throw new Error("expected BrowseRequest");
      expect(await runAgentCommand(unpriced, fakeRunOp, cursor)).toBe(1);
      expect(errs.join("\n") + logs.join("\n")).toContain("pricing_required_for_cost_cap");
      expect(httpCalls()).toBe(0);
      process.env.BELLJAR_PRICE_INPUT_PER_M = "2.50";
      process.env.BELLJAR_PRICE_OUTPUT_PER_M = "10";
      // A 500-token cap cannot hold this prompt's worst case, so it stops before the first HTTP call.
      const tiny = parseBrowse([
        "task",
        "x",
        "--model-url",
        baseUrl,
        "--model",
        "m",
        "--max-tokens",
        "500",
        "--json",
      ]);
      if (typeof tiny === "number") throw new Error("expected BrowseRequest");
      expect(await runAgentCommand(tiny, fakeRunOp, cursor)).toBe(1);
      expect(logs.at(-1) ?? "").toContain("budget_exceeded");
      expect(httpCalls()).toBe(0);

      // 1. Valid CLI task run with schema, budget, cache, and transcript. The flow fills a literal,
      // which the cache file stores only with the explicit opt-in.
      process.env.BELLJAR_CACHE_LITERAL_VALUES = "1";
      const req1 = parseBrowse([
        "task",
        "Search widgets",
        "--model-url",
        baseUrl,
        "--model",
        "cli-fixture",
        "--schema",
        schemaPath,
        "--max-steps",
        "5",
        "--max-tokens",
        "20000",
        "--max-cost-usd",
        "0.05",
        "--cache",
        cachePath,
        "--transcript",
        transcriptPath,
        "--json",
      ]);
      expect(typeof req1).toBe("object");
      if (typeof req1 === "number") throw new Error("expected BrowseRequest");
      const rc1 = await runAgentCommand(req1, fakeRunOp, cursor);
      expect(rc1).toBe(0);
      const out1 = JSON.parse(logs.at(-1) ?? "{}") as {
        ok: boolean;
        status: string;
        output?: unknown;
        steps: Array<{ receipt: { evidence: { valueReadback?: string } } }>;
        metrics: { calls: number; totalTokens: number; spentMicroUsd: number; capMicroUsd: number };
      };
      expect(out1.ok).toBe(true);
      // 3 calls x (40 x $2.50/M + 20 x $10/M) = 900 micro-USD, priced and inside the $0.05 cap.
      expect(out1.metrics.spentMicroUsd).toBe(900);
      expect(out1.metrics.capMicroUsd).toBe(50_000);
      expect(out1.status).toBe("completed");
      expect(out1.output).toEqual({ name: "Widget", href: "/items/widget" });
      expect(out1.steps[0]?.receipt.evidence.valueReadback).toBe("[REDACTED]");
      expect(out1.metrics.calls).toBe(3);
      expect(httpCalls()).toBe(3);
      expect(statSync(cachePath).mode & 0o777).toBe(0o600);
      expect(statSync(transcriptPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(transcriptPath, "utf8")).not.toContain('"valueReadback":"hello"');

      // 2. Second CLI task run (same goal + --cache, no schema) makes 0 model HTTP calls!
      const req2 = parseBrowse([
        "task",
        "search widgets",
        "--model-url",
        baseUrl,
        "--model",
        "cli-fixture",
        "--cache",
        cachePath,
        "--json",
      ]);
      if (typeof req2 === "number") throw new Error("expected BrowseRequest");
      const rc2 = await runAgentCommand(req2, fakeRunOp, cursor);
      expect(rc2).toBe(0);
      const out2 = JSON.parse(logs.at(-1) ?? "{}") as {
        status: string;
        cacheHits: number;
        metrics: { calls: number };
      };
      expect(out2.status).toBe("completed");
      expect(out2.cacheHits).toBe(1);
      expect(out2.metrics.calls).toBe(0);
      expect(httpCalls()).toBe(3);

      // 3. Invalid --max-steps and --on-drift rejected with exit 1.
      const badSteps = parseBrowse(["task", "x", "--max-steps", "101", "--json"]);
      if (typeof badSteps === "number") throw new Error("expected BrowseRequest");
      expect(await runAgentCommand(badSteps, fakeRunOp, cursor)).toBe(1);
      const badDrift = parseBrowse(["task", "x", "--on-drift", "ignore", "--json"]);
      if (typeof badDrift === "number") throw new Error("expected BrowseRequest");
      expect(await runAgentCommand(badDrift, fakeRunOp, cursor)).toBe(1);
    } finally {
      delete process.env.BELLJAR_CACHE_LITERAL_VALUES;
      const [inPrice, outPrice] = savedPrices;
      if (inPrice === undefined) delete process.env.BELLJAR_PRICE_INPUT_PER_M;
      else process.env.BELLJAR_PRICE_INPUT_PER_M = inPrice;
      if (outPrice === undefined) delete process.env.BELLJAR_PRICE_OUTPUT_PER_M;
      else process.env.BELLJAR_PRICE_OUTPUT_PER_M = outPrice;
      console.log = origLog;
      console.error = origErr;
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
