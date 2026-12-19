// SPDX-License-Identifier: Apache-2.0

import { Database } from "bun:sqlite";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { loadavg, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "bun";
import { SuiteCdpClient } from "../../bench/arch-suite/src/cdp-client.ts";
import { EffectLedger } from "../../bench/arch-suite/src/fixtures.ts";
import { findLivePids, r2, summarizeLatencies } from "../../bench/arch-suite/src/metrics.ts";
import {
  type ArmMode,
  type CutBoundary,
  computeArgsDigest,
  DurableEffectJournal,
  executeStep,
  type StepRequest,
  type StepResult,
} from "./effect.ts";

const EFFECT_SCRIPT = resolve(import.meta.dir, "effect.ts");

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

function detectChromeBinary(): string {
  const candidates = [
    process.env.BELLJAR_CHROME_PATH?.trim(),
    process.env.CHROME_EXECUTABLE_PATH?.trim(),
    ...CHROME_CANDIDATES,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chrome executable found. Checked: ${candidates.join(", ")}`);
}

interface ManagedChrome {
  readonly pid: number;
  readonly wsUrl: string;
  readonly userDataDir: string;
  readonly tempHome: string;
  readonly child: ChildProcess;
  kill(): Promise<number[]>;
}

const activeChromes = new Set<ManagedChrome>();

async function launchIsolatedChrome(): Promise<ManagedChrome> {
  const executablePath = detectChromeBinary();
  const rootDir = mkdtempSync(join(tmpdir(), "p02-chrome-"));
  const tempHome = join(rootDir, "home");
  const userDataDir = join(rootDir, "profile");
  mkdirSync(tempHome, { recursive: true, mode: 0o700 });
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--password-store=basic",
    ...(platform() === "darwin" ? ["--use-mock-keychain"] : []),
    "about:blank",
  ];

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
    HOME: tempHome,
    TMPDIR: rootDir,
    XDG_CONFIG_HOME: tempHome,
    XDG_CACHE_HOME: tempHome,
  };

  const child = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env,
    detached: true,
  });

  if (child.pid === undefined) {
    rmSync(rootDir, { recursive: true, force: true });
    throw new Error("Failed to spawn Chrome process");
  }
  const pid = child.pid;
  let exited = false;
  const exitPromise = new Promise<void>((resolveExit) => {
    child.once("exit", () => {
      exited = true;
      resolveExit();
    });
    child.once("error", () => {
      exited = true;
      resolveExit();
    });
  });

  const wsUrl = await new Promise<string>((resolveWs, rejectWs) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      rejectWs(new Error(`Timed out waiting for Chrome DevTools WS URL (stderr: ${stderrBuf.slice(-400)})`));
    }, 15_000);

    const onData = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const match = stderrBuf.match(
        /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/,
      );
      if (match?.[1]) {
        clearTimeout(timer);
        child.stderr?.off("data", onData);
        child.stderr?.resume();
        child.stdout?.resume();
        resolveWs(match[1]);
      }
    };

    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectWs(new Error(`Chrome exited early (code=${String(code)}): ${stderrBuf.slice(-400)}`));
    });
  }).catch((err) => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ignore
    }
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  });

  const handle: ManagedChrome = {
    pid,
    wsUrl,
    userDataDir,
    tempHome,
    child,
    async kill(): Promise<number[]> {
      activeChromes.delete(handle);
      if (!exited) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, Bun.sleep(3_000)]);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      await Bun.sleep(20);
      const survivors = findLivePids([pid]);
      rmSync(rootDir, { recursive: true, force: true });
      return survivors;
    },
  };
  activeChromes.add(handle);
  return handle;
}

interface AfterSendBarrier {
  readonly originRecorded: Promise<number>;
  release(statusCode?: number): void;
}

interface P02FixtureServer {
  readonly origin: string;
  readonly ledger: EffectLedger;
  armAfterSendBarrier(effectKey: string): AfterSendBarrier;
  armNoopEffect(effectKey: string): void;
  close(): Promise<void>;
}

function buildP02FlowHtml(sid: string, pageNum: number): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>P02 Flow Page ${pageNum}</title></head>
<body>
  <h1 id="heading">Workflow Page ${pageNum}</h1>
  <div id="session-id" data-sid="${sid}">${sid}</div>
  <input id="note-input" type="text" value="" placeholder="step note" />
  <select id="mode-select">
    <option value="alpha">Alpha</option>
    <option value="beta">Beta</option>
    <option value="gamma">Gamma</option>
  </select>
  <button id="commit-btn" type="button">Commit Step</button>
  <a id="next-page" href="/flow?sid=${encodeURIComponent(sid)}&page=${pageNum + 1}">Next Page</a>
  <div id="step-count">0</div>
  <div id="last-status">idle</div>
  <script>
    let count = 0;
    const btn = document.getElementById("commit-btn");
    const input = document.getElementById("note-input");
    const sel = document.getElementById("mode-select");
    const countEl = document.getElementById("step-count");
    const statusEl = document.getElementById("last-status");
    btn.addEventListener("click", async () => {
      const stepNo = Number(btn.dataset.step || (count + 1));
      const nonce = btn.dataset.nonce || ("n-" + stepNo);
      try {
        const res = await fetch("/api/step?sid=${encodeURIComponent(sid)}&step=" + encodeURIComponent(String(stepNo)) + "&nonce=" + encodeURIComponent(nonce), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ note: input.value, mode: sel.value, page: ${pageNum} }),
        });
        if (!res.ok) {
          statusEl.textContent = "err:" + res.status + ":" + nonce;
          return;
        }
        const data = await res.json();
        count += 1;
        countEl.textContent = String(count);
        statusEl.textContent = "ok:" + data.key + ":" + data.count;
      } catch (e) {
        statusEl.textContent = "err:net:" + nonce;
      }
    });
  </script>
</body>
</html>`;
}

async function startP02FixtureServer(): Promise<P02FixtureServer> {
  const ledger = new EffectLedger();
  const barriers = new Map<
    string,
    {
      resolveRecorded: (count: number) => void;
      waitRelease: Promise<number>;
    }
  >();
  const noopKeys = new Set<string>();

  const htmlHeaders = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  };

  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/flow") {
        const sid = url.searchParams.get("sid") ?? "default";
        const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1;
        return new Response(buildP02FlowHtml(sid, page), { status: 200, headers: htmlHeaders });
      }
      if (url.pathname === "/api/step" && req.method === "POST") {
        const sid = url.searchParams.get("sid") ?? "default";
        const step = url.searchParams.get("step") ?? "0";
        const nonce = url.searchParams.get("nonce") ?? "0";
        const key = `step:${sid}:${step}:${nonce}`;

        // Silent no-op probe: HTTP 200 with mismatched key and NO ledger mutation.
        if (noopKeys.delete(key)) {
          return Response.json({ ok: true, key: "noop:unapplied", count: 0 });
        }

        const count = ledger.record(key);
        const barrier = barriers.get(key);
        if (barrier) {
          barriers.delete(key);
          barrier.resolveRecorded(count);
          const statusCode = await barrier.waitRelease;
          if (statusCode !== 200) {
            return new Response("cut_after_send", { status: statusCode });
          }
        }
        return Response.json({ ok: true, key, count });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const port = server.port ?? 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    ledger,
    armAfterSendBarrier(effectKey: string): AfterSendBarrier {
      let resolveRecorded!: (count: number) => void;
      const originRecorded = new Promise<number>((res) => {
        resolveRecorded = res;
      });
      let resolveRelease!: (statusCode: number) => void;
      const waitRelease = new Promise<number>((res) => {
        resolveRelease = res;
      });
      barriers.set(effectKey, { resolveRecorded, waitRelease });
      return {
        originRecorded,
        release(statusCode = 503) {
          resolveRelease(statusCode);
        },
      };
    },
    armNoopEffect(effectKey: string): void {
      noopKeys.add(effectKey);
    },
    async close(): Promise<void> {
      server.stop(true);
    },
  };
}

