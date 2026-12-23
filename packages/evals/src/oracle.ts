// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {
  captureGoldenRealChrome,
  diffOracleCaptures,
  type GoldenMode,
  type OracleReport,
  startOracleServer,
} from "@belljar/oracle";
import { createBrowser } from "@belljar/sdk";
import { startEvalSites } from "./fixtures.ts";
import { closeAndFindLeaks } from "./torture.ts";

/** Compares stock Chrome's first visit with a session that has already read, filled and clicked pages. */
export async function runOracle(goldenMode?: GoldenMode): Promise<OracleReport & { leakedPids: number[] }> {
  const [server, sites] = await Promise.all([startOracleServer(), startEvalSites()]);
  const browser = createBrowser({
    endpoint: "",
    defaultRenderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
    defaultSpkiPins: [server.pin],
  });
  let pids: number[] = [];
  try {
    const golden = await captureGoldenRealChrome(server, goldenMode);
    server.reset();
    const started = performance.now();
    const session = await browser.open({
      egressPolicy: { allowLoopbackOrigins: [server.origin, sites.origin], spkiPins: [server.pin] },
    });
    pids = browser.liveTrackedPids;
    await session.goto(`${sites.origin}/bench`);
    const form = await session.snapshot();
    const search = form.find({ name: "Search" });
    const apply = form.find({ name: "Apply Filter" });
    assert(search && apply);
    const filled = await session.run([
      { op: "fill", target: search, value: "oracle-check" },
      { op: "click", target: apply },
      { op: "waitFor", text: "applied:1:oracle-check:" },
    ]);
    assert(filled.ok, filled.detail);

    await session.goto(`${server.origin}/`);
    await server.waitForReport();
    // Probe again after the page itself has been read and acted on: nothing may have been left behind.
    const rerun = (await session.snapshot()).find({ name: "Re-run Oracle Probe" });
    assert(rerun);
    server.resetReport();
    const reported = { request: { method: "POST", path: "/report", status: 200 }, textContains: "run:2" };
    const probed = await session.run([{ op: "click", target: rerun, expect: reported }], {
      settleMaxMs: 10_000,
    });
    assert(probed.ok, probed.detail);
    const inPage = await server.waitForReport();
    const candidate = {
      profile: "belljar",
      engine: "belljar-quiet-cdp",
      executablePath: browser.engineInfo?.executablePath ?? "",
      browserVersion: session.readiness.engineVersion,
      durationMs: Math.round(performance.now() - started),
      ...server.captured(),
      inPage,
    };
    return {
      generatedAt: new Date().toISOString(),
      hostPlatform: process.platform,
      hostArch: process.arch,
      captures: [golden, candidate],
      comparisons: [diffOracleCaptures(golden, candidate)],
      leakedPids: await closeAndFindLeaks(browser, new Set(pids)),
    };
  } finally {
    await browser.close();
    await server.close();
    sites.close();
  }
}
