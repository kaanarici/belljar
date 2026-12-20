// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LocalFixtureServer } from "../../arch-suite/src/fixtures.ts";
import { quantileSorted, r2 } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import {
  listProcessTree,
  mib,
  sampleChromeTreeFootprint,
  sampleVmmapSummary,
  type TreeFootprintSnapshot,
} from "./footprint.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface DistributionSummary {
  readonly n: number;
  readonly min: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
  readonly mean: number;
}

export function summarizeNumbers(values: readonly number[]): DistributionSummary {
  const clean = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) return { n: 0, min: 0, p50: 0, p99: 0, max: 0, mean: 0 };
  let sum = 0;
  for (const x of clean) sum += x;
  return {
    n,
    min: r2(clean[0] ?? 0),
    p50: r2(quantileSorted(clean, 0.5)),
    p99: r2(quantileSorted(clean, 0.99)),
    max: r2(clean[n - 1] ?? 0),
    mean: r2(sum / n),
  };
}

export interface MemoryFloorResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly bareBrowserDefault: {
    readonly n: number;
    readonly summaryFootprintMiB: DistributionSummary;
    readonly summedPhysFootprintMiB: DistributionSummary;
    readonly summedRssMiB: DistributionSummary;
    readonly rssOvercountRatio: number;
    readonly roleBreakdownP50MiB: Record<string, { count: number; footprintMiB: number }>;
    readonly vmmapBrowserCrossCheckMiB: number | null;
    readonly vmmapRendererCrossCheckMiB: number | null;
  };
  readonly bareBrowserDisableGpu: {
    readonly n: number;
    readonly summaryFootprintMiB: DistributionSummary;
    readonly summedRssMiB: DistributionSummary;
    readonly roleBreakdownP50MiB: Record<string, { count: number; footprintMiB: number }>;
  };
  readonly perBrowserContext: {
    readonly blank: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
    readonly flowPage: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
    readonly heavyExtractPage: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
  };
  readonly perTabSameContext: {
    readonly blank: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
    readonly flowSameOrigin: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
    readonly flowDistinctOrigin: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
    readonly heavyExtractSameOrigin: {
      readonly n: number;
      readonly deltaFootprintMiB: DistributionSummary;
      readonly deltaRenderersMean: number;
    };
  };
}

function roleBreakdownFromSnaps(
  snaps: readonly TreeFootprintSnapshot[],
): Record<string, { count: number; footprintMiB: number }> {
  const roles = ["browser", "gpu", "network", "utility", "renderer", "other"] as const;
  const out: Record<string, { count: number; footprintMiB: number }> = {};
  for (const role of roles) {
    const fps = snaps.map((s) => mib(s.byRole[role].physFootprintBytes)).sort((a, b) => a - b);
    const cnts = snaps.map((s) => s.byRole[role].count).sort((a, b) => a - b);
    out[role] = {
      count: quantileSorted(cnts, 0.5),
      footprintMiB: r2(quantileSorted(fps, 0.5)),
    };
  }
  return out;
}

async function navigateAndSettle(cdp: MultiSessionWsCdp, sessionId: string, url: string): Promise<void> {
  await cdp.send("Page.enable", undefined, sessionId);
  const loaded = cdp.waitForEvent("Page.loadEventFired", sessionId, 15_000);
  await cdp.send("Page.navigate", { url }, sessionId);
  await loaded;
  // Wait for compositor/layout/GC settling before measuring footprint
  await cdp.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId);
  await Bun.sleep(250);
}

async function measureContextDeltas(
  urlFactory: (i: number) => string,
  steps: number,
): Promise<{ deltasMiB: number[]; rendererDeltas: number[] }> {
  const chrome = await launchRawChrome({ transport: "ws" });
  try {
    const wsUrl = chrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    try {
      await Bun.sleep(600);
      let prev = sampleChromeTreeFootprint(chrome.pid);
      const deltasMiB: number[] = [];
      const rendererDeltas: number[] = [];

      for (let i = 1; i <= steps; i++) {
        const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const attach = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
        const url = urlFactory(i);
        if (url !== "about:blank") {
          await navigateAndSettle(cdp, attach.sessionId, url);
        } else {
          await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attach.sessionId);
          await Bun.sleep(250);
        }
        const cur = sampleChromeTreeFootprint(chrome.pid);
        deltasMiB.push(mib(cur.summaryFootprintBytes - prev.summaryFootprintBytes));
        rendererDeltas.push(cur.byRole.renderer.count - prev.byRole.renderer.count);
        prev = cur;
      }

      return { deltasMiB, rendererDeltas };
    } finally {
      await cdp.close();
    }
  } finally {
    await chrome.close();
  }
}