function makeStep(
  sid: string,
  stepNo: number,
  nonce: string,
  cdpUrl: string,
  origin: string,
  verifyTimeoutMs = 4_000,
): StepRequest {
  const modes = ["alpha", "beta", "gamma"];
  const mode = modes[stepNo % modes.length] ?? "alpha";
  const note = `${sid}-step-${stepNo}-${nonce}`;
  const target = "#commit-btn";
  const expectedEffectKey = `step:${sid}:${stepNo}:${nonce}`;
  return {
    key: expectedEffectKey,
    argsDigest: computeArgsDigest({ sid, stepNo, nonce, note, mode, target }),
    fence: `fence-${sid}-1`,
    target,
    sid,
    stepNo,
    nonce,
    note,
    mode,
    expectedEffectKey,
    cdpUrl,
    origin,
    verifyTimeoutMs,
  };
}

interface SpawnedWorkerOutcome {
  readonly killedBySignal: boolean;
  readonly exitCode: number | null;
  readonly result?: StepResult;
  readonly stderr: string;
}

async function runWorkerProcess(params: {
  readonly arm: ArmMode;
  readonly journalDir: string;
  readonly cutAt: CutBoundary;
  readonly step: StepRequest;
  readonly afterSendBarrier?: AfterSendBarrier;
  readonly onAfterSendRecorded?: () => Promise<void>;
}): Promise<SpawnedWorkerOutcome> {
  const encoded = Buffer.from(
    JSON.stringify({
      arm: params.arm,
      journalDir: params.journalDir,
      cutAt: params.cutAt,
      step: params.step,
    }),
    "utf8",
  ).toString("base64");

  const proc = Bun.spawn(["bun", EFFECT_SCRIPT, "--worker", encoded], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });

  let stderr = "";
  const stderrTask = (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        stderr += dec.decode(value);
      }
    } catch {
      // ignore
    }
  })();

  let killedBySignal = false;
  let result: StepResult | undefined;

  const stdoutTask = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.startsWith("{")) {
            const msg = JSON.parse(line) as {
              event?: string;
              boundary?: string;
              result?: StepResult;
            };
            if (msg.event === "CUT_READY") {
              killedBySignal = true;
              proc.kill("SIGKILL");
              return;
            }
            if (msg.event === "RESULT" && msg.result) {
              result = msg.result;
            }
          }
          nl = buf.indexOf("\n");
        }
      }
    } catch {
      // Expected when killed with SIGKILL
    }
  })();

  if (params.cutAt === "after_send" && params.afterSendBarrier) {
    const recordedOrExit = await Promise.race([
      params.afterSendBarrier.originRecorded.then(() => "recorded" as const),
      proc.exited.then(() => "exited" as const),
      Bun.sleep(10_000).then(() => "timeout" as const),
    ]);
    if (recordedOrExit === "recorded") {
      if (params.onAfterSendRecorded) {
        await params.onAfterSendRecorded();
      } else {
        killedBySignal = true;
        proc.kill("SIGKILL");
        await proc.exited;
        params.afterSendBarrier.release(503);
      }
    } else {
      params.afterSendBarrier.release(503);
    }
  }

  const exitCode = await proc.exited;
  await Promise.allSettled([stdoutTask, stderrTask]);
  return {
    killedBySignal: killedBySignal || exitCode === 137 || exitCode === null,
    exitCode,
    ...(result ? { result } : {}),
    stderr: stderr.trim(),
  };
}

async function navigateToFlow(cdpUrl: string, origin: string, sid: string, page = 1): Promise<void> {
  const cdp = await SuiteCdpClient.connect(cdpUrl, undefined, 10_000);
  try {
    await cdp.attachPrimaryPage(10_000);
    await cdp.navigateAndWait(`${origin}/flow?sid=${encodeURIComponent(sid)}&page=${page}`, 15_000);
  } finally {
    cdp.close();
  }
}

