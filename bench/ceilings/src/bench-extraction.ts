// SPDX-License-Identifier: Apache-2.0
import { loadavg } from "node:os";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import type { LocalFixtureServer } from "../../arch-suite/src/fixtures.ts";
import { r2, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export interface ExtractionRow {
  readonly fixtureKind: "medium_flow" | "heavy_catalog_2500rows";
  readonly methodName: string;
  readonly n: number;
  readonly latency: LatencySummary;
  readonly wireRxBytesP50: number;
  readonly throughputMiBPerSec: number;
  readonly opsPerSec: number;
  readonly itemCount: number;
  readonly note: string;
}

export interface ExtractionBenchResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly rows: readonly ExtractionRow[];
}

const FLOW_JS_EXTRACTOR = `(() => {
  const els = Array.from(document.querySelectorAll("h1, h2, input, select, button, a, [id]"));
  return els.map((el) => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      text: (el.textContent || "").trim().slice(0, 80),
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });
})()`;

const CATALOG_JS_EXTRACTOR = `(() => {
  const rows = document.querySelectorAll("#catalog tbody tr.item-row");
  let checksum = 0;
  const out = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const tr = rows[i];
    const id = Number(tr.getAttribute("data-id"));
    const price = Number(tr.getAttribute("data-price"));
    const stock = Number(tr.getAttribute("data-stock"));
    checksum = (checksum + price + stock) % 1000000007;
    const sku = tr.querySelector(".col-sku a")?.textContent || "";
    const cat = tr.querySelector(".col-cat .badge")?.textContent || "";
    out[i] = { id, sku, cat, price, stock };
  }
  return { count: out.length, checksum, rows: out };
})()`;

async function measureOne(
  cdp: MultiSessionWsCdp,
  fixtureKind: "medium_flow" | "heavy_catalog_2500rows",
  methodName: string,
  n: number,
  warmup: number,
  fn: () => Promise<number>,
  note: string,
): Promise<ExtractionRow> {
  for (let i = 0; i < warmup; i++) await fn();
  const latencies: number[] = [];
  const rxSizes: number[] = [];
  let itemCount = 0;
  const tAll = performance.now();
  for (let i = 0; i < n; i++) {
    const rx0 = cdp.stats().rxBytes;
    const t0 = performance.now();
    itemCount = await fn();
    latencies.push(performance.now() - t0);
    rxSizes.push(cdp.stats().rxBytes - rx0);
  }
  const elapsedS = (performance.now() - tAll) / 1000;
  const totalRx = rxSizes.reduce((a, b) => a + b, 0);
  rxSizes.sort((a, b) => a - b);
  const rxP50 = rxSizes[Math.floor(rxSizes.length * 0.5)] ?? 0;

  return {
    fixtureKind,
    methodName,
    n,
    latency: summarizeLatencies(latencies),
    wireRxBytesP50: rxP50,
    throughputMiBPerSec: r2(totalRx / (1024 * 1024) / elapsedS),
    opsPerSec: r2(n / elapsedS),
    itemCount,
    note,
  };
}

