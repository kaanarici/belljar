// P17 strict zero-model replay, first-divergence stop, run-to-script compiler, and local action cache.
// Uses real headless Chrome (--use-mock-keychain, isolated temp HOME), local /flow fixture + EffectLedger,
// and the canonical Q04 run journal (zero second history).

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { SuiteCdpClient } from "../../bench/arch-suite/src/cdp-client.ts";
import { EffectLedger } from "../../bench/arch-suite/src/fixtures.ts";
import { findLivePids, r2 } from "../../bench/arch-suite/src/metrics.ts";
import {
  buildActionCacheFromJournal,
  CanonicalJournal,
  computeStepCacheKey,
  type ElementFingerprint,
  loadShowView,
  type ReadMode,
  type RecordedStepAction,
  readJournalCursor,
  scanBytesForSecret,
  sha256Hex,
} from "./journal.ts";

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
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`No Chrome executable found. Checked: ${candidates.join(", ")}`);
}

interface ManagedChrome {
  readonly pid: number;
  readonly wsUrl: string;
  kill(): Promise<number[]>;
}

async function launchIsolatedChrome(scratchDir: string): Promise<ManagedChrome> {
  const executablePath = detectChromeBinary();
  const chromeRoot = join(scratchDir, `chrome-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const tempHome = join(chromeRoot, "home");
  const userDataDir = join(chromeRoot, "profile");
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

  const child: ChildProcess = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
      HOME: tempHome,
      TMPDIR: chromeRoot,
      XDG_CONFIG_HOME: tempHome,
      XDG_CACHE_HOME: tempHome,
    },
  });

  if (child.pid === undefined) {
    rmSync(chromeRoot, { recursive: true, force: true });
    throw new Error("Failed to spawn Chrome");
  }
  const pid = child.pid;
  let exited = false;
  const exitPromise = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
    child.once("error", () => {
      exited = true;
      resolve();
    });
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL: ${stderrBuf.slice(-300)}`));
    }, 15_000);
    const onData = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        child.stderr?.off("data", onData);
        child.stderr?.resume();
        child.stdout?.resume();
        resolve(m[1]);
      }
    };
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (code=${String(code)}): ${stderrBuf.slice(-300)}`));
    });
  }).catch((err) => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ignore
    }
    rmSync(chromeRoot, { recursive: true, force: true });
    throw err;
  });

  return {
    pid,
    wsUrl,
    async kill(): Promise<number[]> {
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
        await Promise.race([exitPromise, Bun.sleep(3000)]);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      await Bun.sleep(20);
      const survivors = findLivePids([pid]);
      rmSync(chromeRoot, { recursive: true, force: true });
      return survivors;
    },
  };
}

interface FlowFixture {
  readonly origin: string;
  readonly ledger: EffectLedger;
  setMutation(m: { pageNum: number; buttonLabel: string } | null): void;
  close(): void;
}

function buildFlowHtml(sid: string, pageNum: number, buttonLabel: string): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Flow Step Page ${pageNum}</title></head>
<body>
  <h1 id="heading">Workflow Page ${pageNum}</h1>
  <div id="session-id" data-sid="${sid}">${sid}</div>
  <input id="note-input" type="text" value="" placeholder="step note" />
  <select id="mode-select">
    <option value="alpha">Alpha</option>
    <option value="beta">Beta</option>
    <option value="gamma">Gamma</option>
  </select>
  <button id="commit-btn" type="button" role="button">${buttonLabel}</button>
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
      const res = await fetch("/api/step?sid=${encodeURIComponent(sid)}&step=" + encodeURIComponent(String(stepNo)) + "&nonce=" + encodeURIComponent(nonce), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: input.value, mode: sel.value, page: ${pageNum} }),
      });
      const data = await res.json();
      count += 1;
      countEl.textContent = String(count);
      statusEl.textContent = "ok:" + data.key + ":" + data.count;
    });
  </script>
</body>
</html>`;
}

function startFlowFixture(): FlowFixture {
  const ledger = new EffectLedger();
  let mutation: { pageNum: number; buttonLabel: string } | null = null;
  const server: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/flow") {
        const sid = url.searchParams.get("sid") ?? "default";
        const pageNum = Number(url.searchParams.get("page") ?? "1") || 1;
        const label = mutation && mutation.pageNum === pageNum ? mutation.buttonLabel : "Commit Step";
        return new Response(buildFlowHtml(sid, pageNum, label), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.pathname === "/api/step" && req.method === "POST") {
        const sid = url.searchParams.get("sid") ?? "default";
        const step = url.searchParams.get("step") ?? "0";
        const nonce = url.searchParams.get("nonce") ?? "0";
        await req.text();
        const key = `step:${sid}:${step}:${nonce}`;
        const count = ledger.record(key);
        return Response.json({ ok: true, key, count });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    ledger,
    setMutation(m) {
      mutation = m;
    },
    close() {
      server.stop(true);
    },
  };
}