async function measureTabDeltas(
  urlFactory: (i: number) => string,
  steps: number,
): Promise<{ deltasMiB: number[]; rendererDeltas: number[] }> {
  const chrome = await launchRawChrome({ transport: "ws" });
  try {
    const wsUrl = chrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    try {
      await Bun.sleep(600);
      // Warm one tab first so we measure incremental tab cost, not first-renderer startup.
      const seedTarget = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      const seedAttach = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: seedTarget.targetId,
        flatten: true,
      });
      const seedUrl = urlFactory(0);
      if (seedUrl !== "about:blank") {
        await navigateAndSettle(cdp, seedAttach.sessionId, seedUrl);
      } else {
        await Bun.sleep(250);
      }

      let prev = sampleChromeTreeFootprint(chrome.pid);
      const deltasMiB: number[] = [];
      const rendererDeltas: number[] = [];

      for (let i = 1; i <= steps; i++) {
        const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        });
        const attach = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
        const url = urlFactory(i);
        if (url !== "about:blank") {
          await navigateAndSettle(cdp, attach.sessionId, url);
        } else {
          await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, attach.sessionId);
          await Bun.sleep(250);
        }
        const cur = sampleChromeTreeFootprint(chrome.pid);
        deltasMiB.push(mib(cur.summaryFootprintBytes - prev.summaryFootprintBytes));
        rendererDeltas.push(cur.byRole.renderer.count - prev.byRole.renderer.count);
        prev = cur;
      }

      return { deltasMiB, rendererDeltas };
    } finally {
      await cdp.close();
    }
  } finally {
    await chrome.close();
  }
}

