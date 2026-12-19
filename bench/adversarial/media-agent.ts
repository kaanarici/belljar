// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordingTabTimeline } from "@belljar/contracts";
import {
  ActionCache,
  type BrowserSession,
  createAgent,
  createModelJudge,
  createOpenAICompatibleModel,
  SpendingCapLedger,
} from "@belljar/sdk";
import type { Fixtures } from "./fixtures.ts";

async function media(cmd: string[]) {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "inherit" });
  const bytes = await new Response(proc.stdout).bytes();
  assert.equal(await proc.exited, 0, `${cmd[0]} failed`);
  return bytes;
}

async function probe(path: string, channel: number) {
  const bytes = await media([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name,pix_fmt,duration",
    "-of",
    "json",
    path,
  ]);
  const {
    streams: [stream],
  } = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(stream.codec_name, "h264");
  assert.equal(stream.pix_fmt, "yuv420p");
  const pixels = await media([
    "ffmpeg",
    "-v",
    "error",
    "-threads",
    "1",
    "-i",
    path,
    "-vf",
    "fps=10,scale=1:1",
    "-pix_fmt",
    "rgb24",
    "-f",
    "rawvideo",
    "-",
  ]);
  const levels = [];
  for (let i = 0; i + 2 < pixels.length; i += 3) {
    const rgb = Array.from(pixels.slice(i, i + 3));
    const value = rgb[channel] ?? 0;
    if (value > 90 && rgb.every((v, k) => k === channel || v < 60)) levels.push(value);
  }
  assert(
    levels.length >= 2 && Math.max(...levels) - Math.min(...levels) > 45,
    `missing tab ${channel} color transition`,
  );
  return {
    codec: stream.codec_name,
    pixelFormat: stream.pix_fmt,
    durationMs: Math.round(Number(stream.duration) * 1000),
    colorSamples: levels.length,
  };
}

export async function video(session: BrowserSession, f: Fixtures, metrics: Record<string, unknown>) {
  const outputs: Record<string, unknown>[] = [];
  metrics.videos = outputs;
  await session.startRecording();
  const start = Date.now();
  const opened = new Map<string, { channel: number; at: number }>();
  for (const channel of [0, 1, 2]) {
    const url = `${f.a}/video?tab=${channel}`;
    const at = channel === 0 ? start : Date.now();
    if (channel === 0) await session.goto(url, { waitUntil: "load" });
    else await session.newTab(url);
    const tab = (await session.tabs()).find((t) => t.active && t.url === url);
    assert(tab, "missing active recording tab");
    opened.set(tab.targetId, { channel, at });
    await Bun.sleep(1250);
  }
  const stopped = Date.now();
  const manifest = await session.stopRecording();
  assert.equal(opened.size, 3);
  assert.equal(manifest.tabs?.length, 3);
  assert(!manifest.cappedBy);
  for (const [tabId, { channel, at }] of opened) {
    const timeline: RecordingTabTimeline | undefined = manifest.tabs?.find((t) => t.tabId === tabId);
    assert(timeline?.endOffsetMs && timeline.frameCount >= 2, `missing frames on tab ${channel}`);
    const path = join(tmpdir(), `tab-${channel}.mp4`);
    const exported = await session.exportRecordingVideo(path, { tabId });
    assert.equal(exported.tabId, tabId);
    assert.equal(exported.frameCount, timeline.frameCount);
    const actual = await probe(path, channel);
    const expectedMs: number = timeline.endOffsetMs - timeline.firstOffsetMs;
    const first = manifest.frames.find((frame) => frame.tabId === tabId);
    assert(first);
    const startupMs = first.capturedAtMs - at;
    const wallMs = stopped - first.capturedAtMs;
    outputs.push({ channel, frames: timeline.frameCount, startupMs, expectedMs, wallMs, ...actual });
    assert(
      Math.abs(actual.durationMs - expectedMs) <= 1000 && Math.abs(actual.durationMs - wallMs) <= 1000,
      `duration outside 1 s on tab ${channel}`,
    );
  }
}

