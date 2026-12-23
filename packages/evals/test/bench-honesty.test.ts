// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import http from "node:http";
import type net from "node:net";
import { latency, measure, summarize } from "../src/bench.ts";
import {
  classifyVisit,
  LIVE_FLOWS,
  LIVE_SITES,
  liveProxy,
  redactLiveError,
  runLive,
  summarizeVisits,
} from "../src/live.ts";

test("failed and timed-out runs stay in the attempts, the rate and the percentiles", async () => {
  const outcomes = [undefined, "boom", undefined, "Timed out after 5000ms"];
  const attempts = await measure("suite", 4, async (mark, attempt) => {
    mark("open");
    await Bun.sleep(attempt === 4 ? 200 : 10);
    const error = outcomes[attempt - 1];
    if (error) throw new Error(error);
    mark("work");
  });
  expect(attempts.map(({ attempt, ok, timedOut, error }) => [attempt, ok, timedOut, error])).toEqual([
    [1, true, false, undefined],
    [2, false, false, "boom"],
    [3, true, false, undefined],
    [4, false, true, "Timed out after 5000ms"],
  ]);
  const summary = summarize(attempts);
  expect(summary).toMatchObject({ runsAttempted: 4, runsSucceeded: 2, runsTimedOut: 1, successRatePct: 50 });
  // The slowest run failed, so it must be the p95.
  expect(summary.total.p95).toBe(attempts[3]?.durationMs ?? 0);
  expect(summary.total.p95).toBeGreaterThan(190);
  // Six phases finished; the time the failed runs took counts against the rate.
  const seconds = attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0) / 1_000;
  expect(summary.phasesPerSec).toBeCloseTo(6 / seconds, 1);
  expect(summarize([])).toMatchObject({ runsAttempted: 0, successRatePct: 0, phasesPerSec: 0 });
});

test("percentiles are nearest-rank and leave the samples alone", () => {
  const samples = [90, 10, 50, 20, 80, 30, 70, 40, 60, 100];
  expect(latency(samples)).toEqual({ p50: 50, p95: 100, min: 10, max: 100 });
  expect(samples[0]).toBe(90);
  expect(latency([])).toEqual({ p50: 0, p95: 0, min: 0, max: 0 });
});

test("a live visit is usable only when it answered 2xx with real, unchallenged text", () => {
  const article = "A long article about signing in, where a CAPTCHA prompt may appear. ".repeat(30);
  const classify = (overrides: Partial<Parameters<typeof classifyVisit>[0]>) =>
    classifyVisit({ httpStatus: 200, title: "Page", text: article, ...overrides });
  expect(classify({})).toBe("usable_content");
  expect(classify({ httpStatus: 404 })).toBe("http_error");
  expect(classify({ httpStatus: undefined })).toBe("http_error");
  expect(classify({ httpStatus: 403 })).toBe("http_403_block");
  expect(classify({ httpStatus: 429 })).toBe("http_429_rate_limit");
  expect(classify({ error: "net::ERR_FAILED" })).toBe("error");
  expect(classify({ title: "Just a moment..." })).toBe("challenge_gated");
  expect(classify({ text: "Verify you are human by completing the action below. ".repeat(3) })).toBe(
    "challenge_gated",
  );
  expect(classify({ handoff: { needed: true, reason: "interactive_challenge" } })).toBe("challenge_gated");
  expect(classify({ text: "Loading..." })).toBe("empty_hydration");
});

test("byte savings compare only sites that were usable both ways, and may be negative", () => {
  const visit = (url: string, assetStrip: boolean, billedBytes: number, usable = true) => ({
    url,
    category: "docs",
    assetStrip,
    classification: usable ? ("usable_content" as const) : ("error" as const),
    durationMs: 1,
    billedBytes,
    snapshotTokens: 0,
  });
  const visits = [
    visit("a", false, 1_000),
    visit("a", true, 1_200),
    visit("b", false, 9_000),
    visit("b", true, 10, false),
  ];
  expect(summarizeVisits(visits)).toEqual({ usableRate: { full: 1, stripped: 0.5 }, byteSavingsPct: -20 });
  expect(summarizeVisits([]).byteSavingsPct).toBeNull();
  expect(new Set(LIVE_SITES.map(([, url]) => url)).size).toBe(30);
  expect(LIVE_FLOWS).toHaveLength(5);
});

test("proxied cohorts need the operator's proxy, and its credentials never reach a report", () => {
  const url = "http://user:hunter2@proxy.example:8080";
  expect(liveProxy("direct", {})).toBeUndefined();
  expect(() => liveProxy("isp", {})).toThrow("BELLJAR_LIVE_PROXY_URL");
  expect(liveProxy("residential", { BELLJAR_LIVE_PROXY_URL: url })).toMatchObject({
    url,
    tier: "residential",
  });
  const redacted = redactLiveError(new Error(`CONNECT via ${url} from 203.0.113.9:4431 failed`));
  expect(redacted).toBe("CONNECT via [proxy] from [ip] failed");
});

test("the live runner reports good, missing and unreachable sites side by side", async () => {
  const site = http.createServer((req, res) => {
    if (req.url === "/photo.jpg") return void res.end(Buffer.alloc(200_000)); // Chrome's own calls take up to 20 KB
    res.writeHead(req.url === "/ok" ? 200 : 404, { "content-type": "text/html" });
    // The words come once the photo is in or refused, so a full visit has always paid for it.
    const words = "Words for a person to read. ".repeat(20);
    res.end(`<title>Site</title><p></p>
      <img src="/photo.jpg" onerror="document.querySelector('p').textContent = '${words}'">`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
  try {
    const report = await runLive({
      timeoutMs: 4_000,
      allowLoopbackOrigins: [origin],
      sites: [
        ["docs", `${origin}/ok`],
        ["docs", `${origin}/missing`],
        ["docs", "http://127.0.0.1:9/refused"],
      ],
    });
    expect(report.attempts.map((visit) => [visit.assetStrip, visit.classification])).toEqual([
      [false, "usable_content"],
      [true, "usable_content"],
      [false, "http_error"],
      [true, "http_error"],
      [false, "error"],
      [true, "error"],
    ]);
    expect(report.usableRate.full).toBeCloseTo(1 / 3);
    expect(report.byteSavingsPct).toBeGreaterThan(50);
    expect(report.leakedPids).toEqual([]);
  } finally {
    site.close();
  }
}, 60_000);
