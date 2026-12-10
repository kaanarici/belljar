// SPDX-License-Identifier: Apache-2.0
import type { RenderProfile } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { diffOracleCaptures, type OracleReport } from "./diff.ts";
import { captureGoldenRealChrome, type GoldenMode } from "./golden.ts";
import { type InPageSignals, type OracleCapture, type OracleServer, startOracleServer } from "./server.ts";

export async function captureEngineCandidate(server: OracleServer): Promise<OracleCapture> {
  server.reset();
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  const provider = new LocalLeaseProvider({
    warmPoolSize: 1,
    maxConcurrent: 2,
    defaultRenderProfile: renderProfile,
    defaultSpkiPins: [server.pin],
  });

  try {
    await provider.warmup(renderProfile, 1, [server.pin]);

    const started = performance.now();
    const deadlineMs = Date.now() + 15_000;
    const acquired = await provider.acquire(
      {
        principalId: "oracle-candidate",
        engineDigest: provider.engineInfo.digest,
        renderProfile,
        egressPolicy: {
          allowLoopbackOrigins: [server.origin],
          spkiPins: [server.pin],
        },
        deadlineMs,
      },
      "oracle-req-1",
      deadlineMs,
    );
    if (!acquired.ok) {
      throw new Error(`Engine acquire failed: ${acquired.reason}`);
    }

    const { lease, receipt } = await provider.ready(acquired);
    const control = await provider.openControl(lease, "interact");
    const nav = await control.navigate(`${server.origin}/`, { waitUntil: "load", timeoutMs: 10_000 });
    if (nav.receipt.outcome !== "ok") {
      throw new Error(`Engine navigate failed: ${nav.receipt.outcome} (${nav.receipt.detail ?? ""})`);
    }

    // Read oracle result via isolated world DOM lookup (zero main-world Runtime.enable!).
    const inPage = await server.waitForReport(10_000);
    const domStatus = await control.queryText("#status");
    const isolatedJson = await control.evaluateIsolated<string | null>(
      'document.querySelector("#oracle-result")?.textContent ?? null',
    );
    const parsedIsolated = isolatedJson ? (JSON.parse(isolatedJson) as InPageSignals) : inPage;

    const { documentRequest, fetchRequest } = server.captured();
    const trace = control.flightTrace();
    const retired = await provider.end(lease.leaseId, lease.generation, "completed");

    return {
      profile: "belljar-engine",
      engine: "belljar-engine-quiet-cdp",
      executablePath: provider.engineInfo.executablePath,
      browserVersion: receipt.engineVersion,
      durationMs: Math.round(performance.now() - started),
      documentRequest,
      fetchRequest,
      inPage: parsedIsolated,
      metrics: {
        bootMode: receipt.bootMode,
        isolationClass: receipt.isolationClass,
        readyPhasesMs: receipt.phases,
        firstNavMs: nav.navMs,
        domStatus,
        bytesByResourceType: trace.bytesByResourceType,
        reapedPid: retired.reapedPid,
      },
    };
  } finally {
    await provider.close();
  }
}

export async function runOracleSuite(options: { goldenMode?: GoldenMode } = {}): Promise<OracleReport> {
  const server = await startOracleServer();
  const captures: OracleCapture[] = [];
  try {
    captures.push(await captureGoldenRealChrome(server, { mode: options.goldenMode ?? "headless-new" }));
    captures.push(await captureEngineCandidate(server));
  } finally {
    await server.close();
  }

  const reference = captures[0];
  if (!reference) {
    throw new Error("Oracle suite failed to collect reference capture");
  }
  const comparisons = captures.slice(1).map((candidate) => diffOracleCaptures(reference, candidate));

  return {
    generatedAt: new Date().toISOString(),
    hostPlatform: process.platform,
    hostArch: process.arch,
    captures,
    comparisons,
  };
}