export async function runExtractionBench(fixture: LocalFixtureServer): Promise<ExtractionBenchResult> {
  const loadAvgStart = loadavg().map(r2);
  const rows: ExtractionRow[] = [];

  const chrome = await launchRawChrome({ transport: "ws" });
  try {
    const wsUrl = chrome.wsUrl;
    if (!wsUrl) throw new Error("Missing WS URL");
    const cdp = await MultiSessionWsCdp.connect(wsUrl);
    try {
      const targets = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
        "Target.getTargets",
      );
      const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
      if (!pageId) throw new Error("No page target");
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: pageId,
        flatten: true,
      });
      const sid = attached.sessionId;
      await cdp.send("Page.enable", undefined, sid);
      await cdp.send("DOMSnapshot.enable", undefined, sid);
      await cdp.send("Accessibility.enable", undefined, sid);

      const fixtureConfigs: ReadonlyArray<{
        kind: "medium_flow" | "heavy_catalog_2500rows";
        url: string;
        n: number;
        evalExpr: string;
      }> = [
        {
          kind: "medium_flow",
          url: `${fixture.origin}/flow?sid=ext-med&page=1`,
          n: 100,
          evalExpr: FLOW_JS_EXTRACTOR,
        },
        {
          kind: "heavy_catalog_2500rows",
          url: `${fixture.origin}/extract`,
          n: 30,
          evalExpr: CATALOG_JS_EXTRACTOR,
        },
      ];

      for (const cfg of fixtureConfigs) {
        const loaded = cdp.waitForEvent("Page.loadEventFired", sid, 15_000);
        await cdp.send("Page.navigate", { url: cfg.url }, sid);
        await loaded;
        await Bun.sleep(200);

        // 1. DOMSnapshot.captureSnapshot (with styles + rects, typical agent grounding)
        rows.push(
          await measureOne(
            cdp,
            cfg.kind,
            "DOMSnapshot.captureSnapshot(styles+rects)",
            cfg.n,
            3,
            async () => {
              const res = await cdp.send<{
                documents?: Array<{ nodes?: { nodeName?: unknown[] } }>;
              }>(
                "DOMSnapshot.captureSnapshot",
                {
                  computedStyles: ["display", "visibility", "opacity", "cursor"],
                  includeDOMRects: true,
                },
                sid,
                30_000,
              );
              return res.documents?.[0]?.nodes?.nodeName?.length ?? 0;
            },
            "computedStyles=[display,visibility,opacity,cursor], includeDOMRects=true",
          ),
        );

        // 2. DOMSnapshot.captureSnapshot (minimal: no styles, no rects)
        rows.push(
          await measureOne(
            cdp,
            cfg.kind,
            "DOMSnapshot.captureSnapshot(minimal)",
            cfg.n,
            3,
            async () => {
              const res = await cdp.send<{
                documents?: Array<{ nodes?: { nodeName?: unknown[] } }>;
              }>("DOMSnapshot.captureSnapshot", { computedStyles: [], includeDOMRects: false }, sid, 30_000);
              return res.documents?.[0]?.nodes?.nodeName?.length ?? 0;
            },
            "computedStyles=[], includeDOMRects=false",
          ),
        );

        // 3. Accessibility.getFullAXTree
        rows.push(
          await measureOne(
            cdp,
            cfg.kind,
            "Accessibility.getFullAXTree",
            cfg.n,
            3,
            async () => {
              const res = await cdp.send<{ nodes?: unknown[] }>(
                "Accessibility.getFullAXTree",
                {},
                sid,
                30_000,
              );
              return res.nodes?.length ?? 0;
            },
            "full Chrome AX tree",
          ),
        );

        // 4. Runtime.evaluate (structured JS extractor)
        rows.push(
          await measureOne(
            cdp,
            cfg.kind,
            "Runtime.evaluate(structured_js)",
            cfg.n,
            3,
            async () => {
              const res = await cdp.send<{
                result?: { value?: { count?: number; checksum?: number } | unknown[] };
              }>("Runtime.evaluate", { expression: cfg.evalExpr, returnByValue: true }, sid, 30_000);
              const v = res.result?.value;
              if (Array.isArray(v)) return v.length;
              if (v && typeof v === "object") {
                if (cfg.kind === "heavy_catalog_2500rows" && v.checksum !== fixture.extractExpectedChecksum) {
                  throw new Error(
                    `Checksum mismatch: got ${v.checksum}, expected ${fixture.extractExpectedChecksum}`,
                  );
                }
                return v.count ?? 0;
              }
              return 0;
            },
            cfg.kind === "heavy_catalog_2500rows"
              ? "structured row extractor + checksum verified"
              : "interactive element + bounding rect extractor",
          ),
        );

        // 5. DOM.getDocument + DOM.getOuterHTML (reference)
        rows.push(
          await measureOne(
            cdp,
            cfg.kind,
            "DOM.getDocument+getOuterHTML",
            cfg.n,
            3,
            async () => {
              const doc = await cdp.send<{ root?: { nodeId?: number } }>(
                "DOM.getDocument",
                { depth: 0 },
                sid,
                30_000,
              );
              const nodeId = doc.root?.nodeId;
              if (!nodeId) return 0;
              const htmlRes = await cdp.send<{ outerHTML?: string }>(
                "DOM.getOuterHTML",
                { nodeId },
                sid,
                30_000,
              );
              return htmlRes.outerHTML?.length ?? 0;
            },
            "full serialized document HTML (itemCount = char length)",
          ),
        );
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
      "Direct WS CDP against raw Chrome (`--headless=new --use-mock-keychain`, temp HOME) on local arch-suite fixtures: `/flow` (~30 DOM nodes, n=100) and `/extract` (2,500 rows, ~17,500 DOM nodes, 860 KiB HTML, n=30). Compares DOMSnapshot (full & minimal), Accessibility.getFullAXTree, Runtime.evaluate, and DOM.getOuterHTML.",
    rows,
  };
}