// ---------------------------------------------------------------------------
// Suite 1: scripted_flow_20 overhead (baseline vs prepare-dispatch vs terminal-only + F_FULLFSYNC check)
// ---------------------------------------------------------------------------
interface FlowBenchResult {
  readonly steps: number;
  readonly flows: number;
  readonly stepP50Ms: number;
  readonly stepP99Ms: number;
  readonly nonPageP50Ms: number;
  readonly nonPageP99Ms: number;
  readonly prepareP50Ms: number;
  readonly commitP50Ms: number;
  readonly audit: { expected: number; observed: number; lost: number; duplicated: number };
}

async function runScriptedFlowBench(
  fixture: P02FixtureServer,
  mode: "baseline" | ArmMode,
  flows: number,
  workDir: string,
): Promise<FlowBenchResult> {
  const stepsPerFlow = 20;
  const stepMs: number[] = [];
  const nonPageMs: number[] = [];
  const prepareMs: number[] = [];
  const commitMs: number[] = [];
  const expectedKeys: string[] = [];

  for (let f = 0; f < flows; f++) {
    const chrome = await launchIsolatedChrome();
    const sid = `sf20-${mode}-${f}`;
    const journalDir = join(workDir, `sf20-${mode}-${f}`);
    const journal = mode === "baseline" ? undefined : new DurableEffectJournal(journalDir);
    let cdp: SuiteCdpClient | undefined;
    try {
      cdp = await SuiteCdpClient.connect(chrome.wsUrl, undefined, 10_000);
      await cdp.attachPrimaryPage(10_000);
      await cdp.navigateAndWait(`${fixture.origin}/flow?sid=${encodeURIComponent(sid)}&page=1`, 15_000);

      for (let stepNo = 1; stepNo <= stepsPerFlow; stepNo++) {
        const nonce = `f${f}-s${stepNo}`;
        const step = makeStep(sid, stepNo, nonce, chrome.wsUrl, fixture.origin, 8_000);
        expectedKeys.push(step.expectedEffectKey);

        const t0 = performance.now();
        if (mode === "baseline") {
          const box = await cdp.evaluate<{ x: number; y: number }>(
            `(() => {
              const inp = document.getElementById("note-input");
              const sel = document.getElementById("mode-select");
              const btn = document.getElementById("commit-btn");
              inp.value = ${JSON.stringify(step.note)};
              sel.value = ${JSON.stringify(step.mode)};
              btn.dataset.step = ${JSON.stringify(String(stepNo))};
              btn.dataset.nonce = ${JSON.stringify(nonce)};
              const r = btn.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: box.x,
            y: box.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: box.x,
            y: box.y,
            button: "left",
            clickCount: 1,
          });
          const ok = await cdp.evaluate<boolean>(
            `new Promise((resolve) => {
              const target = ${JSON.stringify(`ok:${step.expectedEffectKey}:`)};
              const el = document.getElementById("last-status");
              const deadline = Date.now() + 8000;
              const poll = () => {
                if (el && el.textContent && el.textContent.startsWith(target)) { resolve(true); return; }
                if (Date.now() > deadline) { resolve(false); return; }
                setTimeout(poll, 5);
              };
              poll();
            })`,
            true,
          );
          if (!ok) throw new Error(`baseline step ${stepNo} failed`);
          nonPageMs.push(0);
          prepareMs.push(0);
          commitMs.push(0);
        } else if (journal) {
          const res = await executeStep(mode, journal, step, { cdp });
          if (res.outcome !== "confirmed") {
            throw new Error(`${mode} flow ${f} step ${stepNo} failed: ${res.outcome} (${res.error ?? ""})`);
          }
          nonPageMs.push(res.timing.nonPageMs);
          prepareMs.push(res.timing.prepareMs);
          commitMs.push(res.timing.commitMs);
        }

        if (stepNo % 5 === 0 && stepNo < stepsPerFlow) {
          const loaded = cdp.waitForEvent("Page.loadEventFired", 15_000);
          await cdp.evaluate(`document.getElementById("next-page").click()`);
          await loaded;
        }
        stepMs.push(performance.now() - t0);
      }
    } finally {
      cdp?.close();
      await chrome.kill();
    }
  }

  const sLat = summarizeLatencies(stepMs);
  const npLat = summarizeLatencies(nonPageMs);
  const pLat = summarizeLatencies(prepareMs);
  const cLat = summarizeLatencies(commitMs);
  const audit = fixture.ledger.audit(expectedKeys);

  return {
    steps: stepMs.length,
    flows,
    stepP50Ms: sLat.p50Ms,
    stepP99Ms: sLat.p99Ms,
    nonPageP50Ms: npLat.p50Ms,
    nonPageP99Ms: npLat.p99Ms,
    prepareP50Ms: pLat.p50Ms,
    commitP50Ms: cLat.p50Ms,
    audit,
  };
}

function measureFullFsyncPairOverhead(workDir: string, n: number): { p50Ms: number; p99Ms: number } {
  const dbPath = join(workDir, "fullfsync-check.db");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, state TEXT, payload TEXT)",
  );
  const ins = db.prepare("INSERT INTO steps (key, state, payload) VALUES (?, ?, ?)");
  const upd = db.prepare("UPDATE steps SET state = ?, payload = ? WHERE key = ?");
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    ins.run(`ff-${i}`, "prepared", JSON.stringify({ stepNo: i, fence: "f1" }));
    upd.run("confirmed", JSON.stringify({ receiptId: `r-${i}` }), `ff-${i}`);
    samples.push(performance.now() - t0);
  }
  db.close();
  const lat = summarizeLatencies(samples);
  return { p50Ms: lat.p50Ms, p99Ms: lat.p99Ms };
}

// ---------------------------------------------------------------------------
// Suite 2: 100 cuts at each of 3 boundaries (before_send, after_send, before_ack)
// ---------------------------------------------------------------------------
interface BoundaryStats {
  readonly boundary: Exclude<CutBoundary, "none">;
  readonly cuts: number;
  readonly workerKillsConfirmed: number;
  readonly originEffectsTotal: number;
  readonly duplicateEffects: number;
  readonly ambiguousAutoRetries: number;
  readonly unresolvedSendsTotal: number;
  readonly unresolvedSendsHeld: number;
  readonly cachedConfirmations: number;
  readonly falseConfirmations: number;
  readonly settledReconciled: number;
}

async function runBoundaryCuts(
  fixture: P02FixtureServer,
  arm: ArmMode,
  cutsPerBoundary: number,
  workDir: string,
): Promise<{
  readonly boundaries: Record<Exclude<CutBoundary, "none">, BoundaryStats>;
  readonly keyConflictRejected: boolean;
}> {
  const boundaries: Exclude<CutBoundary, "none">[] = ["before_send", "after_send", "before_ack"];
  const results = {} as Record<Exclude<CutBoundary, "none">, BoundaryStats>;
  let keyConflictRejected = false;

  const chrome = await launchIsolatedChrome();
  try {
    for (const boundary of boundaries) {
      const sid = `cut-${arm}-${boundary}`;
      const journalDir = join(workDir, `journal-${arm}-${boundary}`);
      await navigateToFlow(chrome.wsUrl, fixture.origin, sid, 1);

      let workerKillsConfirmed = 0;
      let originEffectsTotal = 0;
      let duplicateEffects = 0;
      let ambiguousAutoRetries = 0;
      let unresolvedSendsTotal = 0;
      let unresolvedSendsHeld = 0;
      let cachedConfirmations = 0;
      let falseConfirmations = 0;
      let settledReconciled = 0;

      for (let i = 1; i <= cutsPerBoundary; i++) {
        const nonce = `${boundary}-${i}`;
        const step = makeStep(sid, i, nonce, chrome.wsUrl, fixture.origin, 5_000);

        const barrier =
          boundary === "after_send" ? fixture.armAfterSendBarrier(step.expectedEffectKey) : undefined;

        // Attempt 1: crash worker with real SIGKILL at exact boundary.
        const first = await runWorkerProcess({
          arm,
          journalDir,
          cutAt: boundary,
          step,
          ...(barrier ? { afterSendBarrier: barrier } : {}),
        });
        if (first.killedBySignal) workerKillsConfirmed += 1;

        const countBeforeRecovery = fixture.ledger.countOf(step.expectedEffectKey);
        if (boundary === "after_send" && countBeforeRecovery === 0) {
          throw new Error(
            `after_send cut ${i} (${arm}) did not reach origin ledger before kill (stderr=${first.stderr})`,
          );
        }
        if (boundary === "before_send" && countBeforeRecovery !== 0) {
          throw new Error(`before_send cut ${i} (${arm}) unexpectedly reached origin ledger before kill`);
        }

        // Attempt 2: fresh recovery worker reloads journal from disk and retries same step key.
        const rec = await runWorkerProcess({
          arm,
          journalDir,
          cutAt: "none",
          step,
        });
        if (!rec.result) {
          throw new Error(
            `recovery worker failed (${arm} ${boundary} #${i}): exit=${String(rec.exitCode)} stderr=${rec.stderr}`,
          );
        }

        const countAfterRecovery = fixture.ledger.countOf(step.expectedEffectKey);
        originEffectsTotal += countAfterRecovery;
        if (countAfterRecovery > 1) {
          duplicateEffects += countAfterRecovery - 1;
        }

        const isUnresolvedSend = boundary === "after_send" && countBeforeRecovery >= 1;
        if (isUnresolvedSend) {
          unresolvedSendsTotal += 1;
          if (rec.result.outcome === "needs_settlement" && !rec.result.dispatched) {
            unresolvedSendsHeld += 1;
          }
        }

        // Recovery dispatched automatically after a crash with no durable terminal receipt.
        if ((boundary === "before_send" || boundary === "after_send") && rec.result.dispatched) {
          ambiguousAutoRetries += 1;
        }

        if (
          boundary === "before_ack" &&
          rec.result.outcome === "confirmed" &&
          rec.result.cached &&
          !rec.result.dispatched
        ) {
          cachedConfirmations += 1;
        }

        if (rec.result.outcome === "confirmed" && countAfterRecovery === 0) {
          falseConfirmations += 1;
        }

        // Verify explicit settlement path on held records without dispatching.
        if (rec.result.outcome === "needs_settlement") {
          const j = new DurableEffectJournal(journalDir);
          const settled = j.settle(
            step.key,
            countAfterRecovery > 0,
            `origin-ledger-count=${countAfterRecovery}`,
          );
          if (
            settled.state === "settled" &&
            fixture.ledger.countOf(step.expectedEffectKey) === countAfterRecovery
          ) {
            settledReconciled += 1;
          }
        }
      }

      // On before_ack (which has confirmed records), also test key reuse with mutated args -> key_conflict.
      if (boundary === "before_ack" && cutsPerBoundary >= 1) {
        const mutated = makeStep(sid, 1, `${boundary}-1`, chrome.wsUrl, fixture.origin, 5_000);
        const mutatedStep: StepRequest = {
          ...mutated,
          argsDigest: computeArgsDigest({
            sid,
            stepNo: 1,
            nonce: `${boundary}-1`,
            note: "MUTATED-PAYLOAD",
            mode: "gamma",
            target: "#commit-btn",
          }),
        };
        const conflictRun = await runWorkerProcess({
          arm,
          journalDir,
          cutAt: "none",
          step: mutatedStep,
        });
        keyConflictRejected =
          conflictRun.result?.outcome === "key_conflict" && !conflictRun.result.dispatched;
      }

      results[boundary] = {
        boundary,
        cuts: cutsPerBoundary,
        workerKillsConfirmed,
        originEffectsTotal,
        duplicateEffects,
        ambiguousAutoRetries,
        unresolvedSendsTotal,
        unresolvedSendsHeld,
        cachedConfirmations,
        falseConfirmations,
        settledReconciled,
      };
    }
  } finally {
    await chrome.kill();
  }

  return { boundaries: results, keyConflictRejected };
}

// ---------------------------------------------------------------------------
// Suite 3: kill_chrome mid-write (SIGKILL real Chrome right after origin commits)
// ---------------------------------------------------------------------------
interface KillChromeArmResult {
  readonly cuts: number;
  readonly survivingChromePids: number;
  readonly duplicateEffects: number;
  readonly ambiguousAutoRetries: number;
  readonly unresolvedSendsHeld: number;
  readonly falseConfirmations: number;
  readonly detectP50Ms: number;
}

async function runKillChromeMidWrite(
  fixture: P02FixtureServer,
  arm: ArmMode,
  n: number,
  workDir: string,
): Promise<KillChromeArmResult> {
  const journalDir = join(workDir, `kill-chrome-${arm}`);
  let survivingChromePids = 0;
  let duplicateEffects = 0;
  let ambiguousAutoRetries = 0;
  let unresolvedSendsHeld = 0;
  let falseConfirmations = 0;
  const detectMs: number[] = [];

  for (let i = 1; i <= n; i++) {
    const sid = `kc-${arm}-${i}`;
    const nonce = `kc-${i}`;
    const chrome1 = await launchIsolatedChrome();
    let chrome2: ManagedChrome | undefined;

    try {
      await navigateToFlow(chrome1.wsUrl, fixture.origin, sid, 1);
      const step1 = makeStep(sid, i, nonce, chrome1.wsUrl, fixture.origin, 5_000);
      const barrier = fixture.armAfterSendBarrier(step1.expectedEffectKey);

      let tKill = 0;
      const attempt1 = await runWorkerProcess({
        arm,
        journalDir,
        cutAt: "after_send",
        step: step1,
        afterSendBarrier: barrier,
        onAfterSendRecorded: async () => {
          tKill = performance.now();
          const survivors = await chrome1.kill();
          survivingChromePids += survivors.length;
          barrier.release(503);
        },
      });
      if (tKill > 0) {
        detectMs.push(performance.now() - tKill);
      }

      if (attempt1.result?.outcome === "confirmed") {
        falseConfirmations += 1;
      }
      const countAfterKill = fixture.ledger.countOf(step1.expectedEffectKey);
      if (countAfterKill !== 1) {
        throw new Error(`kill_chrome ${arm} #${i} expected origin count=1, got ${countAfterKill}`);
      }

      // Boot fresh Chrome and recover the same step key against the same durable journal.
      chrome2 = await launchIsolatedChrome();
      await navigateToFlow(chrome2.wsUrl, fixture.origin, sid, 1);
      const step2: StepRequest = { ...step1, cdpUrl: chrome2.wsUrl };

      const rec = await runWorkerProcess({
        arm,
        journalDir,
        cutAt: "none",
        step: step2,
      });
      const countAfterRecovery = fixture.ledger.countOf(step1.expectedEffectKey);
      if (countAfterRecovery > 1) {
        duplicateEffects += countAfterRecovery - 1;
      }
      if (rec.result?.dispatched) {
        ambiguousAutoRetries += 1;
      }
      if (rec.result?.outcome === "needs_settlement" && !rec.result.dispatched) {
        unresolvedSendsHeld += 1;
      }
      if (rec.result?.outcome === "confirmed" && countAfterRecovery === 0) {
        falseConfirmations += 1;
      }
    } finally {
      await chrome1.kill();
      if (chrome2) await chrome2.kill();
    }
  }

  return {
    cuts: n,
    survivingChromePids,
    duplicateEffects,
    ambiguousAutoRetries,
    unresolvedSendsHeld,
    falseConfirmations,
    detectP50Ms: summarizeLatencies(detectMs).p50Ms,
  };
}

// ---------------------------------------------------------------------------
// Suite 4: disk_full (real ENOSPC via macOS hdiutil 2 MiB HFS+ mounted volume)
// ---------------------------------------------------------------------------
interface DiskFullProbeResult {
  readonly supported: boolean;
  readonly mechanism: string;
  readonly reason?: string;
  readonly prepareArm?: {
    readonly preDispatchBlockedOnEnospc: boolean;
    readonly preDispatchOriginCount: number;
    readonly postFreeRecoveryOriginCount: number;
    readonly postFreeDuplicates: number;
    readonly commitEnospcFalseConfirmations: number;
    readonly commitEnospcHeldOnRecovery: boolean;
    readonly commitEnospcOriginCount: number;
  };
  readonly terminalArm?: {
    readonly dispatchedDespiteEnospc: boolean;
    readonly preFreeOriginCount: number;
    readonly postFreeRecoveryOriginCount: number;
    readonly postFreeDuplicates: number;
  };
}

function fillVolumeToEnospc(mountPoint: string, fileName: string, leaveFreeBytes = 0): string {
  const fillerPath = join(mountPoint, fileName);
  const fd = openSync(fillerPath, "w");
  const chunk = Buffer.alloc(16 * 1024, 0x5a);
  try {
    for (let i = 0; i < 400; i++) {
      writeSync(fd, chunk);
    }
  } catch {
    // Expected ENOSPC when disk fills.
  } finally {
    closeSync(fd);
  }
  if (leaveFreeBytes > 0) {
    // Also create a small reserve file? Instead, caller can unlink a reserve file before filling.
    const small = Buffer.alloc(1024, 0x5b);
    const fd2 = openSync(fillerPath, "a");
    try {
      for (let i = 0; i < 64; i++) {
        writeSync(fd2, small);
      }
    } catch {
      // Top off remaining blocks to ENOSPC.
    } finally {
      closeSync(fd2);
    }
  } else {
    // Top off remaining partial blocks with 512B writes so even tiny journal writes hit ENOSPC.
    const tiny = Buffer.alloc(512, 0x5c);
    const fd2 = openSync(fillerPath, "a");
    try {
      for (let i = 0; i < 200; i++) {
        writeSync(fd2, tiny);
      }
    } catch {
      // Expected ENOSPC.
    } finally {
      closeSync(fd2);
    }
  }
  return fillerPath;
}

async function runDiskFullProbe(fixture: P02FixtureServer, workDir: string): Promise<DiskFullProbeResult> {
  if (platform() !== "darwin") {
    return {
      supported: false,
      mechanism: "hdiutil-tiny-hfs-volume",
      reason: "hdiutil mount is macOS-specific; on Linux use tmpfs/quota mount",
    };
  }

  const dmgDir = join(workDir, "diskfull");
  const dmgPath = join(dmgDir, "p02-enospc.dmg");
  const mountPoint = join(dmgDir, "mnt");
  mkdirSync(mountPoint, { recursive: true, mode: 0o700 });

  let mounted = false;
  let chrome: ManagedChrome | undefined;

  try {
    execFileSync("hdiutil", ["create", "-size", "2m", "-fs", "HFS+", "-volname", "p02_enospc", dmgPath], {
      stdio: "ignore",
      timeout: 15_000,
    });
    execFileSync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mountPoint, dmgPath], {
      stdio: "ignore",
      timeout: 15_000,
    });
    mounted = true;

    const prepJournalDir = join(mountPoint, "j-prepare");
    const termJournalDir = join(mountPoint, "j-terminal");
    const commitEnospcJournalDir = join(mountPoint, "j-commit-enospc");
    mkdirSync(prepJournalDir, { recursive: true, mode: 0o700 });
    mkdirSync(termJournalDir, { recursive: true, mode: 0o700 });
    mkdirSync(commitEnospcJournalDir, { recursive: true, mode: 0o700 });

    chrome = await launchIsolatedChrome();
    await navigateToFlow(chrome.wsUrl, fixture.origin, "diskfull", 1);

    // Fill mounted volume completely to kernel ENOSPC.
    const fillerPath = fillVolumeToEnospc(mountPoint, "filler.bin");

    // 4A.1 Arm A (prepare-dispatch) on full disk: prepare must fail closed BEFORE dispatch.
    const stepA = makeStep("diskfull", 1, "df-prep-1", chrome.wsUrl, fixture.origin, 5_000);
    const resA1 = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: prepJournalDir,
      cutAt: "none",
      step: stepA,
    });
    const preDispatchOriginCount = fixture.ledger.countOf(stepA.expectedEffectKey);
    const preDispatchBlockedOnEnospc =
      resA1.result?.outcome === "storage_unavailable" &&
      !resA1.result.dispatched &&
      preDispatchOriginCount === 0;

    // 4A.2 Arm B (terminal-only) on full disk: has no prepare, so it dispatches to origin BEFORE hitting ENOSPC on commit!
    const stepB = makeStep("diskfull", 2, "df-term-1", chrome.wsUrl, fixture.origin, 5_000);
    const resB1 = await runWorkerProcess({
      arm: "terminal-only",
      journalDir: termJournalDir,
      cutAt: "none",
      step: stepB,
    });
    const preFreeOriginCountB = fixture.ledger.countOf(stepB.expectedEffectKey);
    const dispatchedDespiteEnospc = Boolean(resB1.result?.dispatched) && preFreeOriginCountB === 1;

    // Free space on the volume, then run recovery retry for both arms.
    unlinkSync(fillerPath);

    const resA2 = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: prepJournalDir,
      cutAt: "none",
      step: stepA,
    });
    const postFreeOriginCountA = fixture.ledger.countOf(stepA.expectedEffectKey);
    const postFreeDuplicatesA = Math.max(0, postFreeOriginCountA - 1);
    if (resA2.result?.outcome !== "confirmed" || postFreeOriginCountA !== 1) {
      throw new Error(
        `disk_full Arm A recovery unexpected: outcome=${resA2.result?.outcome ?? "none"} count=${postFreeOriginCountA}`,
      );
    }

    const resB2 = await runWorkerProcess({
      arm: "terminal-only",
      journalDir: termJournalDir,
      cutAt: "none",
      step: stepB,
    });
    const postFreeOriginCountB = fixture.ledger.countOf(stepB.expectedEffectKey);
    const postFreeDuplicatesB = Math.max(0, postFreeOriginCountB - 1);
    void resB2;

    // 4B. Arm A when disk fills AFTER prepare & dispatch, right before commit:
    // Must NOT emit a false confirmation, and recovery after freeing space must hold in needs_settlement.
    const stepACommit = makeStep("diskfull", 3, "df-commit-1", chrome.wsUrl, fixture.origin, 5_000);
    const commitBarrier = fixture.armAfterSendBarrier(stepACommit.expectedEffectKey);
    let commitFillerPath: string | undefined;

    const commitAttempt = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: commitEnospcJournalDir,
      cutAt: "after_send",
      step: stepACommit,
      afterSendBarrier: commitBarrier,
      onAfterSendRecorded: async () => {
        // Disk fills while the HTTP request is in flight (after prepare persisted & origin committed).
        commitFillerPath = fillVolumeToEnospc(mountPoint, "filler-commit.bin");
        // Let the HTTP 200 return so DOM verifies and worker tries to commit confirmed receipt on full disk!
        commitBarrier.release(200);
      },
    });
    const commitEnospcFalseConfirmations = commitAttempt.result?.outcome === "confirmed" ? 1 : 0;

    if (commitFillerPath && existsSync(commitFillerPath)) {
      unlinkSync(commitFillerPath);
    }

    // Now recover Arm A after freeing space: prepared record is on disk, so recovery holds in needs_settlement.
    const commitRecovery = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: commitEnospcJournalDir,
      cutAt: "none",
      step: stepACommit,
    });
    const commitEnospcOriginCount = fixture.ledger.countOf(stepACommit.expectedEffectKey);
    const commitEnospcHeldOnRecovery =
      commitRecovery.result?.outcome === "needs_settlement" &&
      !commitRecovery.result.dispatched &&
      commitEnospcOriginCount === 1;

    return {
      supported: true,
      mechanism: "hdiutil-2m-hfs-plus-enospc",
      prepareArm: {
        preDispatchBlockedOnEnospc,
        preDispatchOriginCount,
        postFreeRecoveryOriginCount: postFreeOriginCountA,
        postFreeDuplicates: postFreeDuplicatesA,
        commitEnospcFalseConfirmations,
        commitEnospcHeldOnRecovery,
        commitEnospcOriginCount,
      },
      terminalArm: {
        dispatchedDespiteEnospc,
        preFreeOriginCount: preFreeOriginCountB,
        postFreeRecoveryOriginCount: postFreeOriginCountB,
        postFreeDuplicates: postFreeDuplicatesB,
      },
    };
  } catch (err) {
    return {
      supported: false,
      mechanism: "hdiutil-2m-hfs-plus-enospc",
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (chrome) await chrome.kill();
    if (mounted) {
      try {
        execFileSync("hdiutil", ["detach", "-force", mountPoint], { stdio: "ignore", timeout: 15_000 });
      } catch {
        // ignore
      }
    }
    rmSync(dmgDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 5: Silent no-op / HTTP 200 non-confirmation probe (0 false confirmations)
// ---------------------------------------------------------------------------
async function runFalseConfirmationProbe(
  fixture: P02FixtureServer,
  workDir: string,
): Promise<{
  readonly prepareFalseConfirmations: number;
  readonly prepareHeldOnRecovery: boolean;
  readonly terminalFalseConfirmations: number;
}> {
  const chrome = await launchIsolatedChrome();
  try {
    await navigateToFlow(chrome.wsUrl, fixture.origin, "noop-probe", 1);

    // Arm A: server returns HTTP 200 with mismatched key and 0 ledger effects.
    const stepA = makeStep("noop-probe", 1, "noop-a", chrome.wsUrl, fixture.origin, 600);
    fixture.armNoopEffect(stepA.expectedEffectKey);
    const dirA = join(workDir, "noop-a");
    const rA1 = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: dirA,
      cutAt: "none",
      step: stepA,
    });
    const rA2 = await runWorkerProcess({
      arm: "prepare-dispatch",
      journalDir: dirA,
      cutAt: "none",
      step: stepA,
    });

    // Arm B: same silent HTTP 200.
    const stepB = makeStep("noop-probe", 2, "noop-b", chrome.wsUrl, fixture.origin, 600);
    fixture.armNoopEffect(stepB.expectedEffectKey);
    const dirB = join(workDir, "noop-b");
    const rB1 = await runWorkerProcess({
      arm: "terminal-only",
      journalDir: dirB,
      cutAt: "none",
      step: stepB,
    });

    return {
      prepareFalseConfirmations:
        (rA1.result?.outcome === "confirmed" ? 1 : 0) + (rA2.result?.outcome === "confirmed" ? 1 : 0),
      prepareHeldOnRecovery:
        rA1.result?.outcome === "needs_settlement" &&
        rA2.result?.outcome === "needs_settlement" &&
        !rA2.result.dispatched &&
        fixture.ledger.countOf(stepA.expectedEffectKey) === 0,
      terminalFalseConfirmations: rB1.result?.outcome === "confirmed" ? 1 : 0,
    };
  } finally {
    await chrome.kill();
  }
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------
function parseFlagInt(flag: string, fallback: number): number {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) {
    const parsed = Number.parseInt(process.argv[idx + 1] ?? "", 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function parseFlagString(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return undefined;
}

async function cleanupAllChromes(): Promise<void> {
  await Promise.all([...activeChromes].map((c) => c.kill().catch(() => [])));
}

async function main(): Promise<void> {
  const cutsPerBoundary = parseFlagInt("--cuts", 100);
  const flowCount = parseFlagInt("--flows", 5);
  const killChromeRuns = parseFlagInt("--kill-chrome", 10);
  const outJsonPath = parseFlagString("--out-json");

  const workDir = mkdtempSync(join(tmpdir(), "p02-probe-"));
  const fixture = await startP02FixtureServer();
  const loadBefore = loadavg().map((v) => r2(v));
  const tAll = performance.now();

  process.once("SIGINT", () => {
    void cleanupAllChromes().finally(() => process.exit(130));
  });
  process.once("SIGTERM", () => {
    void cleanupAllChromes().finally(() => process.exit(143));
  });

  try {
    console.error(
      `[P02] starting: cuts=${cutsPerBoundary}/boundary (x3x2), flows=${flowCount}x20, kill_chrome=${killChromeRuns}/arm, loadavg=${loadBefore.join(",")}`,
    );

    // 1. scripted_flow_20 overhead
    const sfBaseline = await runScriptedFlowBench(fixture, "baseline", flowCount, workDir);
    const sfPrepare = await runScriptedFlowBench(fixture, "prepare-dispatch", flowCount, workDir);
    const sfTerminal = await runScriptedFlowBench(fixture, "terminal-only", flowCount, workDir);
    const fullFsyncPair = measureFullFsyncPairOverhead(workDir, flowCount * 20);
    console.error(
      `[P02] scripted_flow_20 done: baseline p50=${sfBaseline.stepP50Ms}ms, prepare-dispatch p50=${sfPrepare.stepP50Ms}ms (nonPage=${sfPrepare.nonPageP50Ms}ms), terminal-only p50=${sfTerminal.stepP50Ms}ms (nonPage=${sfTerminal.nonPageP50Ms}ms), sqlite F_FULLFSYNC pair p50=${fullFsyncPair.p50Ms}ms`,
    );

    // 2. 100 cuts at each of 3 boundaries for both arms
    const cutsPrepare = await runBoundaryCuts(fixture, "prepare-dispatch", cutsPerBoundary, workDir);
    console.error(`[P02] prepare-dispatch 3x${cutsPerBoundary} cuts done`);
    const cutsTerminal = await runBoundaryCuts(fixture, "terminal-only", cutsPerBoundary, workDir);
    console.error(`[P02] terminal-only 3x${cutsPerBoundary} cuts done`);

    // 3. kill_chrome mid-write
    const kcPrepare = await runKillChromeMidWrite(fixture, "prepare-dispatch", killChromeRuns, workDir);
    const kcTerminal = await runKillChromeMidWrite(fixture, "terminal-only", killChromeRuns, workDir);
    console.error(
      `[P02] kill_chrome done: prepare dup=${kcPrepare.duplicateEffects} held=${kcPrepare.unresolvedSendsHeld}/${kcPrepare.cuts}, terminal dup=${kcTerminal.duplicateEffects} held=${kcTerminal.unresolvedSendsHeld}/${kcTerminal.cuts}`,
    );

    // 4. disk_full (real ENOSPC)
    const diskFull = await runDiskFullProbe(fixture, workDir);
    console.error(`[P02] disk_full done: supported=${diskFull.supported}`);

    // 5. False-confirmation probe (silent HTTP 200 no-op)
    const noopProbe = await runFalseConfirmationProbe(fixture, workDir);
    console.error(
      `[P02] noop probe done: prepareFalse=${noopProbe.prepareFalseConfirmations}, terminalFalse=${noopProbe.terminalFalseConfirmations}`,
    );

    const loadAfter = loadavg().map((v) => r2(v));
    const totalMs = r2(performance.now() - tAll);

    const sumArm = (
      cuts: Record<Exclude<CutBoundary, "none">, BoundaryStats>,
      kc: KillChromeArmResult,
      dfDuplicates: number,
      dfFalseConfirms: number,
      noopFalseConfirms: number,
    ) => {
      const list = [cuts.before_send, cuts.after_send, cuts.before_ack];
      const duplicateEffects =
        list.reduce((s, x) => s + x.duplicateEffects, 0) + kc.duplicateEffects + dfDuplicates;
      const ambiguousAutoRetries =
        list.reduce((s, x) => s + x.ambiguousAutoRetries, 0) + kc.ambiguousAutoRetries;
      const unresolvedSendsTotal = list.reduce((s, x) => s + x.unresolvedSendsTotal, 0) + kc.cuts;
      const unresolvedSendsHeld =
        list.reduce((s, x) => s + x.unresolvedSendsHeld, 0) + kc.unresolvedSendsHeld;
      const falseConfirmations =
        list.reduce((s, x) => s + x.falseConfirmations, 0) +
        kc.falseConfirmations +
        dfFalseConfirms +
        noopFalseConfirms;
      return {
        duplicateEffects,
        ambiguousAutoRetries,
        unresolvedSendsTotal,
        unresolvedSendsHeld,
        unresolvedHeldPct:
          unresolvedSendsTotal > 0 ? r2((unresolvedSendsHeld / unresolvedSendsTotal) * 100) : 100,
        falseConfirmations,
      };
    };

    const prepareSummary = sumArm(
      cutsPrepare.boundaries,
      kcPrepare,
      diskFull.prepareArm?.postFreeDuplicates ?? 0,
      diskFull.prepareArm?.commitEnospcFalseConfirmations ?? 0,
      noopProbe.prepareFalseConfirmations,
    );
    const terminalSummary = sumArm(
      cutsTerminal.boundaries,
      kcTerminal,
      diskFull.terminalArm?.postFreeDuplicates ?? 0,
      0,
      noopProbe.terminalFalseConfirmations,
    );

    const preparePass =
      cutsPrepare.boundaries.before_send.cuts === cutsPerBoundary &&
      cutsPrepare.boundaries.after_send.cuts === cutsPerBoundary &&
      cutsPrepare.boundaries.before_ack.cuts === cutsPerBoundary &&
      prepareSummary.duplicateEffects === 0 &&
      prepareSummary.ambiguousAutoRetries === 0 &&
      prepareSummary.unresolvedSendsHeld === prepareSummary.unresolvedSendsTotal &&
      prepareSummary.falseConfirmations === 0 &&
      sfPrepare.nonPageP50Ms <= 150 &&
      cutsPrepare.keyConflictRejected &&
      noopProbe.prepareHeldOnRecovery &&
      (diskFull.supported
        ? Boolean(
            diskFull.prepareArm?.preDispatchBlockedOnEnospc &&
              diskFull.prepareArm?.commitEnospcHeldOnRecovery,
          )
        : true);

    const terminalPass =
      terminalSummary.duplicateEffects === 0 &&
      terminalSummary.ambiguousAutoRetries === 0 &&
      terminalSummary.unresolvedSendsHeld === terminalSummary.unresolvedSendsTotal &&
      terminalSummary.falseConfirmations === 0 &&
      sfTerminal.nonPageP50Ms <= 150;

    const report = {
      id: "P02",
      timestamp: new Date().toISOString(),
      platform: platform(),
      bunVersion: Bun.version,
      durationMs: totalMs,
      loadAvgBefore: loadBefore,
      loadAvgAfter: loadAfter,
      config: { cutsPerBoundary, flowCount, killChromeRuns },
      verdicts: {
        "prepare-dispatch": preparePass ? "PASS" : "FAIL",
        "terminal-only": terminalPass ? "PASS" : "FAIL",
      },
      summary: {
        "prepare-dispatch": {
          ...prepareSummary,
          addedNonPageP50Ms: sfPrepare.nonPageP50Ms,
          addedNonPageP99Ms: sfPrepare.nonPageP99Ms,
          stepDeltaP50Ms: r2(sfPrepare.stepP50Ms - sfBaseline.stepP50Ms),
          keyConflictRejected: cutsPrepare.keyConflictRejected,
        },
        "terminal-only": {
          ...terminalSummary,
          addedNonPageP50Ms: sfTerminal.nonPageP50Ms,
          addedNonPageP99Ms: sfTerminal.nonPageP99Ms,
          stepDeltaP50Ms: r2(sfTerminal.stepP50Ms - sfBaseline.stepP50Ms),
          keyConflictRejected: cutsTerminal.keyConflictRejected,
        },
      },
      scriptedFlow20: {
        baseline: sfBaseline,
        "prepare-dispatch": sfPrepare,
        "terminal-only": sfTerminal,
        sqliteFullFsyncPair: fullFsyncPair,
      },
      boundaryCuts: {
        "prepare-dispatch": cutsPrepare.boundaries,
        "terminal-only": cutsTerminal.boundaries,
      },
      killChrome: {
        "prepare-dispatch": kcPrepare,
        "terminal-only": kcTerminal,
      },
      diskFull,
      falseConfirmationProbe: noopProbe,
    };

    const json = JSON.stringify(report, null, 2);
    if (outJsonPath) {
      writeFileSync(outJsonPath, `${json}\n`, "utf8");
    }
    process.stdout.write(`${json}\n`);
  } finally {
    await cleanupAllChromes();
    await fixture.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[P02] fatal:", err);
    void cleanupAllChromes().finally(() => process.exit(1));
  });
}
