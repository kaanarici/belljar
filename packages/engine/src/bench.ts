import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import type { RenderProfile } from "@belljar/contracts";
import { isProcessAlive } from "./chrome.ts";
import { LocalLeaseProvider } from "./pool.ts";

export interface PoolBenchSample {
  iteration: number;
  bootMode: string;
  acquireMs: number;
  readyMs: number;
  openControlMs: number;
  firstNavMs: number;
  totalAcquireToFirstNavMs: number;
  reapedPid?: number;
}

export interface PoolBenchReport {
  iterations: number;
  engineVersion: string;
  warmReadyMs: { p50: number; p95: number; min: number; max: number };
  warmAcquireToFirstNavMs: { p50: number; p95: number; min: number; max: number };
  leakedPids: number[];
  samples: PoolBenchSample[];
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function summarize(values: readonly number[]) {
  if (values.length === 0) return { p50: 0, p95: 0, min: 0, max: 0 };
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export async function runWarmPoolBenchmark(iterations = 5): Promise<PoolBenchReport> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end("<!doctype html><html><body><h1 id='ok'>belljar-bench-ok</h1></body></html>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  const provider = new LocalLeaseProvider({
    warmPoolSize: Math.min(3, Math.max(2, iterations)),
    maxConcurrent: 4,
    defaultRenderProfile: renderProfile,
  });

  const samples: PoolBenchSample[] = [];
  const seenPids = new Set<number>();

  try {
    await provider.warmup(renderProfile, Math.min(3, Math.max(2, iterations)));

    for (let i = 0; i < iterations; i++) {
      if (provider.warmCount === 0) {
        await provider.warmup(renderProfile, 1);
      }

      const deadlineMs = Date.now() + 15_000;
      const t0 = performance.now();
      const acquired = await provider.acquire(
        {
          principalId: `bench-principal-${i}`,
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: {
            allowLoopbackOrigins: [origin],
          },
          deadlineMs,
        },
        `bench-req-${i}`,
        deadlineMs,
      );
      if (!acquired.ok) {
        throw new Error(`Acquire refused: ${acquired.reason}`);
      }
      const tAcquire = performance.now();

      const { lease, receipt, controlToken } = await provider.ready(acquired);
      const tReady = performance.now();

      const control = await provider.openControl(lease, "interact", { token: controlToken.token });
      const tControl = performance.now();

      const nav = await control.navigate(`${origin}/`, { waitUntil: "load", timeoutMs: 10_000 });
      const tNav = performance.now();
      if (nav.receipt.outcome !== "ok") {
        throw new Error(`Navigation failed: ${nav.receipt.outcome} (${nav.receipt.detail ?? ""})`);
      }

      const retired = await provider.end(lease.leaseId, lease.generation, "completed");
      if (retired.reapedPid !== undefined) {
        seenPids.add(retired.reapedPid);
      }

      samples.push({
        iteration: i + 1,
        bootMode: receipt.bootMode,
        acquireMs: Math.round(tAcquire - t0),
        readyMs: Math.round(tReady - tAcquire),
        openControlMs: Math.round(tControl - tReady),
        firstNavMs: Math.round(tNav - tControl),
        totalAcquireToFirstNavMs: Math.round(tNav - t0),
        ...(retired.reapedPid !== undefined ? { reapedPid: retired.reapedPid } : {}),
      });
    }
  } finally {
    await provider.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  await new Promise((resolve) => setTimeout(resolve, 100));
  const leakedPids = [...seenPids, ...provider.liveTrackedPids].filter((pid) => isProcessAlive(pid));

  return {
    iterations,
    engineVersion: provider.engineInfo.version,
    warmReadyMs: summarize(samples.map((s) => s.readyMs)),
    warmAcquireToFirstNavMs: summarize(samples.map((s) => s.totalAcquireToFirstNavMs)),
    leakedPids,
    samples,
  };
}

if (import.meta.main) {
  const iterArg = process.argv.find((a) => a.startsWith("--iterations="));
  const iterations = iterArg ? Number.parseInt(iterArg.split("=")[1] ?? "5", 10) : 5;
  const report = await runWarmPoolBenchmark(Number.isFinite(iterations) && iterations > 0 ? iterations : 5);
  console.log(JSON.stringify(report, null, 2));
  if (report.leakedPids.length > 0) {
    process.exit(1);
  }
}
