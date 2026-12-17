// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import type { LocalFixtureServer } from "../../arch-suite/src/fixtures.ts";
import { r2, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { mib, sampleChromeTreeFootprint } from "./footprint.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface DensityStepPoint {
  readonly contexts: number;
  readonly processCount: number;
  readonly rendererCount: number;
  readonly summaryFootprintMiB: number;
  readonly footprintPerContextMiB: number;
  readonly summedRssMiB: number;
  readonly batchCreateLatency: LatencySummary;
  readonly probeLatency: LatencySummary;
  readonly probeErrors: number;
  readonly degraded: boolean;
  readonly degradeReason?: string;
}

export interface ContextDensityResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly steps: readonly DensityStepPoint[];
  readonly maxContextsAttempted: number;
  readonly firstDegradationAtContexts: number | null;
  readonly firstDegradationReason: string | null;
  readonly stoppedEarlyReason: string | null;
}

const TARGET_LADDER = [1, 5, 10, 20, 30, 40, 50, 60, 75, 90, 105] as const;

export async function runContextDensityBench(fixture: LocalFixtureServer): Promise<ContextDensityResult> {
  const loadAvgStart = loadavg().map(r2);
  const chrome = await launchRawChrome({ transport: "ws" });
  const steps: DensityStepPoint[] = [];
  let firstDegradationAtContexts: number | null = null;
  let firstDegradationReason: string | null = null;
  let stoppedEarlyReason: string | null = null;

  try {
    const wsUrl = chrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    const activeSessions: Array<{ contextId: string; sessionId: string }> = [];
    let baselineProbeP50 = 0;

    try {
      for (const targetCount of TARGET_LADDER) {
        const batchCreateMs: number[] = [];
        let createFailed: string | null = null;

        while (activeSessions.length < targetCount) {
          const idx = activeSessions.length + 1;
          const t0 = performance.now();
          try {
            const ctx = await cdp.send<{ browserContextId: string }>(
              "Target.createBrowserContext",
              undefined,
              undefined,
              15_000,
            );
            const target = await cdp.send<{ targetId: string }>(
              "Target.createTarget",
              {
                url: "about:blank",
                browserContextId: ctx.browserContextId,
              },
              undefined,
              15_000,
            );
            const attached = await cdp.send<{ sessionId: string }>(
              "Target.attachToTarget",
              { targetId: target.targetId, flatten: true },
              undefined,
              15_000,
            );
            await cdp.send("Page.enable", undefined, attached.sessionId, 15_000);
            const loaded = cdp.waitForEvent("Page.loadEventFired", attached.sessionId, 15_000);
            await cdp.send(
              "Page.navigate",
              { url: `${fixture.origin}/flow?sid=dens-${idx}&page=1` },
              attached.sessionId,
              15_000,
            );
            await loaded;
            batchCreateMs.push(performance.now() - t0);
            activeSessions.push({ contextId: ctx.browserContextId, sessionId: attached.sessionId });
          } catch (err) {
            createFailed = err instanceof Error ? err.message : String(err);
            break;
          }
        }

        await Bun.sleep(400);

        // Probe 60 round-trips distributed across active contexts (newest + oldest + round-robin)
        const probeMs: number[] = [];
        let probeErrors = 0;
        const probeCount = 60;
        for (let i = 0; i < probeCount && activeSessions.length > 0; i++) {
          const entry = activeSessions[(i * 7) % activeSessions.length];
          if (!entry) continue;
          const p0 = performance.now();
          try {
            await cdp.send(
              "Runtime.evaluate",
              {
                expression: "document.getElementById('heading')?.textContent?.length ?? 0",
                returnByValue: true,
              },
              entry.sessionId,
              10_000,
            );
            probeMs.push(performance.now() - p0);
          } catch {
            probeErrors += 1;
          }
        }

        const snap = sampleChromeTreeFootprint(chrome.pid);
        const batchCreateLatency = summarizeLatencies(batchCreateMs);
        const probeLatency = summarizeLatencies(probeMs);
        const liveContexts = activeSessions.length;

        if (steps.length === 0) {
          baselineProbeP50 = Math.max(probeLatency.p50Ms, 0.2);
        }

        // Degradation criteria:
        // 1. Any create/probe error
        // 2. Renderer process sharing forced (rendererCount < liveContexts, i.e. Chrome renderer cap hit)
        // 3. Probe p50 >= 5x baseline OR probe p99 >= 25ms OR batch create p50 >= 500ms
        const reasons: string[] = [];
        if (createFailed) reasons.push(`create_error: ${createFailed}`);
        if (probeErrors > 0) reasons.push(`probe_errors=${probeErrors}/${probeCount}`);
        if (liveContexts >= 10 && snap.byRole.renderer.count < liveContexts) {
          reasons.push(
            `renderer_cap_sharing(renderers=${snap.byRole.renderer.count} < contexts=${liveContexts})`,
          );
        }
        if (probeLatency.p50Ms >= baselineProbeP50 * 5 && probeLatency.p50Ms >= 2.0) {
          reasons.push(`probe_p50_5x(${probeLatency.p50Ms}ms vs base ${r2(baselineProbeP50)}ms)`);
        }
        if (probeLatency.p99Ms >= 25) {
          reasons.push(`probe_p99>=25ms(${probeLatency.p99Ms}ms)`);
        }
        if (batchCreateLatency.p50Ms >= 500) {
          reasons.push(`create_p50>=500ms(${batchCreateLatency.p50Ms}ms)`);
        }

        const degraded = reasons.length > 0;
        const degradeReason = reasons.join("; ");
        if (degraded && firstDegradationAtContexts === null) {
          firstDegradationAtContexts = liveContexts;
          firstDegradationReason = degradeReason;
        }

        steps.push({
          contexts: liveContexts,
          processCount: snap.processCount,
          rendererCount: snap.byRole.renderer.count,
          summaryFootprintMiB: mib(snap.summaryFootprintBytes),
          footprintPerContextMiB: liveContexts > 0 ? r2(mib(snap.summaryFootprintBytes) / liveContexts) : 0,
          summedRssMiB: mib(snap.summedRssBytes),
          batchCreateLatency,
          probeLatency,
          probeErrors,
          degraded,
          ...(degraded ? { degradeReason } : {}),
        });

        // Hard stop if browser died, create failed, or footprint exceeds 8 GiB safety cap on laptop
        if (createFailed) {
          stoppedEarlyReason = `Stopped at ${liveContexts} contexts: ${createFailed}`;
          break;
        }
        if (mib(snap.summaryFootprintBytes) > 8_192) {
          stoppedEarlyReason = `Stopped at ${liveContexts} contexts: footprint exceeded 8 GiB safety cap (${mib(snap.summaryFootprintBytes)} MiB)`;
          break;
        }
        if (probeErrors >= 5) {
          stoppedEarlyReason = `Stopped at ${liveContexts} contexts: ${probeErrors} probe errors`;
          break;
        }
      }
    } finally {
      await cdp.close();
    }
  } finally {
    await chrome.close();
  }

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "Single raw Chrome process (`--headless=new --use-mock-keychain`, temp HOME). Ladder of isolated `Target.createBrowserContext` + page loaded on local `/flow` fixture. At each step: batch create latency, 60 distributed `Runtime.evaluate` probes, renderer process count, and deduplicated `footprint` Summary Footprint.",
    steps,
    maxContextsAttempted: steps[steps.length - 1]?.contexts ?? 0,
    firstDegradationAtContexts,
    firstDegradationReason,
    stoppedEarlyReason,
  };
}