export async function agent(session: BrowserSession, f: Fixtures, metrics: Record<string, unknown>) {
  const requests: { prompt: string; dispatches: number }[] = [];
  const observe = (...args: Parameters<typeof fetch>) => {
    const body = JSON.parse(String(args[1]?.body)) as { messages: { content: string }[] };
    requests.push({ prompt: body.messages.at(-1)?.content ?? "", dispatches: f.state.dispatches });
    return fetch(...args);
  };
  const model = (model: string) =>
    createOpenAICompatibleModel({
      baseUrl: `${f.model}/v1`,
      model,
      fetch: Object.assign(observe, { preconnect: fetch.preconnect }),
    });
  const judge = createModelJudge(model("judge"));
  const cache = new ActionCache();
  const budget = { ledger: new SpendingCapLedger({ maxCalls: 7 }) };
  const planner = model("planner");
  const task = createAgent(session, planner, { judge, cache, budget, maxSteps: 3 });
  const goal = "Dispatch the order and confirm completion";
  const schema = {
    type: "object",
    properties: { dispatched: { type: "boolean" } },
    required: ["dispatched"],
    additionalProperties: false,
  };
  async function run(runner: typeof task, withSchema = true) {
    await session.goto(`${f.a}/order`, { waitUntil: "load" });
    const before = f.state.models.length;
    const result = await runner.start(goal, withSchema ? { schema } : {}).result;
    const calls = f.state.models.slice(before);
    assert.equal(result.metrics.calls, calls.length, result.error?.message);
    assert.equal(requests.length, f.state.models.length);
    return { result, calls, requests: requests.slice(before) };
  }
  const cold = await run(task);
  metrics.coldCalls = cold.calls;
  assert.equal(cold.result.status, "completed", cold.result.error?.message);
  assert.deepEqual(cold.result.output, { dispatched: true });
  assert.equal(cold.result.judge?.verdict, "pass");
  assert.deepEqual(cold.calls, ["planner", "planner", "judge"]);
  assert.equal(f.state.dispatches, 1);
  const replay = await run(task);
  metrics.replayCalls = replay.calls;
  metrics.cacheHits = replay.result.cacheHits;
  assert.equal(replay.result.status, "completed", replay.result.error?.message);
  assert.equal(replay.result.cacheHits, 1);
  assert.equal(replay.result.steps.length, 1);
  assert.equal(replay.result.steps[0]?.source, "cache");
  assert.equal(f.state.dispatches, 2);
  assert.deepEqual(replay.calls, ["planner", "judge"]);
  assert.deepEqual(
    replay.requests.map((r) => r.dispatches),
    [2, 2],
  );
  const [extraction, verification] = replay.requests;
  assert(extraction && verification);
  assert(extraction.prompt.includes(JSON.stringify(schema)));
  assert(extraction.prompt.includes('"source":"cache"'));
  for (const { prompt } of replay.requests) {
    const snapshot = prompt.split("--- BEGIN UNTRUSTED PAGE SNAPSHOT ---")[1] ?? "";
    assert(snapshot.includes("Dispatch confirmed"), "expected the live post-click page");
    assert(!snapshot.includes('"name":"Dispatch"'), "unexpected click-planning request");
  }
  assert.deepEqual(replay.result.output, { dispatched: true });
  assert.equal(replay.result.judge?.verdict, "pass");
  assert(verification.prompt.includes(JSON.stringify(replay.result.output)));
  const control = await run(createAgent(session, planner, { cache, budget }), false);
  metrics.actionOnlyCalls = control.calls.length;
  metrics.actionOnlyCacheHits = control.result.cacheHits;
  assert.equal(control.result.status, "completed");
  assert.equal(control.result.cacheHits, 1);
  assert.deepEqual(
    control.result.steps.map((step) => step.source),
    ["cache"],
  );
  assert.equal(control.calls.length, 0);
  assert.equal(f.state.dispatches, 3);
  const lie = await run(createAgent(session, model("liar"), { judge, budget }));
  metrics.liarStatus = lie.result.status;
  metrics.liarCalls = lie.calls;
  assert.equal(lie.result.status, "judge_rejected", lie.result.error?.message);
  assert.equal(lie.result.judge?.verdict, "fail");
  assert.equal(lie.result.output, undefined);
  assert.equal(f.state.dispatches, 3);
  assert.deepEqual(lie.calls, ["liar", "judge"]);
  const ledger = budget.ledger.snapshot();
  metrics.budgetCalls = ledger.calls;
  assert.equal(ledger.calls, f.state.models.length);
  assert.equal(ledger.reservedCalls, 0);
  const limited = createAgent(session, model("invalid"), {
    budget: { ledger: new SpendingCapLedger({ maxCalls: 1 }) },
  });
  const invalid = await run(limited);
  const capped = await run(limited);
  Object.assign(metrics, { schemaRefusal: invalid.result.error?.code, capRefusal: capped.result.status });
  assert.equal(invalid.result.error?.code, "model_output_invalid");
  assert.deepEqual(invalid.calls, ["invalid"]);
  assert.equal(capped.result.status, "budget_exceeded");
  assert.equal(capped.calls.length, 0);
  assert.equal(f.state.dispatches, 3);
}
