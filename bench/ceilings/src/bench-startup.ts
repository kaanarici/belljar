// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import type { LocalFixtureServer } from "../../arch-suite/src/fixtures.ts";
import { r2, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface StartupBenchResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly coldLaunchWs: {
    readonly n: number;
    readonly spawnToCdpReady: LatencySummary;
    readonly cdpReadyToPageEval: LatencySummary;
    readonly totalColdReady: LatencySummary;
  };
  readonly coldLaunchPipeJson: {
    readonly n: number;
    readonly spawnToPipeReady: LatencySummary;
  };
  readonly warmContextCreate: {
    readonly n: number;
    readonly createContext: LatencySummary;
    readonly createTargetAndAttach: LatencySummary;
    readonly navigateAndEval: LatencySummary;
    readonly totalWarmContextReady: LatencySummary;
    readonly disposeContext: LatencySummary;
  };
  readonly warmTabCreateSameContext: {
    readonly n: number;
    readonly createTargetAndAttach: LatencySummary;
    readonly navigateAndEval: LatencySummary;
    readonly totalWarmTabReady: LatencySummary;
    readonly closeTarget: LatencySummary;
  };
  readonly speedupWarmContextVsColdP50: number;
  readonly speedupWarmTabVsColdP50: number;
}

export async function runStartupBench(fixture: LocalFixtureServer): Promise<StartupBenchResult> {
  const loadAvgStart = loadavg().map(r2);

  // 1. Cold launch (WS, n=20)
  const coldSpawnToCdp: number[] = [];
  const coldCdpToPage: number[] = [];
  const coldTotal: number[] = [];

  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const chrome = await launchRawChrome({ transport: "ws" });
    try {
      const tCdp = performance.now();
      const wsUrl = chrome.wsUrl;
      if (!wsUrl) throw new Error("Missing WS URL");
      const cdp = await MultiSessionWsCdp.connect(wsUrl);
      try {
        const targets = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
          "Target.getTargets",
        );
        let pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
        if (!pageId) {
          const created = await cdp.send<{ targetId: string }>("Target.createTarget", {
            url: "about:blank",
          });
          pageId = created.targetId;
        }
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: pageId,
          flatten: true,
        });
        await cdp.send("Page.enable", undefined, attached.sessionId);
        const loaded = cdp.waitForEvent("Page.loadEventFired", attached.sessionId, 15_000);
        await cdp.send(
          "Page.navigate",
          { url: `${fixture.origin}/flow?sid=cold-${i}&page=1` },
          attached.sessionId,
        );
        await loaded;
        await cdp.send(
          "Runtime.evaluate",
          { expression: "document.title", returnByValue: true },
          attached.sessionId,
        );
        const tDone = performance.now();
        coldSpawnToCdp.push(tCdp - t0);
        coldCdpToPage.push(tDone - tCdp);
        coldTotal.push(tDone - t0);
      } finally {
        await cdp.close();
      }
    } finally {
      await chrome.close();
    }
  }

  // 2. Cold launch (Pipe JSON, n=15) for spawn->CDP comparison without WS stderr scan
  const coldPipeReady: number[] = [];
  for (let i = 0; i < 15; i++) {
    const chrome = await launchRawChrome({ transport: "pipe-json" });
    try {
      coldPipeReady.push(chrome.readyMs);
    } finally {
      await chrome.close();
    }
  }

  // 3. Warm BrowserContext create + navigate + dispose (n=100) and Warm Tab create (n=100)
  const warmCtxCreate: number[] = [];
  const warmCtxTargetAttach: number[] = [];
  const warmCtxNavEval: number[] = [];
  const warmCtxTotal: number[] = [];
  const warmCtxDispose: number[] = [];

  const warmTabTargetAttach: number[] = [];
  const warmTabNavEval: number[] = [];
  const warmTabTotal: number[] = [];
  const warmTabClose: number[] = [];

  const warmChrome = await launchRawChrome({ transport: "ws" });
  try {
    const wsUrl = warmChrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    try {
      // Warmup 5 cycles
      for (let w = 0; w < 5; w++) {
        const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        const t = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const a = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: t.targetId,
          flatten: true,
        });
        await cdp.send("Page.enable", undefined, a.sessionId);
        const ev = cdp.waitForEvent("Page.loadEventFired", a.sessionId);
        await cdp.send("Page.navigate", { url: `${fixture.origin}/flow?sid=w-${w}&page=1` }, a.sessionId);
        await ev;
        await cdp.send("Target.disposeBrowserContext", { browserContextId: ctx.browserContextId });
      }

      for (let i = 0; i < 100; i++) {
        const t0 = performance.now();
        const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
        const t1 = performance.now();
        const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: ctx.browserContextId,
        });
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
        const t2 = performance.now();
        await cdp.send("Page.enable", undefined, attached.sessionId);
        const loaded = cdp.waitForEvent("Page.loadEventFired", attached.sessionId, 15_000);
        await cdp.send(
          "Page.navigate",
          { url: `${fixture.origin}/flow?sid=wctx-${i}&page=1` },
          attached.sessionId,
        );
        await loaded;
        await cdp.send(
          "Runtime.evaluate",
          { expression: "document.title", returnByValue: true },
          attached.sessionId,
        );
        const t3 = performance.now();
        await cdp.send("Target.disposeBrowserContext", { browserContextId: ctx.browserContextId });
        const t4 = performance.now();

        warmCtxCreate.push(t1 - t0);
        warmCtxTargetAttach.push(t2 - t1);
        warmCtxNavEval.push(t3 - t2);
        warmCtxTotal.push(t3 - t0);
        warmCtxDispose.push(t4 - t3);
      }

      // Warm tab create inside one shared BrowserContext (n=100)
      const sharedCtx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
      // Anchor tab to keep the context & renderer warm
      const anchor = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: `${fixture.origin}/flow?sid=anchor&page=1`,
        browserContextId: sharedCtx.browserContextId,
      });
      await Bun.sleep(200);

      for (let i = 0; i < 100; i++) {
        const t0 = performance.now();
        const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: sharedCtx.browserContextId,
        });
        const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
        const t1 = performance.now();
        await cdp.send("Page.enable", undefined, attached.sessionId);
        const loaded = cdp.waitForEvent("Page.loadEventFired", attached.sessionId, 15_000);
        await cdp.send(
          "Page.navigate",
          { url: `${fixture.origin}/flow?sid=wtab-${i}&page=1` },
          attached.sessionId,
        );
        await loaded;
        await cdp.send(
          "Runtime.evaluate",
          { expression: "document.title", returnByValue: true },
          attached.sessionId,
        );
        const t2 = performance.now();
        await cdp.send("Target.closeTarget", { targetId: target.targetId });
        const t3 = performance.now();

        warmTabTargetAttach.push(t1 - t0);
        warmTabNavEval.push(t2 - t1);
        warmTabTotal.push(t2 - t0);
        warmTabClose.push(t3 - t2);
      }
      await cdp.send("Target.closeTarget", { targetId: anchor.targetId });
      await cdp.send("Target.disposeBrowserContext", { browserContextId: sharedCtx.browserContextId });
    } finally {
      await cdp.close();
    }
  } finally {
    await warmChrome.close();
  }

  const coldTotalSummary = summarizeLatencies(coldTotal);
  const warmCtxTotalSummary = summarizeLatencies(warmCtxTotal);
  const warmTabTotalSummary = summarizeLatencies(warmTabTotal);

  return {
    loadAvgStart,
    loadAvgEnd: loadavg().map(r2),
    method:
      "Sequential raw Chrome launches (`--headless=new --use-mock-keychain`, fresh temp HOME & user-data-dir) vs warm `Target.createBrowserContext` and warm `Target.createTarget` inside one running Chrome, all navigating to local `/flow` fixture and running `Runtime.evaluate('document.title')`.",
    coldLaunchWs: {
      n: coldTotal.length,
      spawnToCdpReady: summarizeLatencies(coldSpawnToCdp),
      cdpReadyToPageEval: summarizeLatencies(coldCdpToPage),
      totalColdReady: coldTotalSummary,
    },
    coldLaunchPipeJson: {
      n: coldPipeReady.length,
      spawnToPipeReady: summarizeLatencies(coldPipeReady),
    },
    warmContextCreate: {
      n: warmCtxTotal.length,
      createContext: summarizeLatencies(warmCtxCreate),
      createTargetAndAttach: summarizeLatencies(warmCtxTargetAttach),
      navigateAndEval: summarizeLatencies(warmCtxNavEval),
      totalWarmContextReady: warmCtxTotalSummary,
      disposeContext: summarizeLatencies(warmCtxDispose),
    },
    warmTabCreateSameContext: {
      n: warmTabTotal.length,
      createTargetAndAttach: summarizeLatencies(warmTabTargetAttach),
      navigateAndEval: summarizeLatencies(warmTabNavEval),
      totalWarmTabReady: warmTabTotalSummary,
      closeTarget: summarizeLatencies(warmTabClose),
    },
    speedupWarmContextVsColdP50:
      warmCtxTotalSummary.p50Ms > 0 ? r2(coldTotalSummary.p50Ms / warmCtxTotalSummary.p50Ms) : 0,
    speedupWarmTabVsColdP50:
      warmTabTotalSummary.p50Ms > 0 ? r2(coldTotalSummary.p50Ms / warmTabTotalSummary.p50Ms) : 0,
  };
}