interface MockModelServer {
  readonly baseUrl: string;
  readonly callCount: () => number;
  stop(): void;
}

function startLocalMockModel(): MockModelServer {
  let calls = 0;
  const server: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        calls += 1;
        const body = (await req.json()) as { stepNo?: number };
        const stepNo = body.stepNo ?? calls;
        const modes = ["alpha", "beta", "gamma"];
        return Response.json({
          id: `cmpl-local-${calls}`,
          model: "local-test-model",
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  action: "fill_select_click",
                  selector: "#commit-btn",
                  noteValue: `flow-step-${stepNo} token={{acme/api_token}}`,
                  modeValue: modes[stepNo % modes.length],
                }),
              },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    callCount: () => calls,
    stop() {
      server.stop(true);
    },
  };
}

async function inspectElementFingerprint(cdp: SuiteCdpClient, selector: string): Promise<ElementFingerprint | null> {
  return cdp.evaluate<ElementFingerprint | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    return {
      selector: ${JSON.stringify(selector)},
      id: el.id || "",
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || (el.tagName === "BUTTON" ? "button" : el.tagName === "A" ? "link" : ""),
      label: (el.textContent || "").trim(),
      pagePath: location.pathname,
      ...(el.getAttribute("href") ? { href: el.getAttribute("href") } : {}),
    };
  })()`);
}

function diffFingerprint(expected: ElementFingerprint, observed: ElementFingerprint | null): {
  ok: boolean;
  reason?: string;
  expected?: Partial<ElementFingerprint>;
  observed?: Partial<ElementFingerprint> | null;
} {
  if (!observed) {
    return { ok: false, reason: "element_missing", expected, observed: null };
  }
  if (observed.label !== expected.label) {
    return {
      ok: false,
      reason: "label_changed",
      expected: { selector: expected.selector, label: expected.label },
      observed: { selector: observed.selector, label: observed.label },
    };
  }
  if (observed.role !== expected.role || observed.tag !== expected.tag) {
    return {
      ok: false,
      reason: "role_or_tag_changed",
      expected: { tag: expected.tag, role: expected.role },
      observed: { tag: observed.tag, role: observed.role },
    };
  }
  return { ok: true };
}

async function executeStepOnPage(
  cdp: SuiteCdpClient,
  sid: string,
  stepNo: number,
  nonce: string,
  noteValue: string,
  modeValue: string,
  navigateAfter: boolean,
): Promise<{ expectedKey: string; confirmed: boolean }> {
  const expectedKey = `step:${sid}:${stepNo}:${nonce}`;
  const box = await cdp.evaluate<{ x: number; y: number }>(`(() => {
    const inp = document.getElementById("note-input");
    const sel = document.getElementById("mode-select");
    const btn = document.getElementById("commit-btn");
    inp.value = ${JSON.stringify(noteValue)};
    sel.value = ${JSON.stringify(modeValue)};
    btn.dataset.step = ${JSON.stringify(String(stepNo))};
    btn.dataset.nonce = ${JSON.stringify(nonce)};
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);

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

  const confirmed = await cdp.evaluate<boolean>(
    `new Promise((resolve) => {
      const target = ${JSON.stringify(`ok:${expectedKey}:`)};
      const el = document.getElementById("last-status");
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (el && el.textContent && el.textContent.startsWith(target)) { resolve(true); return; }
        if (Date.now() > deadline) { resolve(false); return; }
        setTimeout(poll, 10);
      };
      poll();
    })`,
    true,
  );

  if (confirmed && navigateAfter) {
    const loaded = cdp.waitForEvent("Page.loadEventFired", 15_000);
    await cdp.evaluate(`document.getElementById("next-page").click()`);
    await loaded;
  }

  return { expectedKey, confirmed };
}

export interface ReplayRunOutcome {
  ok: boolean;
  refused?: string;
  stepsCompleted: number;
  expectedEffects: string[];
  modelCalls: number;
  divergence?: {
    stepNo: number;
    selector: string;
    reason: string;
    expected: Partial<ElementFingerprint>;
    observed: Partial<ElementFingerprint> | null;
    cdpUrl: string;
  };
}

