// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentCommand } from "../src/browse-agent.ts";
import { parseBrowse } from "../src/browse-args.ts";
import { parseTimeline, renderTimelineHtml, writeTimelineHtml } from "../src/view.ts";
import { cliFixture, withUnsetProxy } from "./agent-cli-fixture.ts";

const hostile = `</script><script>alert("bad")</script><img src=x onerror='bad()'>`;
const metrics = { calls: 3, promptTokens: 115, completionTokens: 14, totalTokens: 129, spentMicroUsd: 2345 };
const step = { op: "click", target: "@e1" };
const receipt = {
  op: "click",
  ok: true,
  effect: "changed",
  url: `https://shop.test/${hostile}`,
  evidence: { quote: `confirmed ${hostile}` },
};
const cached = { turn: 0, stepIndex: 0, source: "cache", step, receipt };
const failed = {
  ...cached,
  turn: 1,
  source: "model",
  receipt: { ...receipt, ok: false, effect: "refused", error: "blocked" },
};
const judge = { verdict: "fail", reason: `missing ${hostile}`, checks: ["item absent"] };
const task = {
  session: hostile,
  status: "judge_rejected",
  steps: [cached, failed],
  metrics,
  cacheHits: 1,
  judge,
  turns: [
    { turn: 0, goal: `Read the price ${hostile}`, status: "completed", steps: [cached], cacheHits: 1 },
    { turn: 1, goal: "Check stock", status: "judge_rejected", steps: [failed], cacheHits: 0, judge },
  ],
};
const parse = (value: unknown) => parseTimeline(JSON.stringify(value), "report.json");