export async function runMemoryFloorBench(fixture: LocalFixtureServer): Promise<MemoryFloorResult> {
  const loadAvgStart = loadavg().map(r2);

  // 1. Bare browser process (default headless=new, n=5)
  const defaultSnaps: TreeFootprintSnapshot[] = [];
  let vmmapBrowserMiB: number | null = null;
  let vmmapRendererMiB: number | null = null;
  for (let i = 0; i < 5; i++) {
    const chrome = await launchRawChrome({ transport: "ws" });
    try {
      await Bun.sleep(900);
      const snap = sampleChromeTreeFootprint(chrome.pid);
      defaultSnaps.push(snap);
      if (i === 0) {
        const procs = listProcessTree(chrome.pid);
        const brVm = sampleVmmapSummary(chrome.pid);
        if (brVm) vmmapBrowserMiB = mib(brVm.physicalFootprintBytes);
        const firstRenderer = procs.find((p) => p.role === "renderer");
        if (firstRenderer) {
          const rVm = sampleVmmapSummary(firstRenderer.pid);
          if (rVm) vmmapRendererMiB = mib(rVm.physicalFootprintBytes);
        }
      }
    } finally {
      await chrome.close();
    }
  }

  // 2. Bare browser process (--disable-gpu, n=5)
  const noGpuSnaps: TreeFootprintSnapshot[] = [];
  for (let i = 0; i < 5; i++) {
    const chrome = await launchRawChrome({ transport: "ws", disableGpu: true });
    try {
      await Bun.sleep(900);
      noGpuSnaps.push(sampleChromeTreeFootprint(chrome.pid));
    } finally {
      await chrome.close();
    }
  }

  // 3. Per BrowserContext deltas (10 steps each, 1 context + 1 tab per step)
  const ctxBlank = await measureContextDeltas(() => "about:blank", 10);
  const ctxFlow = await measureContextDeltas((i) => `${fixture.origin}/flow?sid=ctx-${i}&page=1`, 10);
  const ctxHeavy = await measureContextDeltas(() => `${fixture.origin}/extract`, 8);

  // 4. Per tab (same BrowserContext) deltas (10 steps each)
  const tabBlank = await measureTabDeltas(() => "about:blank", 10);
  const tabFlowSame = await measureTabDeltas((i) => `${fixture.origin}/flow?sid=tab-${i}&page=1`, 10);
  // Alternate between 127.0.0.1 and localhost (and data: origins) to trigger distinct site instances
  // Using distinct localhost subdomains (`s1.localhost`, `s2.localhost`, ...) which resolve to 127.0.0.1 on macOS/Chrome!
  const tabFlowDistinct = await measureTabDeltas(
    (i) => `http://s${i}.localhost:${fixture.port}/flow?sid=dtab-${i}&page=1`,
    10,
  );
  const tabHeavySame = await measureTabDeltas(() => `${fixture.origin}/extract`, 8);

  const defSummary = summarizeNumbers(defaultSnaps.map((s) => mib(s.summaryFootprintBytes)));
  const defSummedPhys = summarizeNumbers(defaultSnaps.map((s) => mib(s.summedPhysFootprintBytes)));
  const defRss = summarizeNumbers(defaultSnaps.map((s) => mib(s.summedRssBytes)));
  const meanOf = (arr: readonly number[]) =>
    arr.length === 0 ? 0 : r2(arr.reduce((a, b) => a + b, 0) / arr.length);

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "macOS `footprint -f bytes --noCategories` across all PIDs in each Chrome process tree (Summary Footprint deduplicates shared physical memory); cross-checked with `vmmap -summary` on browser and renderer PIDs; `--use-mock-keychain` and fresh temp HOME per launch.",
    bareBrowserDefault: {
      n: defaultSnaps.length,
      summaryFootprintMiB: defSummary,
      summedPhysFootprintMiB: defSummedPhys,
      summedRssMiB: defRss,
      rssOvercountRatio: defSummary.p50 > 0 ? r2(defRss.p50 / defSummary.p50) : 0,
      roleBreakdownP50MiB: roleBreakdownFromSnaps(defaultSnaps),
      vmmapBrowserCrossCheckMiB: vmmapBrowserMiB,
      vmmapRendererCrossCheckMiB: vmmapRendererMiB,
    },
    bareBrowserDisableGpu: {
      n: noGpuSnaps.length,
      summaryFootprintMiB: summarizeNumbers(noGpuSnaps.map((s) => mib(s.summaryFootprintBytes))),
      summedRssMiB: summarizeNumbers(noGpuSnaps.map((s) => mib(s.summedRssBytes))),
      roleBreakdownP50MiB: roleBreakdownFromSnaps(noGpuSnaps),
    },
    perBrowserContext: {
      blank: {
        n: ctxBlank.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(ctxBlank.deltasMiB),
        deltaRenderersMean: meanOf(ctxBlank.rendererDeltas),
      },
      flowPage: {
        n: ctxFlow.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(ctxFlow.deltasMiB),
        deltaRenderersMean: meanOf(ctxFlow.rendererDeltas),
      },
      heavyExtractPage: {
        n: ctxHeavy.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(ctxHeavy.deltasMiB),
        deltaRenderersMean: meanOf(ctxHeavy.rendererDeltas),
      },
    },
    perTabSameContext: {
      blank: {
        n: tabBlank.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(tabBlank.deltasMiB),
        deltaRenderersMean: meanOf(tabBlank.rendererDeltas),
      },
      flowSameOrigin: {
        n: tabFlowSame.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(tabFlowSame.deltasMiB),
        deltaRenderersMean: meanOf(tabFlowSame.rendererDeltas),
      },
      flowDistinctOrigin: {
        n: tabFlowDistinct.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(tabFlowDistinct.deltasMiB),
        deltaRenderersMean: meanOf(tabFlowDistinct.rendererDeltas),
      },
      heavyExtractSameOrigin: {
        n: tabHeavySame.deltasMiB.length,
        deltaFootprintMiB: summarizeNumbers(tabHeavySame.deltasMiB),
        deltaRenderersMean: meanOf(tabHeavySame.rendererDeltas),
      },
    },
  };
}
