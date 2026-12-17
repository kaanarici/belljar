// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LatencySummary } from "../../arch-suite/src/adapter.ts";
import { r2, r3, summarizeLatencies } from "../../arch-suite/src/metrics.ts";
import { launchRawChrome } from "./chrome.ts";
import { kib, listProcessTree, mib, sampleSinglePidFootprint } from "./footprint.ts";
import { MultiSessionWsCdp } from "./ws-cdp.ts";

export type RelayRuntime = "bun" | "go" | "rust";

export interface RelayChromeHopRow {
  readonly runtime: "direct" | RelayRuntime;
  readonly n: number;
  readonly latency: LatencySummary;
  readonly addedP50Ms: number;
  readonly addedP99Ms: number;
  readonly throughputOpsPerSec: number;
  readonly relayFootprintMiB: number;
}

export interface RelayScalingPoint {
  readonly sessions: number;
  readonly footprintBytes: number;
  readonly footprintMiB: number;
  readonly incrementalKiBPerSession: number;
  readonly seqLatency: LatencySummary;
  readonly seqThroughputOpsPerSec: number;
  readonly fanoutThroughputOpsPerSec: number;
  readonly fanoutLatency: LatencySummary;
}

export interface RelayRuntimeReport {
  readonly runtime: RelayRuntime;
  readonly buildMs: number;
  readonly baseFootprintMiB: number;
  readonly perSessionKiBAt100: number;
  readonly scaling: readonly RelayScalingPoint[];
  readonly totalRelayCpuMs: number;
}

export interface RelayBenchResult {
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd: readonly number[];
  readonly method: string;
  readonly chromeHopRows: readonly RelayChromeHopRow[];
  readonly runtimes: readonly RelayRuntimeReport[];
}

interface StartedRelay {
  readonly pid: number;
  readonly port: number;
  close(): Promise<void>;
}

const RELAYS_DIR = resolve(import.meta.dir, "..", "relays");

async function spawnRelayProcess(cmd: string, args: readonly string[]): Promise<StartedRelay> {
  const proc: ChildProcess = spawn(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = proc.pid;
  if (!pid) throw new Error(`Failed to spawn relay ${cmd}`);

  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
      rejectPort(new Error(`Relay startup timeout (${cmd}): stderr=${stderr}`));
    }, 10_000);
    proc.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      const m = /READY\s+(\d+)/.exec(stdout);
      if (m?.[1]) {
        clearTimeout(timer);
        resolvePort(Number.parseInt(m[1], 10));
      }
    });
    proc.once("exit", (code, sig) => {
      clearTimeout(timer);
      rejectPort(new Error(`Relay exited early (code=${code}, sig=${sig}): ${stderr}`));
    });
  });

  let closed = false;
  return {
    pid,
    port,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already dead
      }
      await new Promise<void>((res) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          res();
          return;
        }
        const t = setTimeout(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
          res();
        }, 1_000);
        proc.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    },
  };
}

function startMockCdpServer(): { port: number; wsUrl: string; close(): void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("ok");
    },
    websocket: {
      maxPayloadLength: 16 * 1024 * 1024,
      message(ws, msg) {
        const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
        try {
          const parsed = JSON.parse(text) as { id?: number };
          if (typeof parsed.id === "number") {
            ws.sendText(
              JSON.stringify({
                id: parsed.id,
                result: { result: { type: "number", value: 2, description: "2" } },
              }),
            );
          }
        } catch {
          // ignore
        }
      },
    },
  });
  return {
    port: server.port ?? 0,
    wsUrl: `ws://127.0.0.1:${server.port}/devtools/browser/mock`,
    close: () => server.stop(true),
  };
}

function readPidCpuMs(pid: number): number {
  const rows = listProcessTree(pid);
  return rows.find((r) => r.pid === pid)?.cpuMs ?? 0;
}

