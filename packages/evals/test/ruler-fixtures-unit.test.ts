// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type RulerFixtureServer, startRulerFixtureServer } from "../src/ruler/fixtures-v2.ts";
import { isCorruptEnvEnabled, WriteLedger } from "../src/ruler/ledger.ts";
import {
  buildRulerReceipt,
  type CalibrationProbes,
  measureSampleWithOuterClock,
  verifyCalibrationSentinels,
  verifyRulerReceiptHash,
} from "../src/ruler/runner.ts";
import { WireMeter } from "../src/ruler/wire-meter.ts";

const ONE_GIB = 4 * 256 * 1024 * 1024;

function makePassingProbes(overrides: Partial<CalibrationProbes> = {}): CalibrationProbes {
  return {
    aaNull: { medianCiHalfWidthPct: 1.4, pairs: 8 },
    delaySentinel: { expectedDelayMs: 20, baselineMedianMs: 42, delayedMedianMs: 61.6 },
    allocSentinel: {
      expectedAllocBytes: ONE_GIB,
      beforeBytes: 200_000_000,
      afterBytes: 200_000_000 + ONE_GIB,
    },
    orphanSentinel: { clean: false, residueCount: 1, detail: "sleep 3600 found in cgroup.procs" },
    corruptionSentinel: {
      corruptMode: true,
      verification: { ok: false, observedCount: 1, expectedCount: 1, reason: "target_mismatch" },
    },
    ...overrides,
  };
}

