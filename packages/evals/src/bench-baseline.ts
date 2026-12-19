// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { debuglog } from "node:util";
import type { RenderProfile } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/engine";
import {
  captureGoldenRealChrome,
  type InPageSignals,
  type OracleCapture,
  type OracleComparison,
  startOracleServer,
} from "@belljar/oracle";
import { createBrowser } from "@belljar/sdk";
import { requireSnapshotRef } from "./bench-ops.ts";
import type { PostRuntimeOracleSummary } from "./bench-oracle.ts";
import { summarizeRuntimeCheck } from "./bench-oracle.ts";
import type { StockBaselineComparison } from "./bench-results.ts";
import { startEvalFixtureCluster } from "./fixtures.ts";

async function resolveGoldenReference(
  server: Awaited<ReturnType<typeof startOracleServer>>,
  referenceCapture?: OracleCapture,
): Promise<OracleCapture> {
  if (referenceCapture && !referenceCapture.documentRequest?.tlsClientHello?.extensions.includes("0029")) {
    return referenceCapture;
  }
  let golden = await captureGoldenRealChrome(server, { mode: "headless-new" });
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!golden.documentRequest?.tlsClientHello?.extensions.includes("0029")) break;
    golden = await captureGoldenRealChrome(server, { mode: "headless-new" });
  }
  return golden;
}

