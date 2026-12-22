// SPDX-License-Identifier: Apache-2.0
// `belljar view`: what it finds in each kind of file, and that no text of a page can do anything in the HTML.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseTimeline } from "../src/timeline.ts";
import { renderTimeline } from "../src/view.ts";
import { run, scratch } from "./cli-harness.ts";

const dir = scratch();
const EM_DASH = "\u2014";
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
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
  const html = renderTimeline(timeline);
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
  const html = renderTimeline(timeline);
  expect(html).toContain("demo-model");
  expect(html).toContain("no matches");
  expect(html).toContain("47");
  expect(html).not.toContain("omit prompt");
  expect(timeline.events.filter((e) => e.kind === "action")).toHaveLength(2);
});

test("local JPEG strip groups tab spans and rejects traversal, absolute escapes, links and non-images", async () => {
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
    const out = join(root, "out.html");
    expect((await run(["view", file, "--out", out])).code).toBe(0);
    const html = readFileSync(out, "utf8");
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
  const html = renderTimeline(timeline);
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
  expect(renderTimeline(timeline)).toContain("read");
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
    const html = renderTimeline(timeline);
    expect(html).toContain("task interrupted");
    expect(html).not.toContain("private prompt");
    expect(html).not.toContain("private response");
  }
});

describe("a recording", () => {
  const header = {
    kind: "header",
    format: "belljar-trace/1",
    traceId: "tr_1",
    principalId: "p",
    createdAtMs: 1_000,
    startUrl: "https://shop.test/",
  };
  const trace = [
    header,
    {
      seq: 0,
      timestampMs: 1_000,
      kind: "navigate",
      url: "https://shop.test/",
      finalUrl: "https://shop.test/",
      status: 200,
    },
    {
      seq: 1,
      timestampMs: 1_200,
      kind: "snapshot",
      url: "https://shop.test/",
      snapshotId: 1,
      tree: `page "Shop ${EM_DASH} Home"\n  button @e3 "<script>alert(1)</script>"`,
      estimatedTokens: 40,
    },
    {
      seq: 2,
      timestampMs: 1_500,
      kind: "action",
      step: { op: "click", target: "@e3" },
      effect: "navigated",
      urlAfter: "https://shop.test/cart",
      targetDescriptor: { role: "button", name: "Add" },
    },
    {
      seq: 3,
      timestampMs: 1_550,
      kind: "action",
      step: { op: "fill", target: "@e9", secret: "pw" },
      effect: "refused",
      refusalReason: "secret_origin_refused",
      urlAfter: "https://shop.test/cart",
    },
    {
      seq: 4,
      timestampMs: 1_600,
      kind: "http",
      method: "get",
      url: "https://api.shop.test/cart",
      status: 500,
      contentType: "application/json",
    },
    { kind: "signature", entryCount: 6, sha256: "x", algorithm: "ed25519", signatureBase64: "x" },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");

  test("renders a .belljartrace into self-contained, escaped HTML with zero em dashes", () => {
    const timeline = parseTimeline(`${trace}\n`, "run.belljartrace");
    expect(timeline.events.map((e) => [e.kind, e.label])).toEqual([
      ["navigate", "navigate"],
      ["snapshot", "snapshot #1"],
      ["action", "click"],
      ["action", "fill"],
      ["http", "GET"],
    ]);
    expect(timeline.events[2]?.target).toBe('@e3 (button "Add")');
    expect(timeline.events[3]).toMatchObject({ ok: false, status: "refused" });
    const html = renderTimeline(timeline);
    expect(html).not.toContain(EM_DASH);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("+0.500s");
    expect(html).toContain("secret_origin_refused");
    expect(html).toContain("api.shop.test (1)");
    expect(html.match(/<script>/g)).toHaveLength(1);
  });

  test("renders a retirement receipt flight trace with network summary and screenshot", () => {
    const receipt = {
      leaseId: "lease_1",
      reason: "completed",
      outcome: "ok",
      trace: {
        leaseId: "lease_1",
        principalId: "p",
        actions: [
          { verb: "goto", startedAtMs: 10, durationMs: 120, outcome: "ok", url: "https://a.test/" },
          {
            verb: "click",
            startedAtMs: 200,
            durationMs: 30,
            outcome: "egress_refused",
            detail: `blocked ${EM_DASH} origin`,
            screenshot: `data:image/png;base64,${PNG_1PX}`,
          },
        ],
        network: [
          {
            requestId: "r1",
            method: "GET",
            url: "https://a.test/",
            allowed: true,
            status: 200,
            bytesReceived: 2048,
            startedAtMs: 20,
            durationMs: 50,
          },
          {
            requestId: "r2",
            method: "GET",
            url: "https://evil.test/x",
            allowed: false,
            blockedReason: "origin_not_allowed",
            bytesReceived: 0,
            startedAtMs: 210,
            durationMs: 1,
          },
        ],
      },
    };
    const html = renderTimeline(parseTimeline(JSON.stringify(receipt), "receipt.json"));
    expect(html).not.toContain(EM_DASH);
    expect(html).toContain(`<img alt="screenshot" src="data:image/png;base64,${PNG_1PX}">`);
    expect(html).toContain("blocked: origin_not_allowed");
    expect(html).toContain("2.0 KiB");
    expect(html).toContain("leaseId: lease_1");
    // A non-base64 screenshot field is dropped, never injected.
    const hostile = parseTimeline(
      JSON.stringify({ steps: [{ op: "click", ok: true, screenshot: '"><script>x()</script>' }] }),
      "b.json",
    );
    expect(hostile.events[0]?.screenshot).toBeUndefined();
  });

  test("is written to --out or to a new private file, and unusable input is refused", async () => {
    const input = join(dir, `${"bjr1.".padEnd(240, "x")}.belljartrace`);
    writeFileSync(input, `${trace}\n`);
    const out = join(dir, "nested", "view.html");
    expect(await run(["view", input, "--out", out])).toEqual({ code: 0, out });
    expect(readFileSync(out, "utf8")).toStartWith("<!doctype html>");
    // The name of what it shows can be longer than the name of a file.
    const { code, out: anywhere } = await run(["view", input]);
    expect([code, anywhere.startsWith(tmpdir())]).toEqual([0, true]);
    expect(statSync(anywhere).mode & 0o777).toBe(0o600);
    rmSync(dirname(anywhere), { recursive: true });
    for (const [name, content] of [
      ["empty.json", "{}"],
      ["bad.ndjson", "{}\nnot json\n"],
    ] as const) {
      writeFileSync(join(dir, name), content);
      expect((await run(["view", join(dir, name)])).code).toBe(1);
    }
    expect((await run(["view"])).code).toBe(1);
  });
});