test("CLI task turns retain their goals, individual receipts, usage and judge evidence without doubling steps", () => {
  const timeline = parse(task);
  expect(timeline.events.filter((e) => e.kind === "action").map((e) => e.ok)).toEqual([true, false]);
  const html = renderTimelineHtml(timeline);
  for (const label of [
    "Read the price",
    "Follow-up",
    "Check stock",
    "cache",
    "model",
    "confirmed",
    "missing",
    "item absent",
    "blocked",
    "judge_rejected",
    "3</b>",
    "129</b>",
    "2345",
    "50%",
    "fail</b>",
  ])
    expect(html).toContain(label);
  expect(html).toContain("default-src 'none'");
  expect(html).not.toContain("unsafe-inline");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("&quot;bad&quot;");
  expect(html).toContain("&#39;bad()&#39;");
  expect(html.match(/<script>/g)).toHaveLength(1);
  expect(html).not.toMatch(/<img|<script>alert|(?:href|src)=["']https?:/i);
  expect(html).toContain("Failures only");
});

test("SDK transcript shows model iterations and cost without exposing raw prompts", () => {
  const timeline = parse({
    ...task,
    transcript: [
      { turn: 0, stepIndex: 0, kind: "cache_replay", step, receipt },
      {
        turn: 1,
        stepIndex: 0,
        kind: "plan",
        step,
        receipt: failed.receipt,
        model: "demo-model",
        request: [{ content: "omit prompt" }],
        costMicroUsd: 47,
      },
      { turn: 1, stepIndex: 1, kind: "plan", summary: "no matches", model: "demo-model" },
      { turn: 1, stepIndex: 1, kind: "judge", verdict: judge },
    ],
  });
  const html = renderTimelineHtml(timeline);
  expect(html).toContain("demo-model");
  expect(html).toContain("no matches");
  expect(html).toContain("47");
  expect(html).not.toContain("omit prompt");
  expect(timeline.events.filter((e) => e.kind === "action")).toHaveLength(2);
});

test("local JPEG strip groups tab spans and rejects traversal, absolute escapes, links and non-images", () => {
  const root = mkdtempSync(join(tmpdir(), "timeline-"));
  try {
    const dir = join(root, "frames");
    mkdirSync(dir);
    const good = Buffer.from([255, 216, 255, 224, 1, 255, 217]);
    const other = Buffer.from([255, 216, 255, 224, 2, 255, 217]);
    const outside = join(root, "outside.jpg");
    writeFileSync(outside, other);
    writeFileSync(join(dir, "a.jpg"), good);
    writeFileSync(join(dir, "text.jpg"), "not a jpeg");
    symlinkSync(outside, join(dir, "link.jpg"));
    const paths = [
      "a.jpg",
      join(dir, "a.jpg"),
      "../outside.jpg",
      outside,
      "link.jpg",
      "text.jpg",
      "missing.jpg",
    ];
    const manifest = {
      recordingId: "r1",
      format: "jpeg",
      frameCount: paths.length,
      totalBytes: 90,
      tabs: [
        { tabId: "blue", firstOffsetMs: 0, endOffsetMs: 30, closed: true, frameCount: 1 },
        { tabId: `red${hostile}`, firstOffsetMs: 12, endOffsetMs: 55, frameCount: 6 },
      ],
      frames: paths.map((filePath, i) => ({
        filePath,
        index: i + 1,
        offsetMs: i * 12,
        tabId: i ? `red${hostile}` : "blue",
      })),
    };
    const file = join(dir, "recording.json");
    writeFileSync(file, JSON.stringify(manifest));
    const html = readFileSync(writeTimelineHtml(file, join(root, "out.html")), "utf8");
    expect(html.match(/data:image\/jpeg;base64,/g)).toHaveLength(2);
    expect(html).toContain(good.toString("base64"));
    expect(html).not.toContain(other.toString("base64"));
    for (const text of ["blue", "red", "closed", "30 ms", "55 ms"]) expect(html).toContain(text);
    expect(html).not.toContain(hostile);
    expect(
      parse({ recording: { ...manifest, tabs: [], frames: [], frameCount: 0 } }).events.length,
    ).toBeGreaterThan(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("semantic JSON results preserve executor failures, observation candidates, data and replay order", () => {
  const docs = [
    { ref: "@e1", step, receipt, metrics },
    { candidates: [{ step, ref: "@e1", description: "Buy tea" }], metrics },
    { data: { price: 19 }, metrics },
    { steps: [step, step], receipts: [receipt, failed.receipt] },
  ];
  const timeline = parse(docs);
  expect(timeline.events.map((e) => e.label.split(" ")[0])).toEqual([
    "act",
    "observe",
    "extract",
    "replay",
    "replay",
  ]);
  expect(timeline.events.at(-1)?.ok).toBe(false);
  const html = renderTimelineHtml(timeline);
  for (const value of ["Buy tea", "price", "19", "blocked", "@e1"]) expect(html).toContain(value);
});

test("bare SDK replay receipts retain evidence and the first refusal", () => {
  const timeline = parse([
    { ...receipt, actionId: "a1" },
    { ...failed.receipt, actionId: "a2" },
  ]);
  expect(timeline.events.map((e) => e.ok)).toEqual([true, false]);
  expect(timeline.events[0]?.detail).toContain("confirmed");
  expect(timeline.events[1]?.detail).toContain("blocked");
});

test("semantic NDJSON includes failed observations and extract instructions", () => {
  const text = [
    { kind: "observe", instruction: "find", error: { message: "absent" } },
    { kind: "extract", instruction: "read", data: 0 },
  ]
    .map((x) => JSON.stringify(x))
    .join("\n");
  const timeline = parseTimeline(text, "semantic.jsonl");
  expect(timeline.events[0]?.ok).toBe(false);
  expect(renderTimelineHtml(timeline)).toContain("read");
});

test("legacy NDJSON, retirement flight trace and batch receipt keep their order", () => {
  const trace = parseTimeline(
    '{"kind":"header","format":"v1"}\n{"kind":"navigate","url":"about:blank"}',
    "run.belljartrace",
  );
  expect(trace.events[0]?.kind).toBe("navigate");
  expect(
    parse({
      trace: { actions: [{ verb: "goto" }], network: [{ requestId: "r", method: "GET", status: 200 }] },
    }).events.map((e) => e.kind),
  ).toEqual(["navigate", "http"]);
  expect(
    parse({
      steps: [
        { op: "fill", ok: true },
        { op: "click", ok: false },
      ],
    }).events.map((e) => e.ok),
  ).toEqual([true, false]);
});

test("standalone CLI transcript retains a confirmed click and independent rejection in Failures only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "viewer-agent-"));
  const file = join(dir, "task.jsonl");
  const replies = [
    { action: { op: "click", ref: "@e2" } },
    { done: true, summary: "Clicked" },
    { verdict: "fail", reason: "No order confirmation" },
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      await req.text();
      return Response.json({ choices: [{ message: { content: JSON.stringify(replies.shift()) } }] });
    },
  });
  try {
    const cmd = parseBrowse([
      "task",
      "Submit order",
      "--model-url",
      `http://127.0.0.1:${server.port}/v1`,
      "--model",
      "viewer-test",
      "--judge",
      "--transcript",
      file,
      "--json",
    ]);
    if (typeof cmd === "number") throw new Error("invalid CLI invocation");
    const { fakeRunOp, cursor } = cliFixture();
    expect(await withUnsetProxy(() => runAgentCommand(cmd, fakeRunOp, cursor))).toBe(1);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("BEGIN UNTRUSTED PAGE SNAPSHOT");
    const { events } = parseTimeline(text, file);
    expect(events.map((e) => [e.kind, e.ok, e.turn, e.stepIndex])).toEqual([
      ["action", true, 0, 0],
      ["note", true, 0, 1],
      ["judge", false, 0, 1],
    ]);
    const html = readFileSync(writeTimelineHtml(file, join(dir, "out.html")), "utf8");
    expect(html).toContain('class="ev ok" data-kind="action"');
    expect(html).toContain('class="ev bad" data-kind="judge"');
    expect(html).toContain("No order confirmation");
    expect(html).not.toContain("BEGIN UNTRUSTED PAGE SNAPSHOT");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript-only cache hits, stops and failures keep their turn and step without raw messages", () => {
  const base = {
    turn: 2,
    stepIndex: 4,
    goal: "read",
    request: [{ content: "private prompt" }],
    reply: "private response",
  };
  const hit = parse({ ...base, kind: "cache_replay", receipt, step });
  expect(hit.events[0]).toMatchObject({ kind: "action", ok: true, turn: 2, stepIndex: 4 });
  expect(hit.events[0]?.label).toContain("cache");
  for (const kind of ["plan", "judge", "handoff", "budget", "cache_replay", "stop"]) {
    const timeline = parse({ ...base, kind, error: { code: "failed", message: "task interrupted" } });
    expect(timeline.events[0]).toMatchObject({ turn: 2, stepIndex: 4, ok: false });
    const html = renderTimelineHtml(timeline);
    expect(html).toContain("task interrupted");
    expect(html).not.toContain("private prompt");
    expect(html).not.toContain("private response");
  }
});
