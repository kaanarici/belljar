// SPDX-License-Identifier: Apache-2.0
/**
 * Speed and density benchmark for a real Linux x86_64 `/dev/kvm` host (Ubuntu 24.04).
 *
 *   bun scripts/bench-kvm-density.ts --manifest <signed-manifest.json> --pub <manifest-public-key.pem> \
 *     [--max-active 24] [--max-clones 40] [--mem-mib 768] [--clock-age-ms 15000] [--out <dir>] [--json]
 *
 * Writes report.md and report.json to --out and prints the markdown (or the JSON with --json).
 * Every number comes from this run; a phase that cannot run records why instead of a guess.
 */
import { execFileSync } from "node:child_process";
import {
  accessSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type {
  BrowserControl,
  EgressPolicy,
  HostAdmissionOptions,
  ReadyLease,
  RenderProfile,
} from "@belljar/contracts";
import { RuntimeSession } from "@belljar/runtime";
import {
  FirecrackerLeaseProvider,
  type FirecrackerLeaseProviderOptions,
  MAX_FORK_COUNT,
  type SignedCohortManifest,
} from "@belljar/sandbox";
import { createBrowser } from "@belljar/sdk";

const MIB = 1024 * 1024;
const PRINCIPAL = "bench-density";
const RENDER_PROFILE: RenderProfile = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
};
const ACTIVE_RUNGS = [4, 8, 12, 16, 24];
const CLONE_RUNGS = [2, 8, 16, 24, 40];
const CLOCK_TOLERANCE_MS = 5_000;
/** Outlives a whole ladder of sequential opens (~5 s each), so no session expires mid-ladder. */
const LEASE_TTL_MS = 300_000;
/** A base_snapshot restore + PREWARM measured 5.4-5.5 s on real /dev/kvm. */
const REFILL_WAIT_MS = 15_000;
const TARGETS = {
  checkoutP50Ms: 30,
  refillMs: 800,
  forkWallMs: 600,
  hibernateMs: 600,
  hibernateAllocatedMiB: 450,
};

interface Args {
  manifestPath: string;
  pubPath: string;
  maxActive: number;
  maxClones: number;
  memMib: number;
  clockAgeMs: number;
  minAvailableMiB: number;
  taxIterations: number;
  outDir: string;
  json: boolean;
}

interface Pss {
  rssMiB: number;
  pssMiB: number;
  sharedCleanMiB: number;
  privateDirtyMiB: number;
}

interface ClockCheck {
  mode: "base_snapshot" | "live_fork" | "hibernation_resume";
  skewMs: number;
  ok: boolean;
}

interface Lease {
  lease: ReadyLease;
  control: BrowserControl;
}

interface PhaseError {
  phase: string;
  error: string;
}

function parseCli(argv: readonly string[]): Args {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      manifest: { type: "string" },
      pub: { type: "string" },
      "max-active": { type: "string" },
      "max-clones": { type: "string" },
      "mem-mib": { type: "string" },
      "clock-age-ms": { type: "string" },
      "min-available-mib": { type: "string" },
      "tax-iterations": { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const int = (raw: string | undefined, fallback: number, name: string): number => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
    return n;
  };
  if (!values.manifest || !values.pub) {
    throw new Error(
      "usage: bun scripts/bench-kvm-density.ts --manifest <path> --pub <path> [--max-active 24] [--max-clones 40] [--json]",
    );
  }
  return {
    manifestPath: values.manifest,
    pubPath: values.pub,
    maxActive: int(values["max-active"], 24, "max-active"),
    maxClones: int(values["max-clones"], 40, "max-clones"),
    memMib: int(values["mem-mib"], 768, "mem-mib"),
    clockAgeMs: int(values["clock-age-ms"], 15_000, "clock-age-ms"),
    minAvailableMiB: int(values["min-available-mib"], 1_536, "min-available-mib"),
    taxIterations: Math.max(1, int(values["tax-iterations"], 10, "tax-iterations")),
    outDir: values.out ?? join(process.cwd(), "tmp", `bench-kvm-density-${Date.now()}`),
    json: values.json === true,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const round = (n: number, digits = 1) => Number(n.toFixed(digits));
const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round(sorted[idx] ?? 0);
}

function readPss(pid: number): Pss | null {
  try {
    const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const kib = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text)?.[1] ?? 0);
    return {
      rssMiB: round(kib("Rss") / 1024),
      pssMiB: round(kib("Pss") / 1024),
      sharedCleanMiB: round(kib("Shared_Clean") / 1024),
      privateDirtyMiB: round(kib("Private_Dirty") / 1024),
    };
  } catch {
    return null;
  }
}