describe("ruler fixtures-v2 server (zero Chrome)", () => {
  let server: RulerFixtureServer;

  beforeAll(async () => {
    server = await startRulerFixtureServer({
      runId: "unit-run-1",
      f1SearchBaseLatencyMs: 20,
    });
  });

  afterAll(async () => {
    await server.close();
  });

  test("computes deterministic SHA-256 fixture hashes and manifest across server instances", async () => {
    const second = await startRulerFixtureServer({ runId: "unit-run-2", f1SearchBaseLatencyMs: 20 });
    try {
      expect(server.manifestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(second.manifestHash).toBe(server.manifestHash);
      expect(second.fixtureHashes).toEqual(server.fixtureHashes);

      const res = await fetch(`${server.origin}/manifest`);
      expect(res.status).toBe(200);
      const manifest = (await res.json()) as {
        manifestHash: string;
        fixtureHashes: Record<string, string>;
      };
      expect(manifest.manifestHash).toBe(server.manifestHash);
      expect(Object.keys(manifest.fixtureHashes)).toContain("/f1-bundle.js");
      expect(Object.keys(manifest.fixtureHashes)).toContain("/f2-assets");
      expect(Object.keys(manifest.fixtureHashes)).toContain("/f4-alloc");
    } finally {
      await second.close();
    }
  });

  test("serves /f0-form and writes to WriteLedger on POST /api/f0/submit", async () => {
    const res = await fetch(`${server.origin}/f0-form`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("id='bench-form'");
    expect(html).toContain("id='apply-btn'");
    expect(html).toContain("/api/f0/submit");

    const submitRes = await fetch(`${server.origin}/api/f0/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sampleId: "f0-s1", tenantId: "tenant-a", payload: { search: "docs" } }),
    });
    expect(submitRes.status).toBe(200);
    const check = server.ledger.verifySample("f0-s1", 1, "f0:submit");
    expect(check.ok).toBe(true);
    expect(check.observedCount).toBe(1);
  });

  test("serves /f1-spa5k, ~1.5 MB parseable /f1-bundle.js, and same-origin iframes", async () => {
    const htmlRes = await fetch(`${server.origin}/f1-spa5k`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("/f1-bundle.js");
    expect(html).toContain("/f1-iframe?id=1");
    expect(html).toContain("/f1-iframe?id=2");
    expect(html).toContain("id='f1-cookie-banner'");
    expect(html).toContain("id='f1-shadow-l1'");
    expect(html).toContain("id='f1-vlist'");
    expect(html).toContain("id='f1-commit-btn'");

    const pushStateRoute = await fetch(`${server.origin}/f1-spa5k/records`);
    expect(pushStateRoute.status).toBe(200);

    const bundleRes = await fetch(`${server.origin}/f1-bundle.js`);
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("content-type")).toContain("application/javascript");
    const bundleText = await bundleRes.text();
    const bundleBytes = Buffer.byteLength(bundleText, "utf8");
    expect(bundleBytes).toBeGreaterThanOrEqual(1_500_000);
    expect(bundleBytes).toBeLessThanOrEqual(1_650_000);
    expect(bundleText).toContain("attachShadow");
    expect(bundleText).toContain("history.pushState");
    expect(bundleText).toContain("/api/f1/search");
    expect(bundleText).toContain("/api/f1/commit");

    // Verify bundle is valid executable JS (runs data init safely without DOM/CDN)
    const runBundle = new Function(bundleText);
    runBundle();
    const g = globalThis as Record<string, unknown>;
    expect(Array.isArray(g.__F1_CATALOG__)).toBe(true);
    expect(typeof g.__F1_INDEX_SUM__).toBe("number");
    delete g.__F1_CATALOG__;
    delete g.__F1_INDEX_SUM__;

    const iframe1 = await (await fetch(`${server.origin}/f1-iframe?id=1`)).text();
    const iframe2 = await (await fetch(`${server.origin}/f1-iframe?id=2`)).text();
    expect(iframe1).toContain("data-frame-id='1'");
    expect(iframe2).toContain("data-frame-id='2'");
  });

  test("serves /f2-mpa and /f2-next with 2,000+ nodes and 40 deterministic subresources", async () => {
    const mpaHtml = await (await fetch(`${server.origin}/f2-mpa`)).text();
    expect(mpaHtml).toContain("href='/f2-next'");
    expect((mpaHtml.match(/class="f2-row"/g) ?? []).length).toBe(500);
    // 500 rows * 4 tags each = 2,000 elements plus shell nodes
    expect((mpaHtml.match(/<[a-z]+[\s>]/gi) ?? []).length).toBeGreaterThanOrEqual(2000);

    const nextHtml = await (await fetch(`${server.origin}/f2-next`)).text();
    expect((nextHtml.match(/class="f2-row"/g) ?? []).length).toBe(500);
    expect((nextHtml.match(/\/f2-asset\/\d+\.(?:css|js|svg)/g) ?? []).length).toBe(40);

    const cssRes = await fetch(`${server.origin}/f2-asset/1.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    const jsRes = await fetch(`${server.origin}/f2-asset/11.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");

    const svgRes = await fetch(`${server.origin}/f2-asset/21.svg`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");

    const missingAsset = await fetch(`${server.origin}/f2-asset/99.svg`);
    expect(missingAsset.status).toBe(404);
  });

  test("serves /f4-alloc?mb=256 touching every 4 KiB page", async () => {
    const res = await fetch(`${server.origin}/f4-alloc?mb=256`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("data-requested-mb='256'");
    expect(html).toContain("const mb=256");
    expect(html).toContain("PAGE=4096");
    expect(html).toContain("new Uint8Array(CHUNK)");

    const customHtml = await (await fetch(`${server.origin}/f4-alloc?mb=64`)).text();
    expect(customHtml).toContain("data-requested-mb='64'");
    expect(customHtml).toContain("const mb=64");
  });
});

describe("WriteLedger, commit endpoint, corruptMode, and extraServerDelayMs", () => {
  test("records writes, catches missing/duplicate/mismatched writes, and honors extraServerDelayMs", async () => {
    const server = await startRulerFixtureServer({
      runId: "delay-run",
      extraServerDelayMs: 25,
      f1SearchBaseLatencyMs: 10,
    });
    try {
      const t0 = performance.now();
      const res1 = await fetch(`${server.origin}/api/f1/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sampleId: "s-ok",
          tenantId: "t1",
          target: "f1:commit",
          payload: { route: "records" },
        }),
      });
      const elapsedMs = performance.now() - t0;
      expect(res1.status).toBe(200);
      expect(elapsedMs).toBeGreaterThanOrEqual(20);
      const body1 = (await res1.json()) as { ok: boolean; status: string; target: string; seq: number };
      expect(body1.ok).toBe(true);
      expect(body1.status).toBe("committed");
      expect(body1.target).toBe("f1:commit");

      expect(server.ledger.verifySample("s-ok", 1, "f1:commit").ok).toBe(true);
      const missing = server.ledger.verifySample("s-missing", 1, "f1:commit");
      expect(missing.ok).toBe(false);
      expect(missing.observedCount).toBe(0);
      expect(missing.reason).toContain("missing_write");

      // Duplicate write on same sampleId
      await fetch(`${server.origin}/api/f1/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sampleId: "s-ok", tenantId: "t1", target: "f1:commit" }),
      });
      const dup = server.ledger.verifySample("s-ok", 1, "f1:commit");
      expect(dup.ok).toBe(false);
      expect(dup.observedCount).toBe(2);
      expect(dup.expectedCount).toBe(1);
      expect(dup.reason).toContain("duplicate_write");

      // Search endpoint returns 200 rows and includes base + extraServerDelayMs
      const searchStart = performance.now();
      const searchRes = await fetch(`${server.origin}/api/f1/search?q=widget`);
      const searchElapsedMs = performance.now() - searchStart;
      expect(searchRes.status).toBe(200);
      expect(searchElapsedMs).toBeGreaterThanOrEqual(30);
      const searchJson = (await searchRes.json()) as { count: number; rows: unknown[]; latencyMs: number };
      expect(searchJson.count).toBe(200);
      expect(searchJson.rows.length).toBe(200);
      expect(searchJson.latencyMs).toBe(35);

      // Invalid JSON returns 400 without adding ledger entries
      const beforeCount = server.ledger.count();
      const badRes = await fetch(`${server.origin}/api/f1/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      });
      expect(badRes.status).toBe(400);
      expect(server.ledger.count()).toBe(beforeCount);
    } finally {
      await server.close();
    }
  });

  test("corruptMode flips response/target and fails WriteLedger verification", async () => {
    expect(isCorruptEnvEnabled({ BELLJAR_RULER_CORRUPT: "1" })).toBe(true);
    expect(isCorruptEnvEnabled({ BELLJAR_RULER_CORRUPT: "0" })).toBe(false);

    const server = await startRulerFixtureServer({ runId: "corrupt-run", corruptMode: true });
    try {
      const res = await fetch(`${server.origin}/api/f1/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sampleId: "s-corrupt", tenantId: "t1", target: "f1:commit" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; target: string };
      expect(body.status).toBe("corrupted");
      expect(body.target).toBe("corrupted:f1:commit");

      const withTarget = server.ledger.verifySample("s-corrupt", 1, "f1:commit");
      expect(withTarget.ok).toBe(false);
      expect(withTarget.reason).toContain("target_mismatch");

      const withoutTarget = server.ledger.verifySample("s-corrupt", 1);
      expect(withoutTarget.ok).toBe(false);
      expect(withoutTarget.reason).toContain("corrupted_write");
    } finally {
      await server.close();
    }
  });
});

describe("WireMeter per-sample CDP and HTTP accounting", () => {
  test("counts exact CDP commands, eval expression bytes, and HTTP bytes across sequential samples", async () => {
    const meter = new WireMeter();
    const rawCdp = async (method: string, params?: Record<string, unknown>): Promise<unknown> => ({
      echoMethod: method,
      hasParams: params !== undefined,
    });
    const cdpSend = meter.wrapCdpSend(rawCdp);

    const rawFetch = async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/with-len")) {
        const body = JSON.stringify({ ok: true, id: 1 });
        return new Response(body, {
          status: 200,
          headers: { "content-length": String(Buffer.byteLength(body, "utf8")) },
        });
      }
      return new Response(JSON.stringify({ ok: true, streamed: "yes" }), { status: 200 });
    };
    const meteredFetch = meter.wrapFetch(rawFetch);

    // Sample 1
    meter.beginSample();
    const evalExpr = "document.querySelectorAll('*').length";
    const callFnDecl = "function() { return this.textContent; }";
    const r1 = await cdpSend("Runtime.evaluate", { expression: evalExpr });
    const r2 = await cdpSend("Runtime.callFunctionOn", { functionDeclaration: callFnDecl });
    const r3 = await cdpSend("DOM.getDocument", { depth: 1 });

    const req1Url = "http://127.0.0.1:9999/with-len";
    const req2Url = "http://127.0.0.1:9999/chunked";
    const req2Body = JSON.stringify({ sampleId: "s1" });
    const httpRes1 = await meteredFetch(req1Url);
    const httpRes2 = await meteredFetch(req2Url, { method: "POST", body: req2Body });
    // Verify wrapped fetch did not consume caller response body
    const res2Text = await httpRes2.text();
    const res1Text = await httpRes1.text();
    expect(JSON.parse(res1Text)).toEqual({ ok: true, id: 1 });
    expect(JSON.parse(res2Text)).toEqual({ ok: true, streamed: "yes" });

    const s1 = meter.endSample();
    const expectedCdpOut1 =
      Buffer.byteLength(JSON.stringify({ method: "Runtime.evaluate", params: { expression: evalExpr } })) +
      Buffer.byteLength(
        JSON.stringify({ method: "Runtime.callFunctionOn", params: { functionDeclaration: callFnDecl } }),
      ) +
      Buffer.byteLength(JSON.stringify({ method: "DOM.getDocument", params: { depth: 1 } }));
    const expectedCdpIn1 =
      Buffer.byteLength(JSON.stringify(r1)) +
      Buffer.byteLength(JSON.stringify(r2)) +
      Buffer.byteLength(JSON.stringify(r3));
    const expectedEval1 = Buffer.byteLength(evalExpr) + Buffer.byteLength(callFnDecl);
    const expectedHttpOut1 =
      Buffer.byteLength(req1Url) + Buffer.byteLength(req2Url) + Buffer.byteLength(req2Body);
    const expectedHttpIn1 = Buffer.byteLength(res1Text) + Buffer.byteLength(res2Text);

    expect(s1).toEqual({
      cdpCommands: 3,
      cdpBytesOut: expectedCdpOut1,
      cdpBytesIn: expectedCdpIn1,
      evalExpressionBytes: expectedEval1,
      httpRoundTrips: 2,
      httpBytesOut: expectedHttpOut1,
      httpBytesIn: expectedHttpIn1,
    });

    // Sample 2: must have zero leakage from Sample 1
    meter.beginSample();
    const initScript = "window.__ruler=1;";
    const r4 = await cdpSend("Page.addScriptToEvaluateOnNewDocument", { source: initScript });
    const req3Url = "http://127.0.0.1:9999/with-len";
    const httpRes3 = await meteredFetch(req3Url);
    const res3Text = await httpRes3.text();
    const s2 = meter.endSample();

    expect(s2).toEqual({
      cdpCommands: 1,
      cdpBytesOut: Buffer.byteLength(
        JSON.stringify({ method: "Page.addScriptToEvaluateOnNewDocument", params: { source: initScript } }),
      ),
      cdpBytesIn: Buffer.byteLength(JSON.stringify(r4)),
      evalExpressionBytes: Buffer.byteLength(initScript),
      httpRoundTrips: 1,
      httpBytesOut: Buffer.byteLength(req3Url),
      httpBytesIn: Buffer.byteLength(res3Text),
    });

    // Cumulative snapshot equals s1 + s2
    const total = meter.snapshot();
    expect(total.cdpCommands).toBe(s1.cdpCommands + s2.cdpCommands);
    expect(total.evalExpressionBytes).toBe(s1.evalExpressionBytes + s2.evalExpressionBytes);
    expect(total.httpRoundTrips).toBe(s1.httpRoundTrips + s2.httpRoundTrips);
    expect(total.httpBytesIn).toBe(s1.httpBytesIn + s2.httpBytesIn);

    // Calling endSample without beginSample throws
    expect(() => meter.endSample()).toThrow("beginSample");
  });
});

describe("calibration sentinel verification, outer-clock sampling, and tamper-evident receipts", () => {
  test("passes when all 4 calibration gates succeed", () => {
    const report = verifyCalibrationSentinels(makePassingProbes());
    expect(report.verdict).toBe("CALIBRATED");
    expect(report.claimable).toBe(true);
    expect(report.failureReasons).toEqual([]);
    expect(report.gates.aaNull.ok).toBe(true);
    expect(report.gates.delaySentinel.ok).toBe(true);
    expect(report.gates.allocSentinel.ok).toBe(true);
    expect(report.gates.orphanSentinel.ok).toBe(true);
    expect(report.gates.corruptionSentinel.ok).toBe(true);
  });

  test("marks campaign EXPLORATORY when A/A noise >= 3% or pairs < 6", () => {
    const noisy = verifyCalibrationSentinels(
      makePassingProbes({ aaNull: { medianCiHalfWidthPct: 3.1, pairs: 8 } }),
    );
    expect(noisy.verdict).toBe("EXPLORATORY");
    expect(noisy.claimable).toBe(false);
    expect(noisy.gates.aaNull.ok).toBe(false);

    const exactBoundary = verifyCalibrationSentinels(
      makePassingProbes({ aaNull: { medianCiHalfWidthPct: 3.0, pairs: 8 } }),
    );
    expect(exactBoundary.verdict).toBe("EXPLORATORY");

    const fewPairs = verifyCalibrationSentinels(
      makePassingProbes({ aaNull: { medianCiHalfWidthPct: 1.0, pairs: 4 } }),
    );
    expect(fewPairs.verdict).toBe("EXPLORATORY");
  });

  test("marks campaign INVALID when any sensitivity, orphan, or corruption sentinel fails", () => {
    const missedDelay = verifyCalibrationSentinels(
      makePassingProbes({ delaySentinel: { expectedDelayMs: 20, observedDeltaMs: 14.5 } }),
    );
    expect(missedDelay.verdict).toBe("INVALID");
    expect(missedDelay.gates.delaySentinel.ok).toBe(false);

    const missedAlloc = verifyCalibrationSentinels(
      makePassingProbes({
        allocSentinel: { expectedAllocBytes: ONE_GIB, observedDeltaBytes: ONE_GIB * 0.75 },
      }),
    );
    expect(missedAlloc.verdict).toBe("INVALID");
    expect(missedAlloc.gates.allocSentinel.ok).toBe(false);

    const missedOrphan = verifyCalibrationSentinels(makePassingProbes({ orphanSentinel: { clean: true } }));
    expect(missedOrphan.verdict).toBe("INVALID");
    expect(missedOrphan.gates.orphanSentinel.ok).toBe(false);

    const missedCorrupt = verifyCalibrationSentinels(
      makePassingProbes({
        corruptionSentinel: {
          corruptMode: true,
          verification: { ok: true, observedCount: 1, expectedCount: 1 },
        },
      }),
    );
    expect(missedCorrupt.verdict).toBe("INVALID");
    expect(missedCorrupt.gates.corruptionSentinel.ok).toBe(false);
  });

  test("builds tamper-evident receipt and verifies outer-clock sample against WriteLedger", async () => {
    const server = await startRulerFixtureServer({ runId: "receipt-run", f1SearchBaseLatencyMs: 5 });
    try {
      const meter = new WireMeter();
      const meteredFetch = meter.wrapFetch(fetch);

      const sample = await measureSampleWithOuterClock({
        sampleId: "outer-1",
        expectedWrites: 1,
        expectedTarget: "f1:commit",
        ledger: server.ledger,
        wireMeter: meter,
        action: async () => {
          const res = await meteredFetch(`${server.origin}/api/f1/commit`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sampleId: "outer-1", tenantId: "t1", target: "f1:commit" }),
          });
          return { value: await res.json(), innerPhasesMs: { commitPost: 0.1 } };
        },
      });
      expect(sample.ok).toBe(true);
      expect(sample.wire.httpRoundTrips).toBe(1);
      expect(sample.wire.httpBytesIn).toBeGreaterThan(0);
      expect(sample.outerMs).toBeGreaterThanOrEqual(0);

      // Run a real corrupt ledger check to feed calibration
      const corruptLedger = new WriteLedger({ runId: "corrupt-check", corruptMode: true });
      corruptLedger.record({ sampleId: "c1", target: "f1:commit" });
      const calibration = verifyCalibrationSentinels(
        makePassingProbes({
          corruptionSentinel: {
            corruptMode: corruptLedger.isCorruptMode(),
            verification: corruptLedger.verifySample("c1", 1, "f1:commit"),
          },
        }),
      );
      expect(calibration.verdict).toBe("CALIBRATED");

      const receipt = buildRulerReceipt({
        runId: "receipt-run",
        sutCommit: "abc1234",
        cacheState: "cold",
        fixtureHashes: server.fixtureHashes,
        rawNdjson: { content: `${JSON.stringify(sample)}\n` },
        cgroupSamples: { content: '{"ts":1,"memoryCurrentBytes":1048576}\n' },
        ledger: server.ledger,
        calibration,
      });

      expect(receipt.verdict).toBe("CALIBRATED");
      expect(receipt.fixtureManifest.manifestHash).toBe(server.manifestHash);
      expect(receipt.artifacts.rawNdjsonSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(receipt.artifacts.cgroupSamplesSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(receipt.artifacts.ledgerEntryCount).toBe(1);
      expect(verifyRulerReceiptHash(receipt)).toBe(true);

      // Tampering with verdict invalidates receipt hash
      const tampered = { ...receipt, verdict: "EXPLORATORY" as const };
      expect(verifyRulerReceiptHash(tampered)).toBe(false);

      // Generator saturation forces INVALID even when calibration passed
      const saturatedReceipt = buildRulerReceipt({
        runId: "receipt-saturated",
        cacheState: "warm",
        fixtureHashes: server.fixtureHashes,
        rawNdjson: { content: "{}\n" },
        cgroupSamples: { content: "{}\n" },
        calibration,
        campaignChecks: { generatorSaturated: true },
      });
      expect(saturatedReceipt.verdict).toBe("INVALID");
      expect(saturatedReceipt.invalidationReasons).toContain("generator_saturated");
    } finally {
      await server.close();
    }
  });
});