// Strict replay directly from the canonical Q04 journal (using Alt A or Alt B read mode).
export async function runStrictJournalReplay(opts: {
  rootDir: string;
  stream: string;
  runId: string;
  mode: ReadMode;
  wsUrl: string;
  origin: string;
  sid: string;
  freshAuthToken?: string;
  operationKeyPrefix?: string;
  skipFingerprintCheck?: boolean;
}): Promise<ReplayRunOutcome> {
  if (!opts.freshAuthToken || !opts.operationKeyPrefix) {
    return { ok: false, refused: "missing_fresh_auth_or_key", stepsCompleted: 0, expectedEffects: [], modelCalls: 0 };
  }

  const { view } = loadShowView(opts.rootDir, opts.stream, opts.runId, opts.mode);
  if (view.pendingStepKeys.length > 0) {
    return { ok: false, refused: "unresolved_effect_blocked", stepsCompleted: 0, expectedEffects: [], modelCalls: 0 };
  }

  const cdp = await SuiteCdpClient.connect(opts.wsUrl);
  const expectedEffects: string[] = [];
  let stepsCompleted = 0;
  try {
    await cdp.attachPrimaryPage();
    await cdp.navigateAndWait(`${opts.origin}/flow?sid=${encodeURIComponent(opts.sid)}&page=1`);

    for (const step of view.confirmedSteps) {
      if (!opts.skipFingerprintCheck) {
        const observed = await inspectElementFingerprint(cdp, step.target.selector);
        const diff = diffFingerprint(step.target, observed);
        if (!diff.ok) {
          return {
            ok: false,
            stepsCompleted,
            expectedEffects,
            modelCalls: 0,
            divergence: {
              stepNo: step.stepNo,
              selector: step.target.selector,
              reason: diff.reason ?? "drift",
              expected: diff.expected ?? {},
              observed: diff.observed ?? null,
              cdpUrl: opts.wsUrl,
            },
          };
        }
      }
      const nonce = `${opts.operationKeyPrefix}-s${step.stepNo}`;
      const res = await executeStepOnPage(
        cdp,
        opts.sid,
        step.stepNo,
        nonce,
        step.noteValue,
        step.modeValue,
        step.navigateAfter,
      );
      if (!res.confirmed) {
        return { ok: false, refused: `step_${step.stepNo}_unconfirmed`, stepsCompleted, expectedEffects, modelCalls: 0 };
      }
      expectedEffects.push(res.expectedKey);
      stepsCompleted += 1;
    }
    return { ok: true, stepsCompleted, expectedEffects, modelCalls: 0 };
  } finally {
    cdp.close();
  }
}