function sumPss(pids: readonly number[]): {
  totalPssMiB: number;
  perVmPssMiB: number | null;
  sampled: number;
} {
  const samples = pids.map(readPss).filter((s): s is Pss => s !== null);
  const total = samples.reduce((acc, s) => acc + s.pssMiB, 0);
  return {
    totalPssMiB: round(total),
    perVmPssMiB: samples.length ? round(total / samples.length) : null,
    sampled: samples.length,
  };
}

function memAvailableMiB(): number {
  const text = readFileSync("/proc/meminfo", "utf8");
  return Math.floor(Number(/^MemAvailable:\s+(\d+) kB/m.exec(text)?.[1] ?? 0) / 1024);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function countProcesses(pattern: string, exact: boolean): number {
  try {
    const out = execFileSync("pgrep", exact ? ["-x", pattern] : ["-f", pattern], { encoding: "utf8" });
    return out.split("\n").filter((l) => l.trim() && Number(l) !== process.pid).length;
  } catch {
    return 0;
  }
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/** Fixture page: main-world JS mints `window.__FORK_PROOF`; a DOM event echoes it plus main-world `Date.now()`. */
function fixtureHandler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://fixture.local");
  if (url.pathname.startsWith("/asset/")) {
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    res.end(
      `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#${url.pathname.length.toString(16).padStart(6, "0")}"/></svg>`,
    );
    return;
  }
  const n = Math.min(200, Math.max(0, Number(url.searchParams.get("n") ?? 0) || 0));
  const run = url.searchParams.get("r") ?? "0";
  const assets = Array.from({ length: n }, (_, i) => `<img alt="" src="/asset/${run}-${i}.svg">`).join("");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html><head><title>Density fixture</title></head><body>
<h1>Density fixture</h1><button id="go" type="button">Go</button><p id="status">ready</p>${assets}
<script>
window.__FORK_PROOF = crypto.randomUUID();
document.addEventListener("belljar-proof", () => {
  document.documentElement.dataset.proofEcho = JSON.stringify({ proof: window.__FORK_PROOF, now: Date.now() });
});
</script></body></html>`);
}

const ECHO_EXPR = `(() => { document.dispatchEvent(new CustomEvent("belljar-proof")); return document.documentElement.dataset.proofEcho ?? ""; })()`;

async function echo(control: BrowserControl): Promise<{ proof: string; skewMs: number }> {
  const before = Date.now();
  const raw = await control.evaluateIsolated<string>(ECHO_EXPR);
  const after = Date.now();
  const parsed: unknown = JSON.parse(raw || "{}");
  if (typeof parsed !== "object" || parsed === null) throw new Error("proof echo missing");
  const proof = "proof" in parsed && typeof parsed.proof === "string" ? parsed.proof : "";
  const now = "now" in parsed && typeof parsed.now === "number" ? parsed.now : Number.NaN;
  if (!proof || !Number.isFinite(now)) throw new Error(`proof echo malformed: ${raw}`);
  return { proof, skewMs: Math.round(now - (before + after) / 2) };
}

function clockCheck(mode: ClockCheck["mode"], skewMs: number): ClockCheck {
  return { mode, skewMs, ok: Math.abs(skewMs) <= CLOCK_TOLERANCE_MS };
}

function hostAdmission(): HostAdmissionOptions {
  return {
    hostMemoryMiB: Math.floor(totalmem() / MIB),
    hostPhysicalCores: Math.max(1, availableParallelism()),
  };
}

class Bench {
  readonly providers: FirecrackerLeaseProvider[] = [];
  readonly snapshotRoot: string;
  readonly errors: PhaseError[] = [];

  constructor(
    readonly args: Args,
    readonly manifest: SignedCohortManifest,
    readonly publicKeyPem: string,
    readonly fixtureOrigin: string,
  ) {
    this.snapshotRoot = mkdtempSync(join(tmpdir(), "belljar-bench-kvm-snaps-"));
  }

  provider(name: string, options: Partial<FirecrackerLeaseProviderOptions>): FirecrackerLeaseProvider {
    const provider = new FirecrackerLeaseProvider({
      manifest: this.manifest,
      manifestPublicKeyPem: this.publicKeyPem,
      bootStrategy: "base_snapshot",
      memSizeMib: this.args.memMib,
      snapshotDir: join(this.snapshotRoot, name),
      admission: { ...hostAdmission(), maxConcurrentRefills: 2 },
      ...options,
    });
    provider.verifyCohort(RENDER_PROFILE);
    this.providers.push(provider);
    return provider;
  }

  policy(): EgressPolicy {
    return { allowLoopbackOrigins: [this.fixtureOrigin] };
  }

  async open(provider: FirecrackerLeaseProvider): Promise<Lease | { refused: string }> {
    const deadlineMs = Date.now() + LEASE_TTL_MS;
    const pending = await provider.acquire(
      {
        principalId: PRINCIPAL,
        engineDigest: this.manifest.payload.chromeDigest,
        renderProfile: RENDER_PROFILE,
        egressPolicy: this.policy(),
        deadlineMs,
      },
      `bench-${crypto.randomUUID()}`,
      deadlineMs,
    );
    if (!pending.ok) return { refused: pending.reason };
    const ready = await provider.ready(pending);
    return { lease: ready.lease, control: await provider.openControl(ready.lease, "full") };
  }

  async end(provider: FirecrackerLeaseProvider, lease: Lease): Promise<void> {
    await lease.control.close().catch(() => {});
    await provider.end(lease.lease.leaseId, lease.lease.generation, "completed").catch(() => {});
  }

  pid(provider: FirecrackerLeaseProvider, leaseId: string): number | null {
    return provider.getSandboxTrace(leaseId)?.vmmPid ?? null;
  }

  async guarded<T>(phase: string, run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (error) {
      this.errors.push({ phase, error: errorText(error) });
      return null;
    }
  }

  /** (a) base_snapshot clock + (b) warm pool checkout/refill + (c) fork + (d) hibernate/resume, all on one provider. */
  async speed() {
    const provider = this.provider("speed", { warmVmPoolSize: 2, autoRefill: true, maxConcurrent: 8 });
    const clocks: ClockCheck[] = [];
    const baseStart = performance.now();
    await provider.prepareBaseSnapshot();
    const baseSnapshotBuildMs = round(performance.now() - baseStart);
    await sleep(this.args.clockAgeMs);
    await provider.warmup(2);
    const warmAfterWarmup = provider.warmCount;

    const checkoutMs: number[] = [];
    const refillMs: number[] = [];
    const guestLaunchMs: number[] = [];
    const guestPreattachMs: number[] = [];
    let warmConsumed = 0;
    let source: Lease | null = null;
    let warmPoolPss: ReturnType<typeof sumPss> | null = null;
    for (let i = 0; i < 5; i++) {
      const warmBefore = provider.warmCount;
      const t0 = performance.now();
      const opened = await this.open(provider);
      if ("refused" in opened) throw new Error(`checkout refused: ${opened.refused}`);
      checkoutMs.push(performance.now() - t0);
      if (provider.warmCount < warmBefore) warmConsumed += 1;
      const trace = provider.getSandboxTrace(opened.lease.leaseId);
      if (trace?.guestChromeLaunchMs !== undefined) guestLaunchMs.push(trace.guestChromeLaunchMs);
      if (trace?.guestPreattachMs !== undefined) guestPreattachMs.push(trace.guestPreattachMs);
      const refillStart = performance.now();
      while (provider.warmCount < 2 && performance.now() - refillStart < REFILL_WAIT_MS) await sleep(10);
      if (provider.warmCount >= 2 && warmBefore >= 2) refillMs.push(performance.now() - refillStart);
      if (i === 0) {
        await opened.control.navigate(`${this.fixtureOrigin}/proof`);
        clocks.push(clockCheck("base_snapshot", (await echo(opened.control)).skewMs));
        source = opened;
        const leasePid = this.pid(provider, opened.lease.leaseId);
        warmPoolPss = sumPss(provider.liveTrackedPids.filter((p) => p !== leasePid));
      } else {
        await this.end(provider, opened);
      }
    }
    if (!source) throw new Error("no source lease");
    // A background refill (restore + Chrome launch) would contend with the fork measurement.
    provider.stopRefill();
    const idleStart = performance.now();
    while (
      provider.getAdmissionSnapshot().slots.inFlight > 0 &&
      performance.now() - idleStart < REFILL_WAIT_MS
    )
      await sleep(10);
    const sourcePid = this.pid(provider, source.lease.leaseId);
    const activePss = sourcePid === null ? null : readPss(sourcePid);
    const warmPool = {
      warmAfterWarmup,
      warmConsumedPerCheckout: `${warmConsumed}/5`,
      checkoutP50Ms: percentile(checkoutMs, 50),
      checkoutP95Ms: percentile(checkoutMs, 95),
      refillP50Ms: percentile(refillMs, 50),
      refillP95Ms: percentile(refillMs, 95),
      refillSamples: refillMs.length,
      guestChromeLaunchP50Ms: percentile(guestLaunchMs, 50),
      guestPreattachP50Ms: percentile(guestPreattachMs, 50),
      activeLeasePss: activePss,
      warmPoolPss,
    };

    const sourceProof = (await echo(source.control)).proof;
    const fork = await this.guarded("fork", async () => {
      const t0 = performance.now();
      const clones = await provider.forkLease(source.lease.leaseId, 2, { principalId: PRINCIPAL });
      const wallMs = round(performance.now() - t0);
      const perClone = [];
      for (const clone of clones) {
        const trace = provider.getSandboxTrace(clone.leaseId);
        const control = await provider.openControl(clone, "full");
        const e = await echo(control);
        clocks.push(clockCheck("live_fork", e.skewMs));
        const pss = trace ? readPss(trace.vmmPid) : null;
        perClone.push({
          restoreMs: trace
            ? round(trace.phasesMs.vmmConfigOrLoadMs + trace.phasesMs.vsockReadyMs + trace.phasesMs.rebindMs)
            : null,
          proofSurvived: e.proof === sourceProof,
          pss,
          cowMiB: pss ? round(pss.sharedCleanMiB + pss.privateDirtyMiB) : null,
        });
        await this.end(provider, { lease: clone, control });
      }
      const sourceAfter = await echo(source.control);
      return { wallMs, clones: perClone, sourceReattached: sourceAfter.proof === sourceProof };
    });

    const hibernate = await this.guarded("hibernate", async () => {
      const filesBefore = new Set(listFiles(join(this.snapshotRoot, "speed")));
      const t0 = performance.now();
      const snap = await provider.hibernateLease(source.lease.leaseId, { principalId: PRINCIPAL });
      const hibernateMs = round(performance.now() - t0);
      await source.control.close().catch(() => {});
      const memBin = listFiles(join(this.snapshotRoot, "speed")).find(
        (f) => f.endsWith("mem.bin") && !filesBefore.has(f),
      );
      const st = memBin ? statSync(memBin) : null;
      const compactedSnap = await provider.getHibernatedSnapshot(snap.snapshotId);
      const allocatedBytes =
        compactedSnap?.memAllocatedBytes ?? (memBin ? statSync(memBin).blocks * 512 : null);
      const reapStart = performance.now();
      while (sourcePid !== null && pidAlive(sourcePid) && performance.now() - reapStart < 5_000)
        await sleep(20);
      const sleepingPss = sourcePid !== null && pidAlive(sourcePid) ? readPss(sourcePid) : null;
      await sleep(this.args.clockAgeMs);
      const r0 = performance.now();
      const resumed = await provider.resumeHibernatedLease(snap.snapshotId, { principalId: PRINCIPAL });
      const resumeMs = round(performance.now() - r0);
      const control = await provider.openControl(resumed, "full");
      const e = await echo(control);
      clocks.push(clockCheck("hibernation_resume", e.skewMs));
      await this.end(provider, { lease: resumed, control });
      return {
        hibernateMs,
        memBinLogicalMiB: st ? round(st.size / MIB) : null,
        memBinAllocatedMiB: allocatedBytes !== null ? round(allocatedBytes / MIB) : null,
        ramWhileSleepingMiB: sleepingPss ? sleepingPss.pssMiB : 0,
        resumeMs,
        proofSurvived: e.proof === sourceProof,
      };
    });
    if (!hibernate) await this.end(provider, source);
    return { baseSnapshotBuildMs, clocks, warmPool, fork, hibernate };
  }

  /** (e1) active base_snapshot sessions, each rung running goto+snapshot on every session at once. */
  async activeLadder() {
    const provider = this.provider("active", { maxConcurrent: Math.max(1, this.args.maxActive) });
    await provider.prepareBaseSnapshot();
    const sessions: { lease: Lease; runtime: RuntimeSession; pid: number | null }[] = [];
    const rungs = [];
    let stopReason: string | null = null;
    try {
      for (const target of ACTIVE_RUNGS.filter((n) => n <= this.args.maxActive)) {
        while (sessions.length < target && !stopReason) {
          if (memAvailableMiB() < this.args.minAvailableMiB) {
            stopReason = `MemAvailable < ${this.args.minAvailableMiB} MiB`;
            break;
          }
          const opened = await this.open(provider);
          if ("refused" in opened) {
            stopReason = `admission refused: ${opened.refused}`;
            break;
          }
          sessions.push({
            lease: opened,
            runtime: new RuntimeSession(opened.control, { principalId: PRINCIPAL }),
            pid: this.pid(provider, opened.lease.leaseId),
          });
        }
        if (sessions.length < target) break;
        const results = await Promise.allSettled(
          sessions.map(async (s, i) => {
            const t0 = performance.now();
            await s.runtime.goto(`${this.fixtureOrigin}/proof?n=10&r=${target}-${i}`);
            await s.runtime.snapshot();
            return performance.now() - t0;
          }),
        );
        const ms = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
        const pss = sumPss(sessions.flatMap((s) => (s.pid === null ? [] : [s.pid])));
        rungs.push({
          sessions: sessions.length,
          failures: results.length - ms.length,
          totalPssMiB: pss.totalPssMiB,
          perVmPssMiB: pss.perVmPssMiB,
          memAvailableMiB: memAvailableMiB(),
          gotoSnapshotP50Ms: percentile(ms, 50),
          gotoSnapshotP95Ms: percentile(ms, 95),
        });
      }
    } finally {
      await Promise.all(
        sessions.map(async (s) => {
          await s.runtime.close().catch(() => {});
          await this.end(provider, s.lease);
        }),
      );
    }
    return { rungs, stopReason, admission: provider.getAdmissionSnapshot().config };
  }

  /** (e2) live CoW clones of one source, forked in chunks of at most MAX_FORK_COUNT. */
  async cloneLadder() {
    const provider = this.provider("clones", { maxConcurrent: this.args.maxClones + 1 });
    const opened = await this.open(provider);
    if ("refused" in opened) throw new Error(`clone source refused: ${opened.refused}`);
    const clones: Lease[] = [];
    const rungs = [];
    let stopReason: string | null = null;
    try {
      await opened.control.navigate(`${this.fixtureOrigin}/proof`);
      const sourceProof = (await echo(opened.control)).proof;
      const sourcePid = this.pid(provider, opened.lease.leaseId);
      for (const target of CLONE_RUNGS.filter((n) => n <= this.args.maxClones)) {
        while (clones.length < target && !stopReason) {
          if (memAvailableMiB() < this.args.minAvailableMiB) {
            stopReason = `MemAvailable < ${this.args.minAvailableMiB} MiB`;
            break;
          }
          const chunk = Math.min(MAX_FORK_COUNT, target - clones.length);
          try {
            const leases = await provider.forkLease(opened.lease.leaseId, chunk, { principalId: PRINCIPAL });
            for (const lease of leases)
              clones.push({ lease, control: await provider.openControl(lease, "full") });
          } catch (error) {
            stopReason = `fork refused: ${errorText(error)}`;
          }
        }
        if (clones.length < target) break;
        const echoes = await Promise.allSettled(clones.map((c) => echo(c.control)));
        const verified = echoes.filter(
          (r) => r.status === "fulfilled" && r.value.proof === sourceProof,
        ).length;
        const clonePss = sumPss(
          clones.flatMap((c) => {
            const pid = this.pid(provider, c.lease.leaseId);
            return pid === null ? [] : [pid];
          }),
        );
        rungs.push({
          clones: clones.length,
          liveJsVerified: `${verified}/${clones.length}`,
          totalPssMiB: round(
            clonePss.totalPssMiB + (sourcePid === null ? 0 : (readPss(sourcePid)?.pssMiB ?? 0)),
          ),
          perClonePssMiB: clonePss.perVmPssMiB,
          memAvailableMiB: memAvailableMiB(),
        });
      }
    } finally {
      await Promise.all(clones.map((c) => this.end(provider, c)));
      await this.end(provider, opened);
    }
    return { rungs, stopReason };
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.providers.map((p) => p.close().catch(() => {})));
  }

  leakReport(firecrackerBaseline: number) {
    const trackedPids = this.providers.flatMap((p) => p.liveTrackedPids);
    const snapshotDirs = this.providers.flatMap((p) => p.liveSnapshotDirs);
    const snapshotFiles = listFiles(this.snapshotRoot);
    const shmPrefix = `belljar-fork-${process.pid}-`;
    const shmFiles =
      process.platform === "linux" && existsSync("/dev/shm")
        ? readdirSync("/dev/shm")
            .filter((entry) => entry.startsWith(shmPrefix))
            .flatMap((entry) => listFiles(join("/dev/shm", entry)))
        : [];
    const firecrackerPids = countProcesses("firecracker", true) - firecrackerBaseline;
    return {
      trackedPids: trackedPids.length,
      firecrackerPidsDelta: firecrackerPids,
      liveSnapshotDirs: snapshotDirs.length,
      snapshotFiles: snapshotFiles.length,
      shmFiles: shmFiles.length,
      clean:
        trackedPids.length === 0 &&
        firecrackerPids <= 0 &&
        snapshotDirs.length === 0 &&
        snapshotFiles.length === 0 &&
        shmFiles.length === 0,
    };
  }
}

/**
 * (f) Fetch-pause tax on local Chrome: guest Chrome has no SPKI pin plumbing, so loopback HTTPS runs on the
 * host engine. The pause is the same CDP round trip; in a microVM it also pays the vsock hop, so this is a floor.
 */
async function fetchPauseTax(iterations: number) {
  const certDir = mkdtempSync(join(tmpdir(), "belljar-bench-tls-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const spkiPin = execFileSync(
    "sh",
    [
      "-c",
      `openssl x509 -in "${certPath}" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`,
    ],
    { encoding: "utf8" },
  ).trim();
  const tlsServer = https.createServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    fixtureHandler,
  );
  const plainServer = http.createServer(fixtureHandler);
  await Promise.all([
    new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => plainServer.listen(0, "127.0.0.1", resolve)),
  ]);
  const httpsOrigin = `https://127.0.0.1:${(tlsServer.address() as AddressInfo).port}`;
  const httpOrigin = `http://127.0.0.1:${(plainServer.address() as AddressInfo).port}`;
  const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
  const variants = [
    { name: "https_fetch_paused", origin: httpsOrigin, followOffsiteRedirects: false },
    { name: "https_unpaused", origin: httpsOrigin, followOffsiteRedirects: true },
    { name: "http_baseline", origin: httpOrigin, followOffsiteRedirects: false },
  ];
  const results = [];
  try {
    for (const v of variants) {
      const session = await browser.open({
        egressPolicy: {
          allowLoopbackOrigins: [v.origin],
          spkiPins: [spkiPin],
          followOffsiteRedirects: v.followOffsiteRedirects,
        },
      });
      try {
        await session.goto(`${v.origin}/proof?n=50&r=warm`);
        const ms: number[] = [];
        for (let i = 0; i < iterations; i++) {
          const t0 = performance.now();
          await session.goto(`${v.origin}/proof?n=50&r=${v.name}-${i}`);
          ms.push(performance.now() - t0);
        }
        results.push({
          variant: v.name,
          subresources: 50,
          p50Ms: percentile(ms, 50),
          p95Ms: percentile(ms, 95),
        });
      } finally {
        await session.close();
      }
    }
  } finally {
    await browser.close();
    await Promise.all([
      new Promise<void>((resolve) => tlsServer.close(() => resolve())),
      new Promise<void>((resolve) => plainServer.close(() => resolve())),
    ]);
    rmSync(certDir, { recursive: true, force: true });
  }
  const paused = results.find((r) => r.variant === "https_fetch_paused")?.p50Ms ?? null;
  const unpaused = results.find((r) => r.variant === "https_unpaused")?.p50Ms ?? null;
  return {
    host: "local Chrome over loopback (lower bound for microVM)",
    results,
    taxP50Ms: paused !== null && unpaused !== null ? round(paused - unpaused) : null,
  };
}

type Report = Awaited<ReturnType<typeof runBench>>;

async function runBench(args: Args) {
  const manifest = JSON.parse(readFileSync(args.manifestPath, "utf8")) as SignedCohortManifest;
  const publicKeyPem = readFileSync(args.pubPath, "utf8");
  const fixture = http.createServer(fixtureHandler);
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  const firecrackerBaseline = countProcesses("firecracker", true);
  const chromeBaseline = countProcesses("chrome", false);
  const bench = new Bench(args, manifest, publicKeyPem, fixtureOrigin);
  const startedAt = new Date().toISOString();
  let speed = null;
  let active = null;
  let clones = null;
  let tax = null;
  try {
    speed = await bench.guarded("speed", () => bench.speed());
    active = await bench.guarded("active_ladder", () => bench.activeLadder());
    clones = await bench.guarded("clone_ladder", () => bench.cloneLadder());
    tax = await bench.guarded("fetch_pause_tax", () => fetchPauseTax(args.taxIterations));
  } finally {
    await bench.closeAll();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
  await sleep(500);
  const leaks = {
    ...bench.leakReport(firecrackerBaseline),
    chromePidsDelta: countProcesses("chrome", false) - chromeBaseline,
  };
  rmSync(bench.snapshotRoot, { recursive: true, force: true });
  return {
    startedAt,
    host: {
      kernel: execFileSync("uname", ["-r"], { encoding: "utf8" }).trim(),
      memTotalMiB: Math.floor(totalmem() / MIB),
      cores: availableParallelism(),
      guestMemMiB: args.memMib,
    },
    targets: TARGETS,
    speed,
    active,
    clones,
    tax,
    leaks: { ...leaks, clean: leaks.clean && leaks.chromePidsDelta <= 0 },
    errors: bench.errors,
  };
}

function markdown(r: Report): string {
  const v = (x: number | string | null | undefined, unit = "") =>
    x === null || x === undefined ? "n/a" : `${x}${unit}`;
  const mark = (x: number | null | undefined, target: number) =>
    x === null || x === undefined ? "" : x <= target ? " ✅" : " ❌";
  const lines = [
    `# KVM speed and density benchmark (${r.startedAt})`,
    "",
    `Host: kernel ${r.host.kernel}, ${r.host.memTotalMiB} MiB RAM, ${r.host.cores} cores, guest ${r.host.guestMemMiB} MiB.`,
    "",
    "## Clock sync (±5 s)",
    "| Mode | Skew ms | OK |",
    "|---|---|---|",
    ...(r.speed?.clocks ?? []).map((c) => `| ${c.mode} | ${c.skewMs} | ${c.ok ? "✅" : "❌"} |`),
  ];
  const wp = r.speed?.warmPool;
  if (r.speed && wp) {
    lines.push(
      "",
      "## Warm base_snapshot pool",
      `- Base snapshot build: ${r.speed.baseSnapshotBuildMs} ms; warm VMs after warmup: ${wp.warmAfterWarmup}; checkouts that consumed a warm VM: ${wp.warmConsumedPerCheckout}`,
      `- Checkout p50/p95: ${v(wp.checkoutP50Ms, " ms")}${mark(wp.checkoutP50Ms, TARGETS.checkoutP50Ms)} / ${v(wp.checkoutP95Ms, " ms")}`,
      `- Refill p50/p95: ${v(wp.refillP50Ms, " ms")}${mark(wp.refillP50Ms, TARGETS.refillMs)} / ${v(wp.refillP95Ms, " ms")} (${wp.refillSamples} samples)`,
      `- Guest Chrome launch p50 (PREWARM): ${v(wp.guestChromeLaunchP50Ms, " ms")}; blank-target preattach p50: ${v(wp.guestPreattachP50Ms, " ms")}`,
      `- Active lease PSS: ${v(wp.activeLeasePss?.pssMiB, " MiB")}; warm pool PSS: ${v(wp.warmPoolPss?.totalPssMiB, " MiB")}`,
    );
  }
  const fk = r.speed?.fork;
  if (fk) {
    lines.push(
      "",
      "## forkLease(id, 2)",
      `- Wall: ${fk.wallMs} ms${mark(fk.wallMs, TARGETS.forkWallMs)}; source reattached: ${fk.sourceReattached ? "✅" : "❌"}`,
      ...fk.clones.map(
        (c, i) =>
          `- Clone ${i + 1}: restore ${v(c.restoreMs, " ms")}, PSS ${v(c.pss?.pssMiB, " MiB")}, CoW (Shared_Clean+Private_Dirty) ${v(c.cowMiB, " MiB")}, __FORK_PROOF ${c.proofSurvived ? "✅" : "❌"}`,
      ),
    );
  }
  const hb = r.speed?.hibernate;
  if (hb) {
    lines.push(
      "",
      "## Hibernate and resume",
      `- Hibernate: ${hb.hibernateMs} ms${mark(hb.hibernateMs, TARGETS.hibernateMs)}; mem.bin allocated ${v(hb.memBinAllocatedMiB, " MiB")}${mark(hb.memBinAllocatedMiB, TARGETS.hibernateAllocatedMiB)} of ${v(hb.memBinLogicalMiB, " MiB")} logical`,
      `- RAM while sleeping: ${hb.ramWhileSleepingMiB} MiB; resume ${hb.resumeMs} ms; __FORK_PROOF ${hb.proofSurvived ? "✅" : "❌"}`,
    );
  }
  if (r.active) {
    lines.push(
      "",
      "## Active base_snapshot ladder",
      "| Sessions | Failures | Total PSS MiB | Per-VM PSS MiB | MemAvailable MiB | goto+snapshot p50 | p95 |",
      "|---|---|---|---|---|---|---|",
      ...r.active.rungs.map(
        (x) =>
          `| ${x.sessions} | ${x.failures} | ${x.totalPssMiB} | ${v(x.perVmPssMiB)} | ${x.memAvailableMiB} | ${v(x.gotoSnapshotP50Ms, " ms")} | ${v(x.gotoSnapshotP95Ms, " ms")} |`,
      ),
      `Stopped: ${r.active.stopReason ?? "reached max rung"}. Admission host ${r.active.admission.hostMemoryMiB} MiB / ${r.active.admission.hostPhysicalCores} cores.`,
    );
  }
  if (r.clones) {
    lines.push(
      "",
      "## Live CoW clone ladder",
      "| Clones | Live JS verified | Total PSS MiB | Per-clone PSS MiB | MemAvailable MiB |",
      "|---|---|---|---|---|",
      ...r.clones.rungs.map(
        (x) =>
          `| ${x.clones} | ${x.liveJsVerified} | ${x.totalPssMiB} | ${v(x.perClonePssMiB)} | ${x.memAvailableMiB} |`,
      ),
      `Stopped: ${r.clones.stopReason ?? "reached max rung"}.`,
    );
  }
  if (r.tax) {
    lines.push(
      "",
      `## Fetch-pause tax (${r.tax.host})`,
      "| Variant | 50 subresources p50 | p95 |",
      "|---|---|---|",
      ...r.tax.results.map((x) => `| ${x.variant} | ${v(x.p50Ms, " ms")} | ${v(x.p95Ms, " ms")} |`),
      `Tax p50 (paused − unpaused HTTPS): ${v(r.tax.taxP50Ms, " ms")}`,
    );
  }
  lines.push(
    "",
    "## Cleanup",
    `Tracked VMM PIDs ${r.leaks.trackedPids}, firecracker delta ${r.leaks.firecrackerPidsDelta}, chrome delta ${r.leaks.chromePidsDelta}, live snapshot dirs ${r.leaks.liveSnapshotDirs}, snapshot files ${r.leaks.snapshotFiles}: ${r.leaks.clean ? "✅ clean" : "❌ LEAK"}`,
  );
  if (r.errors.length) lines.push("", "## Errors", ...r.errors.map((e) => `- ${e.phase}: ${e.error}`));
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<number> {
  const args = parseCli(Bun.argv.slice(2));
  if (process.platform !== "linux" || process.arch !== "x64") {
    console.error(
      `bench-kvm-density needs Linux x86_64 with /dev/kvm (current: ${process.platform} ${process.arch})`,
    );
    return 2;
  }
  accessSync("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK);
  const report = await runBench(args);
  mkdirSync(args.outDir, { recursive: true });
  const md = markdown(report);
  writeFileSync(join(args.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(args.outDir, "report.md"), md);
  process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : md);
  console.error(`wrote ${join(args.outDir, "report.md")} and report.json`);
  return report.leaks.clean && report.errors.length === 0 ? 0 : 1;
}

process.exitCode = await main();