export async function runRelayBench(): Promise<RelayBenchResult> {
  const loadAvgStart = loadavg().map(r2);
  const buildDir = mkdtempSync(join(tmpdir(), "belljar-relays-build-"));

  try {
    // 1. Build Go and Rust relays into temp buildDir (no dirty repo artifacts)
    const goBin = join(buildDir, "go-relay");
    const tGo0 = performance.now();
    execFileSync("go", ["build", "-o", goBin, "."], {
      cwd: join(RELAYS_DIR, "go-relay"),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    const goBuildMs = r2(performance.now() - tGo0);

    const rustTargetDir = join(buildDir, "rust-target");
    const tRs0 = performance.now();
    execFileSync("cargo", ["build", "--release", "--target-dir", rustTargetDir], {
      cwd: join(RELAYS_DIR, "rust-relay"),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    const rustBuildMs = r2(performance.now() - tRs0);
    const rustBin = join(rustTargetDir, "release", "belljar-rust-relay");

    const bunScript = join(RELAYS_DIR, "bun-relay.ts");
    const launchSpec = (
      rt: RelayRuntime,
      upstream: string,
    ): { cmd: string; args: string[]; buildMs: number } => {
      if (rt === "bun") {
        return {
          cmd: process.execPath,
          args: [bunScript, "--listen", "127.0.0.1:0", "--upstream", upstream],
          buildMs: 0,
        };
      }
      if (rt === "go") {
        return {
          cmd: goBin,
          args: ["--listen", "127.0.0.1:0", "--upstream", upstream],
          buildMs: goBuildMs,
        };
      }
      return {
        cmd: rustBin,
        args: ["--listen", "127.0.0.1:0", "--upstream", upstream],
        buildMs: rustBuildMs,
      };
    };

    // 2. Real Chrome 1-session CDP hop benchmark (direct vs Bun vs Go vs Rust)
    const chromeHopRows: RelayChromeHopRow[] = [];
    const chrome = await launchRawChrome({ transport: "ws" });
    try {
      const chromeWsUrl = chrome.wsUrl;
      if (!chromeWsUrl) throw new Error("Missing Chrome WS URL");

      const measureChromePath = async (
        label: "direct" | RelayRuntime,
        url: string,
        relayPid?: number,
      ): Promise<RelayChromeHopRow> => {
        const cdp = await MultiSessionWsCdp.connect(url);
        try {
          const targets = await cdp.send<{ targetInfos?: Array<{ targetId: string; type: string }> }>(
            "Target.getTargets",
          );
          const pageId = targets.targetInfos?.find((t) => t.type === "page")?.targetId;
          if (!pageId) throw new Error("Missing page target");
          const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: pageId,
            flatten: true,
          });
          const sid = attached.sessionId;
          for (let w = 0; w < 50; w++) {
            await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, sid);
          }
          const n = 1_000;
          const samples: number[] = [];
          const tAll = performance.now();
          for (let i = 0; i < n; i++) {
            const t0 = performance.now();
            await cdp.send("Runtime.evaluate", { expression: "1+1", returnByValue: true }, sid);
            samples.push(performance.now() - t0);
          }
          const elapsedS = (performance.now() - tAll) / 1000;
          const fpMiB = relayPid ? mib(sampleSinglePidFootprint(relayPid)) : 0;
          await cdp.send("Target.detachFromTarget", { sessionId: sid });
          return {
            runtime: label,
            n,
            latency: summarizeLatencies(samples),
            addedP50Ms: 0,
            addedP99Ms: 0,
            throughputOpsPerSec: r2(n / elapsedS),
            relayFootprintMiB: fpMiB,
          };
        } finally {
          await cdp.close();
        }
      };

      const directRow = await measureChromePath("direct", chromeWsUrl);
      chromeHopRows.push(directRow);

      for (const rt of ["bun", "go", "rust"] as const) {
        const spec = launchSpec(rt, chromeWsUrl);
        const relay = await spawnRelayProcess(spec.cmd, spec.args);
        try {
          const row = await measureChromePath(rt, `ws://127.0.0.1:${relay.port}/session/s1`, relay.pid);
          chromeHopRows.push({
            ...row,
            addedP50Ms: r3(row.latency.p50Ms - directRow.latency.p50Ms),
            addedP99Ms: r3(row.latency.p99Ms - directRow.latency.p99Ms),
          });
        } finally {
          await relay.close();
        }
      }
    } finally {
      await chrome.close();
    }

    // 3. Multi-session scaling against local mock CDP WebSocket server (0, 1, 10, 50, 100 sessions)
    const mock = startMockCdpServer();
    const runtimes: RelayRuntimeReport[] = [];
    const sessionLadder = [1, 10, 50, 100] as const;

    try {
      for (const rt of ["bun", "go", "rust"] as const) {
        const spec = launchSpec(rt, mock.wsUrl);
        const relay = await spawnRelayProcess(spec.cmd, spec.args);
        const clients: MultiSessionWsCdp[] = [];
        try {
          await Bun.sleep(250);
          const baseFootprintBytes = sampleSinglePidFootprint(relay.pid);
          const cpuStart = readPidCpuMs(relay.pid);
          const scaling: RelayScalingPoint[] = [];

          for (const targetSessions of sessionLadder) {
            while (clients.length < targetSessions) {
              const c = await MultiSessionWsCdp.connect(
                `ws://127.0.0.1:${relay.port}/session/s-${clients.length + 1}`,
              );
              // Prime the session with 1 message so buffers & upstream WS are active
              await c.send("Runtime.evaluate", { expression: "1+1" });
              clients.push(c);
            }

            await Bun.sleep(250);
            const fpBytes = sampleSinglePidFootprint(relay.pid);
            const deltaBytes = Math.max(0, fpBytes - baseFootprintBytes);

            // Sequential round-robin RTT (n=1000)
            const seqN = 1_000;
            const seqSamples: number[] = [];
            const tSeq = performance.now();
            for (let i = 0; i < seqN; i++) {
              const c = clients[i % clients.length];
              if (!c) continue;
              const t0 = performance.now();
              await c.send("Runtime.evaluate", { expression: "1+1" });
              seqSamples.push(performance.now() - t0);
            }
            const seqElapsedS = (performance.now() - tSeq) / 1000;

            // Concurrent fan-out (all active sessions send simultaneously, total ~1000 msgs)
            const rounds = Math.max(10, Math.ceil(1_000 / clients.length));
            const fanSamples: number[] = [];
            const tFan = performance.now();
            await Promise.all(
              clients.map(async (c) => {
                for (let r = 0; r < rounds; r++) {
                  const t0 = performance.now();
                  await c.send("Runtime.evaluate", { expression: "1+1" });
                  fanSamples.push(performance.now() - t0);
                }
              }),
            );
            const fanElapsedS = (performance.now() - tFan) / 1000;

            scaling.push({
              sessions: targetSessions,
              footprintBytes: fpBytes,
              footprintMiB: mib(fpBytes),
              incrementalKiBPerSession: r2(kib(deltaBytes) / targetSessions),
              seqLatency: summarizeLatencies(seqSamples),
              seqThroughputOpsPerSec: r2(seqN / seqElapsedS),
              fanoutThroughputOpsPerSec: r2(fanSamples.length / fanElapsedS),
              fanoutLatency: summarizeLatencies(fanSamples),
            });
          }

          const cpuEnd = readPidCpuMs(relay.pid);
          const at100 = scaling[scaling.length - 1];
          runtimes.push({
            runtime: rt,
            buildMs: spec.buildMs,
            baseFootprintMiB: mib(baseFootprintBytes),
            perSessionKiBAt100: at100?.incrementalKiBPerSession ?? 0,
            scaling,
            totalRelayCpuMs: Math.max(0, cpuEnd - cpuStart),
          });
        } finally {
          for (const c of clients) await c.close();
          await relay.close();
        }
      }
    } finally {
      mock.close();
    }

    return {
      loadAvgStart,
      loadAvgEnd: loadavg().map(r2),
      method:
        "Three minimal RFC 6455 WebSocket-terminating CDP relays (Bun, Go stdlib, Rust zero-dep poll(2)). Measured (A) 1-session real Chrome CDP RTT (n=1000 sequential Runtime.evaluate) vs direct Chrome WS, and (B) 0/1/10/50/100 concurrent sessions against a local mock CDP WS server using macOS `footprint` for physical memory per session and n=1000 sequential + concurrent fan-out throughput.",
      chromeHopRows,
      runtimes,
    };
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}