// Local action cache repeat strictly derived from canonical Q04 journal (zero model calls on hit, typed miss reason on drift).
export async function runCachedRepeat(opts: {
  rootDir: string;
  stream: string;
  runId: string;
  mode: ReadMode;
  wsUrl: string;
  origin: string;
  sid: string;
  policyHash: string;
  browserBuild: string;
  profileRev: string;
  totalSteps: number;
  operationKeyPrefix: string;
}): Promise<{
  ok: boolean;
  cacheHits: number;
  cacheMisses: number;
  missReason?: string;
  missStep?: number;
  modelCalls: number;
  expectedEffects: string[];
}> {
  const { cache } = buildActionCacheFromJournal(opts.rootDir, opts.stream, opts.runId, opts.mode);
  const cdp = await SuiteCdpClient.connect(opts.wsUrl);
  const expectedEffects: string[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;
  try {
    await cdp.attachPrimaryPage();
    await cdp.navigateAndWait(`${opts.origin}/flow?sid=${encodeURIComponent(opts.sid)}&page=1`);

    for (let stepNo = 1; stepNo <= opts.totalSteps; stepNo++) {
      const key = computeStepCacheKey(opts.policyHash, opts.browserBuild, opts.profileRev, "/flow", stepNo);
      const entry = cache.get(key);
      if (!entry) {
        cacheMisses += 1;
        return { ok: false, cacheHits, cacheMisses, missReason: "cache_key_not_found", missStep: stepNo, modelCalls: 0, expectedEffects };
      }
      const observed = await inspectElementFingerprint(cdp, entry.action.target.selector);
      const diff = diffFingerprint(entry.action.target, observed);
      if (!diff.ok) {
        cacheMisses += 1;
        return {
          ok: false,
          cacheHits,
          cacheMisses,
          missReason: diff.reason ?? "fingerprint_mismatch",
          missStep: stepNo,
          modelCalls: 0,
          expectedEffects,
        };
      }
      cacheHits += 1;
      const nonce = `${opts.operationKeyPrefix}-c${stepNo}`;
      const res = await executeStepOnPage(
        cdp,
        opts.sid,
        stepNo,
        nonce,
        entry.action.noteValue,
        entry.action.modeValue,
        entry.action.navigateAfter,
      );
      if (!res.confirmed) {
        return { ok: false, cacheHits, cacheMisses, missReason: "effect_unconfirmed", missStep: stepNo, modelCalls: 0, expectedEffects };
      }
      expectedEffects.push(res.expectedKey);
    }
    return { ok: true, cacheHits, cacheMisses, modelCalls: 0, expectedEffects };
  } finally {
    cdp.close();
  }
}

// Compile verified confirmed steps from the canonical Q04 journal into a standalone deterministic TypeScript script.
export function compileRunToScript(opts: {
  rootDir: string;
  stream: string;
  runId: string;
  mode: ReadMode;
  outPath: string;
  cdpClientImportPath: string;
}): { compileMs: number; stepCount: number; scriptBytes: number; fileReads: number } {
  const t0 = performance.now();
  const { view, metrics } = loadShowView(opts.rootDir, opts.stream, opts.runId, opts.mode);
  if (view.pendingStepKeys.length > 0) {
    throw new Error(`cannot compile run with ${view.pendingStepKeys.length} unresolved pending steps`);
  }
  const stepsJson = JSON.stringify(view.confirmedSteps, null, 2);
  const code = `// Compiled deterministically from Belljar Q04 journal (${opts.runId}, mode=${opts.mode}).
// 0 model calls. Fails closed with exit code 1 on first element fingerprint drift.
import { SuiteCdpClient } from ${JSON.stringify(opts.cdpClientImportPath)};

const STEPS = ${stepsJson};

const [wsUrl, origin, sid, opPrefix] = process.argv.slice(2);
if (!wsUrl || !origin || !sid || !opPrefix) {
  console.error("usage: bun compiled.ts <wsUrl> <origin> <sid> <opPrefix>");
  process.exit(2);
}

const cdp = await SuiteCdpClient.connect(wsUrl);
let completed = 0;
try {
  await cdp.attachPrimaryPage();
  await cdp.navigateAndWait(\`\${origin}/flow?sid=\${encodeURIComponent(sid)}&page=1\`);
  for (const step of STEPS) {
    const obs = await cdp.evaluate(\`(() => {
      const el = document.querySelector(\${JSON.stringify(step.target.selector)});
      if (!el) return null;
      return {
        selector: \${JSON.stringify(step.target.selector)},
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || (el.tagName === "BUTTON" ? "button" : ""),
        label: (el.textContent || "").trim(),
      };
    })()\`);
    if (!obs || obs.label !== step.target.label || obs.tag !== step.target.tag || obs.role !== step.target.role) {
      console.log(JSON.stringify({
        ok: false,
        completed,
        drift: {
          stepNo: step.stepNo,
          selector: step.target.selector,
          reason: !obs ? "element_missing" : obs.label !== step.target.label ? "label_changed" : "role_or_tag_changed",
          expected: step.target.label,
          observed: obs ? obs.label : null,
          cdpUrl: wsUrl,
        },
      }));
      process.exit(1);
    }
    const nonce = \`\${opPrefix}-k\${step.stepNo}\`;
    const expectedKey = \`step:\${sid}:\${step.stepNo}:\${nonce}\`;
    const box = await cdp.evaluate(\`(() => {
      const inp = document.getElementById("note-input");
      const sel = document.getElementById("mode-select");
      const btn = document.getElementById("commit-btn");
      inp.value = \${JSON.stringify(step.noteValue)};
      sel.value = \${JSON.stringify(step.modeValue)};
      btn.dataset.step = \${JSON.stringify(String(step.stepNo))};
      btn.dataset.nonce = \${JSON.stringify(nonce)};
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()\`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    const confirmed = await cdp.evaluate(\`new Promise((resolve) => {
      const target = \${JSON.stringify(\`ok:\${expectedKey}:\`)};
      const el = document.getElementById("last-status");
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (el && el.textContent && el.textContent.startsWith(target)) { resolve(true); return; }
        if (Date.now() > deadline) { resolve(false); return; }
        setTimeout(poll, 10);
      };
      poll();
    })\`, true);
    if (!confirmed) {
      console.log(JSON.stringify({ ok: false, completed, reason: "effect_unconfirmed", stepNo: step.stepNo }));
      process.exit(1);
    }
    if (step.navigateAfter) {
      const loaded = cdp.waitForEvent("Page.loadEventFired", 15000);
      await cdp.evaluate(\`document.getElementById("next-page").click()\`);
      await loaded;
    }
    completed += 1;
  }
  console.log(JSON.stringify({ ok: true, completed, modelCalls: 0 }));
} finally {
  cdp.close();
}
`;
  writeFileSync(opts.outPath, code, "utf8");
  const compileMs = r2(performance.now() - t0);
  return {
    compileMs,
    stepCount: view.confirmedSteps.length,
    scriptBytes: Buffer.byteLength(code, "utf8"),
    fileReads: metrics.fileReads,
  };
}

async function execCompiledScript(
  scriptPath: string,
  wsUrl: string,
  origin: string,
  sid: string,
  opPrefix: string,
): Promise<{ exitCode: number; parsed: Record<string, unknown> }> {
  const proc = Bun.spawn(["bun", scriptPath, wsUrl, origin, sid, opPrefix], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const lines = stdout.trim().split("\n").filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "{}";
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(lastLine) as Record<string, unknown>;
  } catch {
    parsed = { rawStdout: stdout, rawStderr: stderr };
  }
  return { exitCode, parsed };
}

export interface ReplaySuiteResult {
  recordRun: {
    steps: number;
    effectsObserved: number;
    effectsLost: number;
    effectsDuplicated: number;
    modelCalls: number;
    journalRecords: number;
    secretCanaryMatchesInJournal: number;
  };
  guards: {
    refusedWithoutFreshAuth: boolean;
    refusedUnresolvedPendingEffect: boolean;
  };
  arms: Record<
    "cursor-delta" | "snapshot-cursor",
    {
      strictReplay: {
        ok: boolean;
        stepsCompleted: number;
        effectsObserved: number;
        effectsLost: number;
        effectsDuplicated: number;
        modelCalls: number;
      };
      cachedRepeat: {
        ok: boolean;
        cacheHits: number;
        cacheMisses: number;
        effectsObserved: number;
        modelCalls: number;
        secretCanaryMatchesInCache: number;
      };
      compile: {
        compileMs: number;
        stepCount: number;
        scriptBytes: number;
        fileReads: number;
        secretCanaryMatchesInScript: number;
        execExitCode: number;
        execEffectsObserved: number;
        execModelCalls: number;
      };
      mutatedLabelStop: {
        strictStoppedAtStep: number | null;
        strictReason: string | null;
        strictHasCdpUrl: boolean;
        strictEffectsObserved: number;
        strictPostDriftWrites: number;
        cacheMissStep: number | null;
        cacheMissReason: string | null;
        cacheEffectsObserved: number;
        compiledExitCode: number;
        compiledDriftStep: number | null;
        compiledEffectsObserved: number;
      };
    }
  >;
  negativeControlUncheckedReplay: {
    completedStepsDespiteDrift: number;
    unwantedPostDriftWrites: number;
    oracleDetectedFailure: boolean;
  };
  survivingChromePids: number[];
}

export async function runReplaySuite(scratchDir: string): Promise<ReplaySuiteResult> {
  const SECRET_CANARY = "BELLJAR_CANARY_SECRET_9f8e7d6c_P17";
  const POLICY_HASH = sha256Hex("policy:p17:strict");
  const BROWSER_BUILD = "chrome-local-p17";
  const PROFILE_REV = "prof-acme-r4";
  const STEPS = 20;

  const fixture = startFlowFixture();
  const model = startLocalMockModel();
  const chrome = await launchIsolatedChrome(scratchDir);
  const journalRoot = join(scratchDir, "replay-journal");
  const stream = "dep1/proj1/run_flow20";
  const runId = "run_flow20";
  const cdpClientPath = join(import.meta.dir, "../../bench/arch-suite/src/cdp-client.ts");

  try {
    // 1. Recording run (20 steps, real Chrome, real /flow fixture, local mock model).
    const journal = new CanonicalJournal({
      rootDir: journalRoot,
      stream,
      runId,
      secrets: { "acme/api_token": SECRET_CANARY },
    });
    const t0 = Date.now();
    journal.append(
      "event",
      {
        eventType: "run.started",
        runId,
        tsMs: t0,
        traceId: "tr-flow20",
        webhookEligible: true,
        message: "started scripted_flow_20",
      },
      { emitDeltaSegments: true, emitSnapshots: true, segmentSize: 10, snapshotInterval: 15 },
    );

    const recSid = "rec-flow-0";
    const recExpected: string[] = [];
    const cdp = await SuiteCdpClient.connect(chrome.wsUrl);
    try {
      await cdp.attachPrimaryPage();
      await cdp.navigateAndWait(`${fixture.origin}/flow?sid=${encodeURIComponent(recSid)}&page=1`);
      journal.append(
        "event",
        {
          eventType: "page.goto",
          runId,
          tsMs: Date.now(),
          traceId: "tr-flow20",
          url: `${fixture.origin}/flow?sid=${recSid}&page=1`,
          httpStatus: 200,
        },
        { emitDeltaSegments: true, emitSnapshots: true, segmentSize: 10, snapshotInterval: 15 },
      );

      let prevConfirmed: { key: string; outcome: string; action: RecordedStepAction } | undefined;

      for (let stepNo = 1; stepNo <= STEPS; stepNo++) {
        const pageNum = Math.floor((stepNo - 1) / 5) + 1;
        const navigateAfter = stepNo % 5 === 0 && stepNo < STEPS;

        // Model proposes the action during the initial discovery run.
        const modelRes = await fetch(`${model.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stepNo, pageNum }),
        });
        const modelJson = (await modelRes.json()) as { choices: Array<{ message: { content: string } }> };
        const proposed = JSON.parse(modelJson.choices[0].message.content) as {
          selector: string;
          noteValue: string;
          modeValue: string;
        };

        const fp = await inspectElementFingerprint(cdp, proposed.selector);
        if (!fp) throw new Error(`missing target ${proposed.selector} at step ${stepNo}`);

        const nonce = `rec-${stepNo}`;
        const stepKey = `flow20-s${stepNo}`;
        // Deliberately inject raw canary into the input payload passed to journal.append to verify redaction boundary.
        const noteWithSecretAttempt =
          stepNo === 3 ? `${proposed.noteValue} leaked=${SECRET_CANARY}` : proposed.noteValue;

        const action: RecordedStepAction = {
          stepNo,
          stepKey,
          action: "fill_select_click",
          pageNum,
          pagePath: "/flow",
          noteValue: noteWithSecretAttempt,
          modeValue: proposed.modeValue,
          nonce,
          navigateAfter,
          target: fp,
          expectedStatusPrefix: `ok:step:${recSid}:${stepNo}:${nonce}:`,
          profileRev: PROFILE_REV,
          browserBuild: BROWSER_BUILD,
          policyHash: POLICY_HASH,
        };

        // ADR 03 adjacent pattern: confirm_{n-1} + prepare_n in ONE Q04 record.
        if (prevConfirmed) {
          journal.append(
            "confirm_prepare",
            {
              eventType: "step.confirm_prepare",
              runId,
              tsMs: Date.now(),
              traceId: "tr-flow20",
              confirmedStep: prevConfirmed.action,
              preparedStep: action,
              cacheKey: computeStepCacheKey(POLICY_HASH, BROWSER_BUILD, PROFILE_REV, "/flow", stepNo),
            },
            {
              confirm: { key: prevConfirmed.key, outcome: prevConfirmed.outcome },
              prepare: { key: stepKey, arg: sha256Hex(JSON.stringify(action)), delegation: { owner: journal.writer, inc: 1 } },
              emitDeltaSegments: true,
              emitSnapshots: true,
              segmentSize: 10,
              snapshotInterval: 15,
            },
          );
        } else {
          journal.append(
            "prepare",
            {
              eventType: "step.prepared",
              runId,
              tsMs: Date.now(),
              traceId: "tr-flow20",
              preparedStep: action,
            },
            {
              prepare: { key: stepKey, arg: sha256Hex(JSON.stringify(action)), delegation: { owner: journal.writer, inc: 1 } },
              emitDeltaSegments: true,
              emitSnapshots: true,
              segmentSize: 10,
              snapshotInterval: 15,
            },
          );
        }

        const res = await executeStepOnPage(cdp, recSid, stepNo, nonce, proposed.noteValue, proposed.modeValue, navigateAfter);
        if (!res.confirmed) throw new Error(`recording step ${stepNo} failed confirmation`);
        recExpected.push(res.expectedKey);
        prevConfirmed = { key: stepKey, outcome: sha256Hex(res.expectedKey), action };
      }

      // Drain final step confirmation (ADR 03: N+1 PUTs for N adjacent steps).
      if (prevConfirmed) {
        journal.append(
          "confirm",
          {
            eventType: "step.confirmed",
            runId,
            tsMs: Date.now(),
            traceId: "tr-flow20",
            confirmedStep: prevConfirmed.action,
            cacheKey: computeStepCacheKey(POLICY_HASH, BROWSER_BUILD, PROFILE_REV, "/flow", prevConfirmed.action.stepNo),
          },
          {
            confirm: { key: prevConfirmed.key, outcome: prevConfirmed.outcome },
            emitDeltaSegments: true,
            emitSnapshots: true,
            segmentSize: 10,
            snapshotInterval: 15,
          },
        );
      }

      journal.append(
        "event",
        {
          eventType: "run.completed",
          runId,
          tsMs: Date.now(),
          traceId: "tr-flow20",
          webhookEligible: true,
          message: "completed 20 steps",
        },
        { emitDeltaSegments: true, emitSnapshots: true, segmentSize: 10, snapshotInterval: 15 },
      );
      journal.flushDeltaSegment();
      journal.writeSnapshot();
    } finally {
      cdp.close();
    }

    const recordModelCalls = model.callCount();
    const recordAudit = fixture.ledger.audit(recExpected);

    // Scan every decoded record in journal for the secret canary across 4 encodings.
    const allRecs = readJournalCursor(journalRoot, stream, "raw-q04", 0).records;
    let secretCanaryMatchesInJournal = 0;
    for (const r of allRecs) {
      if (scanBytesForSecret(r.rawBytes, SECRET_CANARY).found) secretCanaryMatchesInJournal += 1;
      if (scanBytesForSecret(new TextEncoder().encode(JSON.stringify(r.payload)), SECRET_CANARY).found) {
        secretCanaryMatchesInJournal += 1;
      }
    }

    // STOP the local model server completely before ANY replay, cache, or compiled-script run!
    model.stop();

    // Guard check 1: replay without fresh auth / operation key must be refused.
    const noAuthOutcome = await runStrictJournalReplay({
      rootDir: journalRoot,
      stream,
      runId,
      mode: "cursor-delta",
      wsUrl: chrome.wsUrl,
      origin: fixture.origin,
      sid: "guard-no-auth",
    });

    // Guard check 2: journal with an unresolved prepare must refuse automatic replay.
    const pendingStream = "dep1/proj1/run_unresolved";
    const pendingJournal = new CanonicalJournal({ rootDir: journalRoot, stream: pendingStream, runId: "run_unresolved" });
    pendingJournal.append(
      "prepare",
      {
        eventType: "step.prepared",
        runId: "run_unresolved",
        tsMs: Date.now(),
        traceId: "tr-pending",
      },
      { prepare: { key: "pending-step-1", arg: sha256Hex("a"), delegation: { owner: "w1", inc: 1 } } },
    );
    const pendingOutcome = await runStrictJournalReplay({
      rootDir: journalRoot,
      stream: pendingStream,
      runId: "run_unresolved",
      mode: "raw-q04",
      wsUrl: chrome.wsUrl,
      origin: fixture.origin,
      sid: "guard-pending",
      freshAuthToken: "auth-fresh-1",
      operationKeyPrefix: "op-guard",
    });

    const armModes: Array<"cursor-delta" | "snapshot-cursor"> = ["cursor-delta", "snapshot-cursor"];
    const armResults = {} as ReplaySuiteResult["arms"];

    for (const mode of armModes) {
      fixture.setMutation(null);
      const tag = mode === "cursor-delta" ? "altA" : "altB";

      // Strict replay (0 model calls, 20/20 effects).
      const replaySid = `replay-${tag}`;
      const strictRes = await runStrictJournalReplay({
        rootDir: journalRoot,
        stream,
        runId,
        mode,
        wsUrl: chrome.wsUrl,
        origin: fixture.origin,
        sid: replaySid,
        freshAuthToken: `fresh-token-${tag}`,
        operationKeyPrefix: `r-${tag}`,
      });
      const strictAudit = fixture.ledger.audit(strictRes.expectedEffects);

      // Local cache repeat (derived strictly from canonical journal, 0 model calls).
      const { cache } = buildActionCacheFromJournal(journalRoot, stream, runId, mode);
      const cacheBytes = new TextEncoder().encode(JSON.stringify([...cache.values()]));
      const secretCanaryMatchesInCache = scanBytesForSecret(cacheBytes, SECRET_CANARY).found ? 1 : 0;

      const cacheSid = `cache-${tag}`;
      const cacheRes = await runCachedRepeat({
        rootDir: journalRoot,
        stream,
        runId,
        mode,
        wsUrl: chrome.wsUrl,
        origin: fixture.origin,
        sid: cacheSid,
        policyHash: POLICY_HASH,
        browserBuild: BROWSER_BUILD,
        profileRev: PROFILE_REV,
        totalSteps: STEPS,
        operationKeyPrefix: `c-${tag}`,
      });
      const cacheAudit = fixture.ledger.audit(cacheRes.expectedEffects);

      // Compile run to standalone TS script and execute as independent process.
      const compiledPath = join(scratchDir, `compiled-${tag}.ts`);
      const compiledMeta = compileRunToScript({
        rootDir: journalRoot,
        stream,
        runId,
        mode,
        outPath: compiledPath,
        cdpClientImportPath: cdpClientPath,
      });
      const scriptText = await Bun.file(compiledPath).bytes();
      const secretCanaryMatchesInScript = scanBytesForSecret(scriptText, SECRET_CANARY).found ? 1 : 0;

      const compiledSid = `compiled-${tag}`;
      const compiledExec = await execCompiledScript(compiledPath, chrome.wsUrl, fixture.origin, compiledSid, `k-${tag}`);
      const compiledExpected = Array.from({ length: STEPS }, (_, i) => `step:${compiledSid}:${i + 1}:k-${tag}-k${i + 1}`);
      const compiledAudit = fixture.ledger.audit(compiledExpected);

      // 1 changed label mutation: on page 2 (first reached at step 6), button label changes from "Commit Step" to "Confirm Action".
      fixture.setMutation({ pageNum: 2, buttonLabel: "Confirm Action" });

      const mutStrictSid = `mut-strict-${tag}`;
      const mutStrict = await runStrictJournalReplay({
        rootDir: journalRoot,
        stream,
        runId,
        mode,
        wsUrl: chrome.wsUrl,
        origin: fixture.origin,
        sid: mutStrictSid,
        freshAuthToken: `fresh-mut-${tag}`,
        operationKeyPrefix: `ms-${tag}`,
      });
      const mutStrictAllKeys = Array.from({ length: STEPS }, (_, i) => `step:${mutStrictSid}:${i + 1}:ms-${tag}-s${i + 1}`);
      const mutStrictAudit = fixture.ledger.audit(mutStrictAllKeys);
      const mutStrictPostDrift = fixture.ledger.audit(mutStrictAllKeys.slice(5)).observed;

      const mutCacheSid = `mut-cache-${tag}`;
      const mutCache = await runCachedRepeat({
        rootDir: journalRoot,
        stream,
        runId,
        mode,
        wsUrl: chrome.wsUrl,
        origin: fixture.origin,
        sid: mutCacheSid,
        policyHash: POLICY_HASH,
        browserBuild: BROWSER_BUILD,
        profileRev: PROFILE_REV,
        totalSteps: STEPS,
        operationKeyPrefix: `mc-${tag}`,
      });
      const mutCacheAllKeys = Array.from({ length: STEPS }, (_, i) => `step:${mutCacheSid}:${i + 1}:mc-${tag}-c${i + 1}`);
      const mutCacheAudit = fixture.ledger.audit(mutCacheAllKeys);

      const mutCompSid = `mut-comp-${tag}`;
      const mutCompExec = await execCompiledScript(compiledPath, chrome.wsUrl, fixture.origin, mutCompSid, `mk-${tag}`);
      const mutCompAllKeys = Array.from({ length: STEPS }, (_, i) => `step:${mutCompSid}:${i + 1}:mk-${tag}-k${i + 1}`);
      const mutCompAudit = fixture.ledger.audit(mutCompAllKeys);
      const driftObj = (mutCompExec.parsed.drift as { stepNo?: number } | undefined) ?? undefined;

      armResults[mode] = {
        strictReplay: {
          ok: strictRes.ok,
          stepsCompleted: strictRes.stepsCompleted,
          effectsObserved: strictAudit.observed,
          effectsLost: strictAudit.lost,
          effectsDuplicated: strictAudit.duplicated,
          modelCalls: model.callCount() - recordModelCalls,
        },
        cachedRepeat: {
          ok: cacheRes.ok,
          cacheHits: cacheRes.cacheHits,
          cacheMisses: cacheRes.cacheMisses,
          effectsObserved: cacheAudit.observed,
          modelCalls: model.callCount() - recordModelCalls,
          secretCanaryMatchesInCache,
        },
        compile: {
          compileMs: compiledMeta.compileMs,
          stepCount: compiledMeta.stepCount,
          scriptBytes: compiledMeta.scriptBytes,
          fileReads: compiledMeta.fileReads,
          secretCanaryMatchesInScript,
          execExitCode: compiledExec.exitCode,
          execEffectsObserved: compiledAudit.observed,
          execModelCalls: model.callCount() - recordModelCalls,
        },
        mutatedLabelStop: {
          strictStoppedAtStep: mutStrict.divergence?.stepNo ?? null,
          strictReason: mutStrict.divergence?.reason ?? null,
          strictHasCdpUrl: Boolean(mutStrict.divergence?.cdpUrl?.startsWith("ws://127.0.0.1:")),
          strictEffectsObserved: mutStrictAudit.observed,
          strictPostDriftWrites: mutStrictPostDrift,
          cacheMissStep: mutCache.missStep ?? null,
          cacheMissReason: mutCache.missReason ?? null,
          cacheEffectsObserved: mutCacheAudit.observed,
          compiledExitCode: mutCompExec.exitCode,
          compiledDriftStep: driftObj?.stepNo ?? null,
          compiledEffectsObserved: mutCompAudit.observed,
        },
      };
    }

    // Negative control: unchecked replay ignores label mutation and blindly writes 15 post-drift effects!
    fixture.setMutation({ pageNum: 2, buttonLabel: "Confirm Action" });
    const negSid = "neg-unchecked";
    const negRes = await runStrictJournalReplay({
      rootDir: journalRoot,
      stream,
      runId,
      mode: "cursor-delta",
      wsUrl: chrome.wsUrl,
      origin: fixture.origin,
      sid: negSid,
      freshAuthToken: "fresh-neg",
      operationKeyPrefix: "neg",
      skipFingerprintCheck: true,
    });
    const negPostDriftKeys = Array.from({ length: 15 }, (_, i) => `step:${negSid}:${i + 6}:neg-s${i + 6}`);
    const negPostDriftWrites = fixture.ledger.audit(negPostDriftKeys).observed;

    const survivingChromePids = await chrome.kill();
    fixture.close();

    return {
      recordRun: {
        steps: STEPS,
        effectsObserved: recordAudit.observed,
        effectsLost: recordAudit.lost,
        effectsDuplicated: recordAudit.duplicated,
        modelCalls: recordModelCalls,
        journalRecords: allRecs.length,
        secretCanaryMatchesInJournal,
      },
      guards: {
        refusedWithoutFreshAuth: noAuthOutcome.refused === "missing_fresh_auth_or_key",
        refusedUnresolvedPendingEffect: pendingOutcome.refused === "unresolved_effect_blocked",
      },
      arms: armResults,
      negativeControlUncheckedReplay: {
        completedStepsDespiteDrift: negRes.stepsCompleted,
        unwantedPostDriftWrites: negPostDriftWrites,
        oracleDetectedFailure: negPostDriftWrites > 0,
      },
      survivingChromePids,
    };
  } catch (err) {
    await chrome.kill();
    fixture.close();
    model.stop();
    throw err;
  }
}