export async function runPostRuntimeOracleCheck(referenceCapture?: OracleCapture): Promise<{
  comparison: OracleComparison;
  summary: PostRuntimeOracleSummary;
  leakedPids: number[];
}> {
  const server = await startOracleServer();
  const cluster = await startEvalFixtureCluster();
  const { browser, renderProfile } = createOracleBrowser(server.pin);
  const seenPids = new Set<number>();

  let golden: OracleCapture;
  let candidate: OracleCapture;
  let snapshotMs = 0;
  let batchMs = 0;
  let snapshotExecuted = false;
  let batchRunExecuted = false;
  let freshPostActionCaptureVerified = false;

  try {
    golden = await resolveGoldenReference(server, referenceCapture);

    await browser.warmup(1, renderProfile);
    server.reset();
    const started = performance.now();
    const session = await browser.open({
      principalId: "oracle-post-runtime",
      renderProfile,
      egressPolicy: {
        allowLoopbackOrigins: [server.origin, cluster.primaryOrigin],
        spkiPins: [server.pin],
      },
    });

    try {
      await session.goto(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
      const preSnap = await session.snapshot();
      snapshotMs = preSnap.snapshotMs;
      const searchRef = requireSnapshotRef(preSnap.nodes, (n) => n.name === "Search", "Search");
      const applyRef = requireSnapshotRef(preSnap.nodes, (n) => n.name === "Apply Filter", "Apply Filter");
      const preBatch = await session.run([
        { op: "fill", target: searchRef, value: "oracle-check" },
        { op: "click", target: applyRef },
        { op: "extract", selector: "#bench-output" },
      ]);
      batchMs = preBatch.totalMs;
      const preExtracted = typeof preBatch.extracted?.step_2 === "string" ? preBatch.extracted.step_2 : "";
      const preBatchOk =
        preBatch.ok &&
        preBatch.outcome === "ok" &&
        preBatch.steps.length === 3 &&
        preBatch.steps.every((s) => s.ok && s.effect === "confirmed") &&
        preExtracted.includes("applied:1:oracle-check:");

      server.reset();
      await session.goto(`${server.origin}/`, { waitUntil: "load" });
      await server.waitForReport(10_000);

      const oracleSnap = await session.snapshot();
      snapshotExecuted = preSnap.nodeCount > 0 && oracleSnap.nodeCount > 0;
      const rerunRef = requireSnapshotRef(
        oracleSnap.nodes,
        (n) => n.name === "Re-run Oracle Probe",
        "Re-run Oracle Probe",
      );

      // Reset report & /echo capture slots while keeping initial document TLS/headers so
      // post-action capture MUST come from a brand-new probe run on the same document.
      server.resetReport();
      const postBatch = await session.run(
        [
          {
            op: "click",
            target: rerunRef,
            expect: { request: { method: "POST", path: "/report", status: 200 }, textContains: "run:2" },
          },
          { op: "waitFor", text: "run:2", timeoutMs: 10_000 },
          { op: "extract", selector: "#oracle-run-seq" },
        ],
        { settleMaxMs: 10_000 },
      );
      const postBatchOk =
        postBatch.ok &&
        postBatch.outcome === "ok" &&
        postBatch.steps.length === 3 &&
        postBatch.steps.every((s) => s.ok && s.effect === "confirmed") &&
        postBatch.extracted?.step_2 === "run:2";

      const freshPostedReport = await server.waitForReport(10_000);
      const isolatedEval = await session.act({
        op: "eval",
        fn: '({ seq: document.querySelector("#oracle-run-seq")?.textContent ?? "", json: document.querySelector("#oracle-result")?.textContent ?? null })',
      });
      const isolatedPayload = isolatedEval.value as { seq?: string; json?: string | null } | undefined;
      const isolatedJson =
        isolatedPayload?.seq === "run:2" && typeof isolatedPayload.json === "string"
          ? isolatedPayload.json
          : null;
      const { documentRequest, fetchRequest } = server.captured();
      freshPostActionCaptureVerified = Boolean(isolatedJson && fetchRequest && freshPostedReport);
      batchRunExecuted = preBatchOk && postBatchOk && freshPostActionCaptureVerified;
      if (!isolatedJson) {
        throw new Error(
          `Post-action oracle isolated read did not observe fresh run:2 capture (seq=${String(isolatedPayload?.seq ?? "")})`,
        );
      }
      const parsedInPage = JSON.parse(isolatedJson) as InPageSignals;

      candidate = {
        profile: "belljar-runtime",
        engine: "belljar-quiet-cdp",
        executablePath: browser.engineInfo?.executablePath ?? "",
        browserVersion: session.readiness.engineVersion,
        durationMs: Math.round(performance.now() - started),
        documentRequest,
        fetchRequest,
        inPage: parsedInPage,
        metrics: {
          snapshotMs,
          oracleSnapshotMs: oracleSnap.snapshotMs,
          batchMs,
          postBatchMs: postBatch.totalMs,
          freshPostActionCaptureVerified,
        },
      };
    } finally {
      const ret = await session.close("completed");
      if (ret.reapedPid) seenPids.add(ret.reapedPid);
    }
  } finally {
    await browser.close();
    await cluster.close();
    await server.close();
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  const leakedPids = [...seenPids, ...browser.liveTrackedPids].filter((pid) => isProcessAlive(pid));
  return summarizeRuntimeCheck(
    golden,
    candidate,
    snapshotExecuted,
    batchRunExecuted,
    snapshotMs,
    batchMs,
    leakedPids,
  );
}

export function loadStockBaseline(
  baselinePath: string | undefined,
  current: {
    browserVersion: string;
    warmReadyP50Ms: number;
    warmAcquireToNavP50Ms: number;
    oracleDiffsAfterRuntime: number;
    oracleHighDiffsAfterRuntime: number;
  },
): StockBaselineComparison {
  const base: StockBaselineComparison = {
    ...(baselinePath ? { baselinePath } : {}),
    available: false,
    belljarBrowser: {
      ...current,
      serviceWorkerNative: true,
    },
  };

  if (!baselinePath || !existsSync(baselinePath)) return base;

  try {
    const raw = JSON.parse(readFileSync(baselinePath, "utf8")) as {
      captures?: Array<{
        profile: string;
        browserVersion: string;
        durationMs: number;
        inPage?: { capabilities?: { serviceWorkerRegisterNative?: boolean | null } };
      }>;
      comparisons?: Array<{
        candidateProfile: string;
        summary: { diffs: number; bySeverity: { high: number } };
      }>;
    };

    const findProfile = (name: string) => {
      const cap = raw.captures?.find((c) => c.profile === name);
      const cmp = raw.comparisons?.find((c) => c.candidateProfile === name);
      if (!cap || !cmp) return undefined;
      return {
        profile: cap.profile,
        browserVersion: cap.browserVersion,
        durationMs: cap.durationMs,
        oracleDiffs: cmp.summary.diffs,
        oracleHighDiffs: cmp.summary.bySeverity.high,
        serviceWorkerNative: cap.inPage?.capabilities?.serviceWorkerRegisterNative ?? null,
      };
    };

    const belljarStock = findProfile("stock-belljar");
    const belljarCdpStock = findProfile("belljar-cdp-stock");
    base.available = Boolean(belljarStock || belljarCdpStock);
    if (belljarStock) {
      base.belljarStock = belljarStock;
      if (current.warmAcquireToNavP50Ms > 0) {
        base.belljarBrowser.speedupVsStockNavFactor = Number(
          (belljarStock.durationMs / current.warmAcquireToNavP50Ms).toFixed(2),
        );
      }
    }
    if (belljarCdpStock) {
      base.belljarCdpStock = belljarCdpStock;
    }
  } catch {
    // ignore malformed baseline file

    debuglog("belljar")("bench-baseline: Could not read stock baseline");
  }

  return base;
}

function createOracleBrowser(pin: string) {
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };
  const browser = createBrowser({
    warmPoolSize: 1,
    maxConcurrent: 2,
    defaultRenderProfile: renderProfile,
    defaultSpkiPins: [pin],
  });
  return { browser, renderProfile };
}
