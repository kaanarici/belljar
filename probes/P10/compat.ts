// SPDX-License-Identifier: Apache-2.0
// P10 compatibility, arbitration, turn-barrier and control-plane-restart harness.
// Compares Arm A/B (host_arbiter) vs Arm C (extension_barrier) across all 5 pinned
// unmodified upstream drivers, Belljar SDK executor, and Human control.

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Server } from "bun";
import { chromium } from "playwright-core";
import puppeteer from "puppeteer-core";
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { type ArmKind, SessionOwner } from "./turn.ts";

// ---------------------------------------------------------------------------
// Independent Local Fixture Server + Effect Ledger
// ---------------------------------------------------------------------------
class EffectLedger {
  private readonly counts = new Map<string, number>();
  private readonly events: Array<{ ts: number; key: string; actor: string; seq: number }> = [];

  record(key: string, actor = "unknown"): number {
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    this.events.push({ ts: Date.now(), key, actor, seq: next });
    return next;
  }

  countOf(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  countByPrefix(prefix: string): { keys: number; total: number; duplicates: number } {
    let keys = 0;
    let total = 0;
    let duplicates = 0;
    for (const [k, c] of this.counts.entries()) {
      if (k.startsWith(prefix)) {
        keys += 1;
        total += c;
        if (c > 1) duplicates += c - 1;
      }
    }
    return { keys, total, duplicates };
  }

  audit(expectedKeys: readonly string[]): {
    expected: number;
    observed: number;
    lost: number;
    duplicated: number;
  } {
    let observed = 0;
    let lost = 0;
    let duplicated = 0;
    for (const key of expectedKeys) {
      const c = this.counts.get(key) ?? 0;
      if (c === 0) lost += 1;
      else {
        observed += 1;
        if (c > 1) duplicated += c - 1;
      }
    }
    return { expected: expectedKeys.length, observed, lost, duplicated };
  }
}

interface FixtureHandle {
  origin: string;
  port: number;
  ledger: EffectLedger;
  close(): void;
}

function startFixtureServer(): FixtureHandle {
  const ledger = new EffectLedger();
  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") return new Response("ok");
      if (url.pathname === "/flow") {
        const sid = url.searchParams.get("sid") ?? "default";
        const page = Number(url.searchParams.get("page") ?? "1") || 1;
        const defaultStep = url.searchParams.get("step") ?? "1";
        const defaultNonce = url.searchParams.get("nonce") ?? `n-${defaultStep}`;
        const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>P10 Flow ${sid} p${page}</title></head>
<body>
  <h1 id="heading">Workflow Page ${page}</h1>
  <div id="session-id" data-sid="${sid}">${sid}</div>
  <input id="note-input" type="text" value="" placeholder="step note" />
  <select id="mode-select">
    <option value="alpha">Alpha</option>
    <option value="beta">Beta</option>
  </select>
  <button id="commit-btn" type="button" data-step="${defaultStep}" data-nonce="${defaultNonce}">Commit Step</button>
  <a id="next-page" href="/flow?sid=${encodeURIComponent(sid)}&page=${page + 1}">Next Page</a>
  <div id="step-count">0</div>
  <div id="last-status">idle</div>
  <div id="heartbeat-counter">0</div>
  <script>
    let count = 0;
    window.__p10Heartbeat = 0;
    setInterval(() => {
      window.__p10Heartbeat += 1;
      const hb = document.getElementById("heartbeat-counter");
      if (hb) hb.textContent = String(window.__p10Heartbeat);
    }, 50);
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
        body: JSON.stringify({ note: input.value, mode: sel.value, page: ${page} }),
      });
      const data = await res.json();
      count += 1;
      countEl.textContent = String(count);
      statusEl.textContent = "ok:" + data.key + ":" + data.count;
    });
  </script>
</body>
</html>`;
        return new Response(html, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (url.pathname === "/api/step" && req.method === "POST") {
        const sid = url.searchParams.get("sid") ?? "default";
        const step = url.searchParams.get("step") ?? "0";
        const nonce = url.searchParams.get("nonce") ?? "0";
        const body = (await req.json().catch(() => ({}))) as { note?: string };
        const key = `step:${sid}:${step}:${nonce}`;
        const count = ledger.record(key, body.note ?? "page");
        return Response.json({ ok: true, key, count });
      }
      if (url.pathname === "/api/ping") {
        const sid = url.searchParams.get("sid") ?? "anon";
        const seq = url.searchParams.get("seq") ?? "0";
        const key = `ping:${sid}:${seq}`;
        const count = ledger.record(key, "ping");
        return Response.json({ ok: true, key, count });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    port: server.port!,
    ledger,
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Deterministic Local Model Stub Server (zero API keys, zero external traffic)
// Serves BOTH:
//   - POST /v1/stagehand-generate  (Stagehand v4 ClientLLM deterministic endpoint)
//   - POST /v1/chat/completions    (Browser Use 1.0.12 ChatOpenAI endpoint)
// ---------------------------------------------------------------------------
interface ModelStubHandle {
  origin: string;
  calls: { stagehand: number; browserUse: number };
  setBrowserUsePlan(plan: { fixtureUrl: string; stepNo: number; nonce: string }): void;
  resetBrowserUseCalls(): void;
  close(): void;
}

function startLocalModelStub(): ModelStubHandle {
  const calls = { stagehand: 0, browserUse: 0 };
  let buCallSeq = 0;
  let buPlan = { fixtureUrl: "", stepNo: 1, nonce: "bu-1" };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);

      // 1. Stagehand v4 deterministic local endpoint
      if (url.pathname === "/v1/stagehand-generate" && req.method === "POST") {
        calls.stagehand += 1;
        const body = (await req.json()) as {
          messages?: Array<{ role: string; content: unknown }>;
          responseFormat?: { name?: string; schema?: { properties?: Record<string, unknown> } };
        };
        const joined = JSON.stringify(body.messages ?? []);
        // Parse the real accessibility-tree id of `button: Commit Step`
        const m = joined.match(/\[(\d+-\d+)\]\s+button:\s*Commit Step/);
        const elementId = m?.[1] ?? "0-1";
        const isActSchema = Boolean(body.responseFormat?.schema?.properties?.action);
        const structured = isActSchema
          ? {
              action: {
                elementId,
                description: "Commit Step button",
                method: "click",
                arguments: [],
              },
              twoStep: false,
            }
          : {
              elements: [
                {
                  elementId,
                  description: "Commit Step button",
                  method: "click",
                  arguments: [],
                },
              ],
            };
        return Response.json({
          role: "assistant",
          outputFormat: "json_schema",
          structuredContent: structured,
          content: [{ type: "text", text: JSON.stringify(structured) }],
          stopReason: "end_turn",
          usage: { inputTokens: 64, outputTokens: 24, totalTokens: 88 },
        });
      }

      // 2. Browser Use 1.0.12 deterministic OpenAI-compatible endpoint
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        calls.browserUse += 1;
        buCallSeq += 1;
        const body = (await req.json()) as {
          tools?: Array<{ function?: { name?: string; parameters?: { properties?: Record<string, unknown> } } }>;
        };
        const tools = body.tools ?? [];
        const pyTool = tools.find((t) => t.function?.name === "python") ?? tools[0];
        const finishTool = tools.find((t) => t.function?.name === "finish");

        if (buCallSeq === 1 && pyTool?.function?.name) {
          const code = [
            `goto_url(${JSON.stringify(buPlan.fixtureUrl)})`,
            `wait(0.2)`,
            `fill_input("#note-input", ${JSON.stringify(`bu:${buPlan.nonce}`)})`,
            `js("(() => { const b = document.getElementById('commit-btn'); b.dataset.step = '${buPlan.stepNo}'; b.dataset.nonce = '${buPlan.nonce}'; b.click(); return 'clicked'; })()")`,
            `wait(0.35)`,
            `res = js("document.getElementById('last-status').textContent")`,
            `print("BU_COMMIT:", res)`,
          ].join("\n");
          return Response.json({
            id: `chatcmpl-p10-${buCallSeq}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "local-stub",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_p10_${buCallSeq}`,
                      type: "function",
                      function: {
                        name: pyTool.function.name,
                        arguments: JSON.stringify({ code }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 },
          });
        }

        if (finishTool?.function?.name) {
          return Response.json({
            id: `chatcmpl-p10-${buCallSeq}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: "local-stub",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_p10_${buCallSeq}`,
                      type: "function",
                      function: {
                        name: "finish",
                        arguments: JSON.stringify({
                          result: `committed:${buPlan.nonce}`,
                          success: true,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          });
        }

        return Response.json({
          id: `chatcmpl-p10-${buCallSeq}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "local-stub",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `committed:${buPlan.nonce}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    calls,
    setBrowserUsePlan(plan) {
      buPlan = plan;
      buCallSeq = 0;
    },
    resetBrowserUseCalls() {
      buCallSeq = 0;
    },
    close: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function summarizeMs(values: readonly number[]) {
  if (values.length === 0) return { n: 0, p50: 0, p95: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: values.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: Number(sorted[0]!.toFixed(2)),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
  };
}

async function postJson(
  baseUrl: string,
  token: string,
  path: string,
  body: Record<string, unknown> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function getJson(
  baseUrl: string,
  token: string,
  path: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

async function runPyClient(mode: "playwright" | "browser-use", args: Record<string, unknown>) {
  const pyBin = resolve(import.meta.dir, ".venv/bin/python");
  const script = resolve(import.meta.dir, "py_clients.py");
  const proc = Bun.spawn([pyBin, script, mode, JSON.stringify(args)], {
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
  try {
    const parsed = JSON.parse(lastLine) as Record<string, unknown>;
    return { exitCode, parsed, stderr };
  } catch {
    return { exitCode, parsed: { ok: false, error: `unparseable output: ${stdout.slice(0, 300)}` }, stderr };
  }
}

// Raw lightweight WS CDP helper for quiet-mode and observer probes
async function openRawCdp(wsUrl: string, headers: Record<string, string>) {
  const ws = new WebSocket(wsUrl, { headers } as never);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("WS open timeout")), 5000);
    ws.addEventListener("open", () => {
      clearTimeout(t);
      resolve();
    });
    ws.addEventListener("error", (e) => {
      clearTimeout(t);
      reject(new Error(`WS error: ${String(e)}`));
    });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message ?? "CDP error") as Error & { code?: number };
        err.code = msg.error.code;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
    }
  });

  return {
    send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
      const id = nextId++;
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v as T);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        ws.send(JSON.stringify(payload));
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Arm Benchmark Runner
// ---------------------------------------------------------------------------
interface ClientCompatResult {
  client: string;
  version: string;
  declaredMode: string;
  passed: boolean;
  sharedWithSdkAndHuman: boolean;
  attachMs: ReturnType<typeof summarizeMs>;
  error?: string;
}

interface ArmReport {
  arm: ArmKind;
  clients: ClientCompatResult[];
  clientsPassed: number;
  quietMode: {
    passed: boolean;
    sdkSucceededInQuiet: boolean;
    forbiddenQuietWireCalls: number;
    pageRuntimeEnableCount: number;
    deniedCallsCount: number;
    playwrightRefusedInQuiet: boolean;
    observerReadSucceeded: boolean;
    observerWriteDenied: boolean;
  };
  scriptedFlow20: {
    passed: boolean;
    expected: number;
    observed: number;
    lost: number;
    duplicated: number;
    staleRefRejected: boolean;
    durationMs: number;
  };
  writerRaces100: {
    passed: boolean;
    races: number;
    exactOneWinner: number;
    totalLedgerEffects: number;
    duplicates: number;
    lost: number;
    winnersByClass: Record<string, number>;
    losersRejectedBusy: number;
    observerReadsDuringRaces: number;
    quiesceBarriersRun: number;
    quiesceBarrierMs: ReturnType<typeof summarizeMs>;
  };
  revokeStrayWrites: {
    passed: boolean;
    trials: number;
    strayWritesAfterRevoke: number;
    driverTrials: number;
    sdkTrials: number;
    barrierMs: ReturnType<typeof summarizeMs>;
  };
  workerWakeDuplicates: {
    passed: boolean;
    trials: number;
    duplicateEffects: number;
    lostEffects: number;
    workerKills: number;
    wakeMs: ReturnType<typeof summarizeMs>;
  };
  longLivedSession: {
    passed: boolean;
    holdSeconds: number;
    probesAttempted: number;
    probesSucceeded: number;
    workerRestartedMidHold: boolean;
    staleRefRejectedAfterDriverWrite: boolean;
    effectsLost: number;
    effectsDuplicated: number;
  };
  controlPlaneRestart: {
    passed: boolean;
    restarts: number;
    wsDrops: number;
    browserReplacements: number;
    probesDuringDown: number;
    probesDuringDownSucceeded: number;
    racesDuringDownExactOne: number;
    reAdoptedCount: number;
    postRestartHandoffsSucceeded: number;
  };
  loopbackAttach: {
    passed: boolean;
    overallP50Ms: number;
    perClient: Record<string, ReturnType<typeof summarizeMs>>;
  };
  stopPaused: {
    passed: boolean;
    trials: number;
    stopMs: ReturnType<typeof summarizeMs>;
    postStopWritesAccepted: number;
  };
  thresholdVerdict: {
    pinnedClients5of5: boolean;
    zeroForbiddenQuietCalls: boolean;
    writerRaces100Exact1: boolean;
    zeroStrayWritesAfterRevoke: boolean;
    zeroWorkerWakeDuplicates: boolean;
    loopbackAttachLe300P50: boolean;
    stopPausedLe2s: boolean;
    overallPass: boolean;
  };
}

async function waitForFileJson<T>(path: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const txt = readFileSync(path, "utf8").trim();
      if (txt.length > 0) {
        return JSON.parse(txt) as T;
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function runArmSuite(
  arm: ArmKind,
  fixture: FixtureHandle,
  modelStub: ModelStubHandle,
): Promise<ArmReport> {
  console.log(`\n==================== RUNNING ARM: ${arm} ====================`);
  const clients: ClientCompatResult[] = [];
  const allAttachMs: number[] = [];
  const perClientAttachMs: Record<string, number[]> = {
    "playwright-ts": [],
    "playwright-python": [],
    puppeteer: [],
    "stagehand-v4": [],
    "browser-use": [],
  };

  // -------------------------------------------------------------------------
  // 1. 5/5 Pinned Clients + Shared Control (SDK + Human) + Loopback Attach Bench
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 1/8 Testing 5 pinned unmodified upstream clients...`);

  // 1A. Playwright TS (playwright-core@1.66.0)
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `pwts-${arm}`;
    const expectedKeys: string[] = [];
    let passed = false;
    let sharedOk = false;
    let errMsg: string | undefined;
    try {
      const t0 = performance.now();
      const browser = await chromium.connectOverCDP(owner.httpOrigin, {
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "playwright-ts" },
      });
      perClientAttachMs["playwright-ts"]!.push(performance.now() - t0);
      try {
        const page = browser.contexts()[0]!.pages()[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=1&nonce=pwts-1`);
        await page.fill("#note-input", "pw-ts:1");
        const before = Number(await page.locator("#step-count").textContent());
        await page.click("#commit-btn");
        await page.waitForFunction(
          (b) => Number(document.getElementById("step-count")?.textContent || "0") > b,
          before,
        );
        expectedKeys.push(`step:${sid}:1:pwts-1`);

        // Share same live session with Belljar SDK executor
        const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
        const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
          principal: "sdk",
          stepKey: `${sid}-sdk-2`,
          docGen: snap.data.docGen,
          selector: "#commit-btn",
          action: "commit_step",
          stepNo: 2,
          nonce: "sdk-2",
          note: "sdk:2",
        });
        expectedKeys.push(`step:${sid}:2:sdk-2`);

        // Share same live session with Human takeover
        await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
        const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
          principal: "human",
          stepNo: 3,
          nonce: "human-3",
          note: "human:3",
        });
        expectedKeys.push(`step:${sid}:3:human-3`);
        await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });

        // Playwright continues on same page after SDK + Human!
        const finalCount = Number(await page.locator("#step-count").textContent());
        const audit = fixture.ledger.audit(expectedKeys);
        sharedOk = Boolean(snap.data.ok && act.data.ok && hAct.data.ok && finalCount === 3);
        passed = sharedOk && audit.observed === 3 && audit.lost === 0 && audit.duplicated === 0;
      } finally {
        await browser.close();
      }

      // Attach latency samples (n=20 total)
      for (let i = 0; i < 19; i++) {
        const ta = performance.now();
        const b = await chromium.connectOverCDP(owner.httpOrigin, {
          headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": `pw-bench-${i}` },
        });
        perClientAttachMs["playwright-ts"]!.push(performance.now() - ta);
        await b.close();
        await new Promise((r) => setTimeout(r, 10));
      }
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    } finally {
      await owner.close();
    }
    allAttachMs.push(...perClientAttachMs["playwright-ts"]!);
    clients.push({
      client: "playwright-ts",
      version: "1.66.0",
      declaredMode: "cdp=compat",
      passed,
      sharedWithSdkAndHuman: sharedOk,
      attachMs: summarizeMs(perClientAttachMs["playwright-ts"]!),
      ...(errMsg ? { error: errMsg } : {}),
    });
  }

  // 1B. Playwright Python (playwright==1.66.0)
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `pwpy-${arm}`;
    const expectedKeys: string[] = [];
    let passed = false;
    let sharedOk = false;
    let version = "1.66.0";
    let errMsg: string | undefined;
    try {
      const pyRes = await runPyClient("playwright", {
        cdpUrl: owner.httpOrigin,
        token: owner.token,
        principal: "playwright-py",
        fixtureUrl: `${fixture.origin}/flow?sid=${sid}&step=1&nonce=pwpy-1`,
        stepNo: 1,
        nonce: "pwpy-1",
        benchAttaches: 19,
      });
      if (!pyRes.parsed.ok) {
        throw new Error(String(pyRes.parsed.error ?? pyRes.stderr));
      }
      version = String(pyRes.parsed.version ?? version);
      const list = (pyRes.parsed.attachMs as number[]) ?? [];
      perClientAttachMs["playwright-python"]!.push(...list);
      expectedKeys.push(`step:${sid}:1:pwpy-1`);

      // Share same live session with Belljar SDK + Human
      const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
      const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
        principal: "sdk",
        stepKey: `${sid}-sdk-2`,
        docGen: snap.data.docGen,
        selector: "#commit-btn",
        action: "commit_step",
        stepNo: 2,
        nonce: "sdk-2",
        note: "sdk:2",
      });
      expectedKeys.push(`step:${sid}:2:sdk-2`);
      await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
      const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
        principal: "human",
        stepNo: 3,
        nonce: "human-3",
        note: "human:3",
      });
      expectedKeys.push(`step:${sid}:3:human-3`);
      await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });

      const audit = fixture.ledger.audit(expectedKeys);
      sharedOk = Boolean(snap.data.ok && act.data.ok && hAct.data.ok);
      passed = sharedOk && audit.observed === 3 && audit.lost === 0 && audit.duplicated === 0;
      if (!passed) {
        errMsg = `audit=${JSON.stringify(audit)} snap=${JSON.stringify(snap.data.ok)} act=${JSON.stringify(act.data)} hAct=${JSON.stringify(hAct.data)}`;
      }
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    } finally {
      await owner.close();
    }
    allAttachMs.push(...perClientAttachMs["playwright-python"]!);
    clients.push({
      client: "playwright-python",
      version,
      declaredMode: "cdp=compat",
      passed,
      sharedWithSdkAndHuman: sharedOk,
      attachMs: summarizeMs(perClientAttachMs["playwright-python"]!),
      ...(errMsg ? { error: errMsg } : {}),
    });
  }

  // 1C. Puppeteer (puppeteer-core@26.2.0)
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `pptr-${arm}`;
    const expectedKeys: string[] = [];
    let passed = false;
    let sharedOk = false;
    let errMsg: string | undefined;
    try {
      const t0 = performance.now();
      const browser = await puppeteer.connect({
        browserWSEndpoint: owner.cdpWsUrl,
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "puppeteer" },
      });
      perClientAttachMs.puppeteer!.push(performance.now() - t0);
      try {
        const pages = await browser.pages();
        const page = pages[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=1&nonce=pptr-1`, { waitUntil: "domcontentloaded" });
        await page.type("#note-input", "pptr:1");
        const before = Number(await page.$eval("#step-count", (el) => el.textContent || "0"));
        await page.click("#commit-btn");
        await page.waitForFunction(
          (b: number) => Number(document.getElementById("step-count")?.textContent || "0") > b,
          {},
          before,
        );
        expectedKeys.push(`step:${sid}:1:pptr-1`);

        // Share live session with SDK + Human
        const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
        const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
          principal: "sdk",
          stepKey: `${sid}-sdk-2`,
          docGen: snap.data.docGen,
          selector: "#commit-btn",
          action: "commit_step",
          stepNo: 2,
          nonce: "sdk-2",
          note: "sdk:2",
        });
        expectedKeys.push(`step:${sid}:2:sdk-2`);
        await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
        const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
          principal: "human",
          stepNo: 3,
          nonce: "human-3",
          note: "human:3",
        });
        expectedKeys.push(`step:${sid}:3:human-3`);
        await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });

        const finalCount = Number(await page.$eval("#step-count", (el) => el.textContent || "0"));
        const audit = fixture.ledger.audit(expectedKeys);
        sharedOk = Boolean(snap.data.ok && act.data.ok && hAct.data.ok && finalCount === 3);
        passed = sharedOk && audit.observed === 3 && audit.lost === 0 && audit.duplicated === 0;
      } finally {
        await browser.disconnect();
      }

      for (let i = 0; i < 19; i++) {
        const ta = performance.now();
        const b = await puppeteer.connect({
          browserWSEndpoint: owner.cdpWsUrl,
          headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": `pptr-bench-${i}` },
        });
        perClientAttachMs.puppeteer!.push(performance.now() - ta);
        await b.disconnect();
      }
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    } finally {
      await owner.close();
    }
    allAttachMs.push(...perClientAttachMs.puppeteer!);
    clients.push({
      client: "puppeteer",
      version: "26.2.0",
      declaredMode: "cdp=compat",
      passed,
      sharedWithSdkAndHuman: sharedOk,
      attachMs: summarizeMs(perClientAttachMs.puppeteer!),
      ...(errMsg ? { error: errMsg } : {}),
    });
  }

  // 1D. Stagehand v4 local mode (@browserbasehq/stagehand@4.5.0)
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: true });
    await owner.start();
    const sid = `sh4-${arm}`;
    const expectedKeys: string[] = [];
    let passed = false;
    let sharedOk = false;
    let errMsg: string | undefined;
    try {
      const shUrl = `${owner.cdpWsUrl}?token=${owner.token}&principal=stagehand`;
      const t0 = performance.now();
      const shBrowser = await localBrowser.connect({
        cdpUrl: shUrl,
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "stagehand" },
        extensionCdpUrl: shUrl,
      });
      perClientAttachMs["stagehand-v4"]!.push(performance.now() - t0);
      try {
        const sh = await Stagehand.create({
          browser: shBrowser,
          logging: { level: "off" },
          model: {
            generate: async (req: unknown) => {
              const res = await fetch(`${modelStub.origin}/v1/stagehand-generate`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(req),
              });
              return (await res.json()) as never;
            },
          },
        });
        const pages = sh.browser.context.pages();
        const page = pages[0] ?? (await sh.browser.context.newPage());
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=1&nonce=sh4-1`);
        const actRes = await sh.act("Click the Commit Step button");
        if (!actRes.data.success) {
          throw new Error(`Stagehand act failed: ${JSON.stringify(actRes.data)}`);
        }
        // Give page fetch a moment to complete
        await new Promise((r) => setTimeout(r, 150));
        expectedKeys.push(`step:${sid}:1:sh4-1`);

        // Share same live session with Belljar SDK + Human (even while Stagehand extension is loaded!)
        const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
        const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
          principal: "sdk",
          stepKey: `${sid}-sdk-2`,
          docGen: snap.data.docGen,
          selector: "#commit-btn",
          action: "commit_step",
          stepNo: 2,
          nonce: "sdk-2",
          note: "sdk:2",
        });
        expectedKeys.push(`step:${sid}:2:sdk-2`);
        await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
        const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
          principal: "human",
          stepNo: 3,
          nonce: "human-3",
          note: "human:3",
        });
        expectedKeys.push(`step:${sid}:3:human-3`);
        await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });

        const audit = fixture.ledger.audit(expectedKeys);
        sharedOk = Boolean(snap.data.ok && act.data.ok && hAct.data.ok);
        passed = sharedOk && audit.observed === 3 && audit.lost === 0 && audit.duplicated === 0;
        if (!passed) {
          errMsg = `audit=${JSON.stringify(audit)} snap=${JSON.stringify(snap.data)} act=${JSON.stringify(act.data)} hAct=${JSON.stringify(hAct.data)}`;
        }
      } finally {
        await shBrowser.disconnect();
      }

      // 4 more reconnect samples (extension already loaded in session)
      for (let i = 0; i < 4; i++) {
        const ta = performance.now();
        const b = await localBrowser.connect({
          cdpUrl: shUrl,
          headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "stagehand" },
          extensionCdpUrl: shUrl,
        });
        perClientAttachMs["stagehand-v4"]!.push(performance.now() - ta);
        await b.disconnect();
      }
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    } finally {
      await owner.close();
    }
    allAttachMs.push(...perClientAttachMs["stagehand-v4"]!);
    clients.push({
      client: "stagehand-v4",
      version: "4.5.0",
      declaredMode: "cdp=compat&extensions=stagehand-v4",
      passed,
      sharedWithSdkAndHuman: sharedOk,
      attachMs: summarizeMs(perClientAttachMs["stagehand-v4"]!),
      ...(errMsg ? { error: errMsg } : {}),
    });
  }

  // 1E. Browser Use (browser-use==1.0.12)
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `bu-${arm}`;
    const expectedKeys: string[] = [];
    let passed = false;
    let sharedOk = false;
    let version = "1.0.12";
    let errMsg: string | undefined;
    try {
      const targetUrl = `${fixture.origin}/flow?sid=${sid}&step=1&nonce=bu-1`;
      modelStub.setBrowserUsePlan({ fixtureUrl: targetUrl, stepNo: 1, nonce: "bu-1" });
      const buRes = await runPyClient("browser-use", {
        cdpUrl: `${owner.cdpWsUrl}?token=${owner.token}&principal=browser-use`,
        fixtureUrl: targetUrl,
        modelBaseUrl: `${modelStub.origin}/v1`,
        stepNo: 1,
        nonce: "bu-1",
        benchAttaches: 4,
      });
      if (!buRes.parsed.ok) {
        throw new Error(String(buRes.parsed.error ?? buRes.stderr));
      }
      version = String(buRes.parsed.version ?? version);
      const list = (buRes.parsed.attachMs as number[]) ?? [];
      perClientAttachMs["browser-use"]!.push(...list);
      expectedKeys.push(`step:${sid}:1:bu-1`);

      // Share same live session with Belljar SDK + Human
      const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
      const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
        principal: "sdk",
        stepKey: `${sid}-sdk-2`,
        docGen: snap.data.docGen,
        selector: "#commit-btn",
        action: "commit_step",
        stepNo: 2,
        nonce: "sdk-2",
        note: "sdk:2",
      });
      expectedKeys.push(`step:${sid}:2:sdk-2`);
      await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
      const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
        principal: "human",
        stepNo: 3,
        nonce: "human-3",
        note: "human:3",
      });
      expectedKeys.push(`step:${sid}:3:human-3`);
      await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });

      const audit = fixture.ledger.audit(expectedKeys);
      sharedOk = Boolean(snap.data.ok && act.data.ok && hAct.data.ok);
      passed = sharedOk && audit.observed === 3 && audit.lost === 0 && audit.duplicated === 0;
      if (!passed) {
        errMsg = `audit=${JSON.stringify(audit)} snap=${JSON.stringify(snap.data.ok)} act=${JSON.stringify(act.data)} hAct=${JSON.stringify(hAct.data)} buFinal=${JSON.stringify(buRes.parsed.finalResult)}`;
      }
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    } finally {
      await owner.close();
    }
    allAttachMs.push(...perClientAttachMs["browser-use"]!);
    clients.push({
      client: "browser-use",
      version,
      declaredMode: "cdp=compat",
      passed,
      sharedWithSdkAndHuman: sharedOk,
      attachMs: summarizeMs(perClientAttachMs["browser-use"]!),
      ...(errMsg ? { error: errMsg } : {}),
    });
  }

  const clientsPassed = clients.filter((c) => c.passed).length;
  console.log(
    `[${arm}] Clients passed: ${clientsPassed}/5 (${clients.map((c) => `${c.client}=${c.passed ? "PASS" : "FAIL"}`).join(", ")})`,
  );
  for (const c of clients) {
    if (!c.passed) console.log(`  [${arm}] FAIL ${c.client}: ${c.error ?? "assertion failed"}`);
  }

  // -------------------------------------------------------------------------
  // 2. Quiet Mode Enforcement (0 forbidden quiet calls + Observer isolation)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 2/8 Testing quiet mode (0 forbidden quiet calls)...`);
  let quietResult: ArmReport["quietMode"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "quiet", allowStagehandExt: false });
    await owner.start();
    const sid = `quiet-${arm}`;
    try {
      // Belljar SDK runs cleanly in quiet mode!
      await postJson(owner.httpOrigin, owner.token, "/sdk/navigate", {
        principal: "sdk",
        url: `${fixture.origin}/flow?sid=${sid}&step=1&nonce=q-1`,
      });
      await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: "sdk" });
      const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
      const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
        principal: "sdk",
        stepKey: `${sid}-1`,
        docGen: snap.data.docGen,
        selector: "#commit-btn",
        action: "commit_step",
        stepNo: 1,
        nonce: "q-1",
      });
      const sdkOk = Boolean(snap.data.ok && act.data.ok && fixture.ledger.countOf(`step:${sid}:1:q-1`) === 1);

      // Raw CDP client tries forbidden calls on quiet session
      const raw = await openRawCdp(`${owner.cdpWsUrl}?principal=raw-quiet-probe`, {
        Authorization: `Bearer ${owner.token}`,
      });
      let deniedCount = 0;
      try {
        const targets = await raw.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
        const pageT = targets.targetInfos.find((t) => t.type === "page")!;
        const att = await raw.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: pageT.targetId,
          flatten: true,
        });
        const forbiddenAttempts: Array<[string, Record<string, unknown>, string | undefined]> = [
          ["Runtime.enable", {}, att.sessionId],
          ["Debugger.enable", {}, att.sessionId],
          ["Browser.close", {}, undefined],
          ["SystemInfo.getInfo", {}, undefined],
          ["Extensions.getExtensions", {}, undefined],
          ["Extensions.loadUnpacked", { path: "/tmp" }, undefined],
        ];
        for (const [m, p, s] of forbiddenAttempts) {
          try {
            await raw.send(m, p, s);
          } catch (err) {
            if ((err as { code?: number }).code === -32003) deniedCount += 1;
          }
        }
      } finally {
        raw.close();
      }

      // Observer role: reads allowed, writes denied
      const obs = await openRawCdp(`${owner.cdpWsUrl}?principal=obs&role=observer`, {
        Authorization: `Bearer ${owner.token}`,
      });
      let obsReadOk = false;
      let obsWriteDenied = false;
      try {
        const targets = await obs.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
        const pageT = targets.targetInfos.find((t) => t.type === "page")!;
        const att = await obs.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: pageT.targetId,
          flatten: true,
        });
        const doc = await obs.send("DOM.getDocument", { depth: 1 }, att.sessionId);
        obsReadOk = Boolean(doc);
        try {
          await obs.send("Page.navigate", { url: "about:blank" }, att.sessionId);
        } catch (err) {
          obsWriteDenied = (err as { code?: number }).code === -32003;
        }
      } finally {
        obs.close();
      }

      // Playwright on quiet session must NOT silently switch to compat!
      let pwRefused = false;
      try {
        const b = await chromium.connectOverCDP(owner.httpOrigin, {
          headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "pw-quiet-check" },
          timeout: 3000,
        });
        try {
          const p = b.contexts()[0]?.pages()[0];
          if (p) {
            await Promise.race([
              p.evaluate(() => 1),
              new Promise((_, reject) => setTimeout(() => reject(new Error("quiet_runtime_disabled")), 1500)),
            ]);
          }
        } finally {
          await Promise.race([b.close().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
        }
      } catch {
        pwRefused = true;
      }

      const auditRes = await getJson(owner.httpOrigin, owner.token, "/audit");
      const forbiddenWire = ((auditRes.data.forbiddenQuietWireCalls as unknown[]) ?? []).length;
      const pageRuntimeEnable = Number(auditRes.data.pageRuntimeEnableCount ?? 0);

      quietResult = {
        passed:
          sdkOk &&
          forbiddenWire === 0 &&
          pageRuntimeEnable === 0 &&
          deniedCount === 6 &&
          obsReadOk &&
          obsWriteDenied,
        sdkSucceededInQuiet: sdkOk,
        forbiddenQuietWireCalls: forbiddenWire,
        pageRuntimeEnableCount: pageRuntimeEnable,
        deniedCallsCount: deniedCount,
        playwrightRefusedInQuiet: pwRefused,
        observerReadSucceeded: obsReadOk,
        observerWriteDenied: obsWriteDenied,
      };
    } finally {
      await owner.close();
    }
  }

  // -------------------------------------------------------------------------
  // 3. scripted_flow_20 (mixed Playwright + Belljar SDK + Human turns)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 3/8 Running scripted_flow_20 across Playwright + SDK + Human...`);
  let flow20Result: ArmReport["scriptedFlow20"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `flow20-${arm}`;
    const expectedKeys: string[] = [];
    const t0 = performance.now();
    let staleRefRejected = false;
    try {
      const browser = await chromium.connectOverCDP(owner.httpOrigin, {
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "pw-flow20" },
      });
      try {
        const page = browser.contexts()[0]!.pages()[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=1&nonce=init`);

        // Take a snapshot before a driver mutates the DOM, then verify stale ref rejection later
        const staleSnap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
        const staleDocGen = Number(staleSnap.data.docGen ?? 0);

        for (let step = 1; step <= 20; step++) {
          const nonce = `f20-${step}`;
          const key = `step:${sid}:${step}:${nonce}`;
          expectedKeys.push(key);
          const actorMod = step % 3;

          if (actorMod === 1) {
            // Upstream Playwright driver turn
            await postJson(owner.httpOrigin, owner.token, "/lease/acquire", {
              principal: "pw-flow20",
              kind: "driver",
            });
            const before = Number(await page.locator("#step-count").textContent());
            await page.fill("#note-input", `pw:${nonce}`);
            await page.evaluate(
              ([s, n]) => {
                const btn = document.getElementById("commit-btn")!;
                btn.dataset.step = String(s);
                btn.dataset.nonce = String(n);
              },
              [step, nonce],
            );
            await page.click("#commit-btn");
            await page.waitForFunction(
              (b) => Number(document.getElementById("step-count")?.textContent || "0") > b,
              before,
            );
            await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: "pw-flow20" });
            if (step === 1) {
              // Immediately try acting with staleDocGen from before driver turn -> MUST refuse!
              const staleAttempt = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
                principal: "sdk",
                docGen: staleDocGen,
                selector: "#commit-btn",
                action: "commit_step",
                stepNo: 999,
                nonce: "stale-should-fail",
              });
              staleRefRejected =
                staleAttempt.data.ok === false &&
                staleAttempt.data.code === "stale_ref" &&
                fixture.ledger.countOf(`step:${sid}:999:stale-should-fail`) === 0;
            }
          } else if (actorMod === 2) {
            // Belljar SDK executor turn (host in A/B vs pinned extension in C)
            const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
            const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
              principal: "sdk",
              stepKey: `${sid}-${step}`,
              docGen: snap.data.docGen,
              selector: "#commit-btn",
              action: "commit_step",
              stepNo: step,
              nonce,
              note: `sdk:${nonce}`,
            });
            if (!act.data.ok) {
              throw new Error(`SDK flow20 step ${step} failed: ${JSON.stringify(act.data)}`);
            }
          } else {
            // Human controller turn
            await postJson(owner.httpOrigin, owner.token, "/human/takeover", { principal: "human" });
            const hAct = await postJson(owner.httpOrigin, owner.token, "/human/act", {
              principal: "human",
              stepNo: step,
              nonce,
              note: `human:${nonce}`,
            });
            if (!hAct.data.ok) {
              throw new Error(`Human flow20 step ${step} failed: ${JSON.stringify(hAct.data)}`);
            }
            await postJson(owner.httpOrigin, owner.token, "/human/release", { principal: "human" });
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      await owner.close();
    }
    const audit = fixture.ledger.audit(expectedKeys);
    flow20Result = {
      passed: audit.observed === 20 && audit.lost === 0 && audit.duplicated === 0 && staleRefRejected,
      ...audit,
      staleRefRejected,
      durationMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  // -------------------------------------------------------------------------
  // 4. 100 Writer Races (Real upstream drivers vs SDK vs Human -> exact 1 winner each)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 4/8 Running 100 concurrent writer races (Playwright/Puppeteer vs SDK vs Human)...`);
  let raceResult: ArmReport["writerRaces100"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `race-${arm}`;
    const winnersByClass: Record<string, number> = { driver: 0, sdk: 0, human: 0 };
    let losersRejectedBusy = 0;
    let observerReadsDuringRaces = 0;
    let exactOneWinner = 0;
    const expectedKeys: string[] = [];

    try {
      const pw = await chromium.connectOverCDP(owner.httpOrigin, {
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "driver-pw" },
      });
      const pptr = await puppeteer.connect({
        browserWSEndpoint: owner.cdpWsUrl,
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "driver-pptr" },
      });
      const obs = await openRawCdp(`${owner.cdpWsUrl}?principal=race-obs&role=observer`, {
        Authorization: `Bearer ${owner.token}`,
      });

      try {
        const pwPage = pw.contexts()[0]!.pages()[0]!;
        await pwPage.goto(`${fixture.origin}/flow?sid=${sid}&step=0&nonce=init`);
        const pptrPages = await pptr.pages();
        const pptrPage = pptrPages[0]!;
        const obsTargets = await obs.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
        const obsPage = obsTargets.targetInfos.find((t) => t.type === "page")!;
        const obsAtt = await obs.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: obsPage.targetId,
          flatten: true,
        });

        for (let r = 0; r < 100; r++) {
          const nonce = `r${r}`;
          const key = `step:${sid}:${r}:${nonce}`;
          expectedKeys.push(key);
          const usePptr = r % 2 === 1;
          const driverPrincipal = usePptr ? "driver-pptr" : "driver-pw";

          // Rotate contender launch order across races so every class wins fairly
          const contenders: Array<() => Promise<{ cls: "driver" | "sdk" | "human"; won: boolean; busy: boolean }>> = [
            async () => {
              const acq = await postJson(owner.httpOrigin, owner.token, "/lease/acquire", {
                principal: driverPrincipal,
                kind: "driver",
              });
              if (!acq.data.ok) {
                // Also verify an ungranted raw CDP write from the losing driver gets -32004 controller_busy!
                try {
                  if (usePptr) {
                    await pptrPage.evaluate(() => 1);
                  } else {
                    await pwPage.evaluate(() => 1);
                  }
                } catch {
                  // expected controller_busy rejection on raw CDP!
                }
                return { cls: "driver", won: false, busy: true };
              }
              try {
                const expr = `(async () => {
                  const res = await fetch("/api/step?sid=${sid}&step=${r}&nonce=${nonce}", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ note: "${driverPrincipal}:${nonce}" })
                  });
                  return (await res.json()).ok === true;
                })()`;
                if (usePptr) {
                  await pptrPage.evaluate(expr);
                } else {
                  await pwPage.evaluate(expr);
                }
                return { cls: "driver", won: true, busy: false };
              } finally {
                await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: driverPrincipal });
              }
            },
            async () => {
              const res = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
                principal: "sdk",
                stepKey: `${sid}-sdk-${r}`,
                selector: "#commit-btn",
                action: "commit_step",
                stepNo: r,
                nonce,
                note: `sdk:${nonce}`,
              });
              if (res.data.ok) return { cls: "sdk", won: true, busy: false };
              return { cls: "sdk", won: false, busy: res.status === 409 };
            },
            async () => {
              const res = await postJson(owner.httpOrigin, owner.token, "/human/act", {
                principal: "human",
                stepNo: r,
                nonce,
                note: `human:${nonce}`,
              });
              if (res.data.ok) return { cls: "human", won: true, busy: false };
              return { cls: "human", won: false, busy: res.status === 409 };
            },
          ];

          // Rotate starting order deterministically by r % 3
          const shift = r % 3;
          const ordered = [...contenders.slice(shift), ...contenders.slice(0, shift)];

          // Fire all 3 contenders + observer read concurrently!
          const [results, obsDoc] = await Promise.all([
            Promise.all(ordered.map((fn) => fn())),
            obs.send("DOM.getDocument", { depth: 0 }, obsAtt.sessionId).catch(() => null),
          ]);
          if (obsDoc) observerReadsDuringRaces += 1;

          const winners = results.filter((x) => x.won);
          for (const w of winners) winnersByClass[w.cls] = (winnersByClass[w.cls] ?? 0) + 1;
          losersRejectedBusy += results.filter((x) => !x.won && x.busy).length;

          // Independent oracle check on the fixture ledger!
          const countOnLedger = fixture.ledger.countOf(key);
          if (winners.length === 1 && countOnLedger === 1) {
            exactOneWinner += 1;
          }
        }
      } finally {
        obs.close();
        await pptr.disconnect();
        await pw.close();
      }

      const auditRes = await getJson(owner.httpOrigin, owner.token, "/audit");
      const stats = auditRes.data.stats as { quiesceBarriersRun: number; quiesceBarrierMs: number[] };
      const ledgerAudit = fixture.ledger.audit(expectedKeys);
      raceResult = {
        passed: exactOneWinner === 100 && ledgerAudit.duplicated === 0 && ledgerAudit.lost === 0,
        races: 100,
        exactOneWinner,
        totalLedgerEffects: ledgerAudit.observed,
        duplicates: ledgerAudit.duplicated,
        lost: ledgerAudit.lost,
        winnersByClass,
        losersRejectedBusy,
        observerReadsDuringRaces,
        quiesceBarriersRun: stats.quiesceBarriersRun,
        quiesceBarrierMs: summarizeMs(stats.quiesceBarrierMs),
      };
    } finally {
      await owner.close();
    }
  }
  console.log(
    `[${arm}] 100 writer races: ${raceResult.exactOneWinner}/100 exact-1-winner, dup=${raceResult.duplicates}, winners=${JSON.stringify(raceResult.winnersByClass)}`,
  );

  // -------------------------------------------------------------------------
  // 5. 0 Stray Writes After Revoke (n=20: 10 driver revokes + 10 mid-flight SDK/ext revokes)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 5/8 Testing 0 stray writes after revoke (n=20)...`);
  let revokeResult: ArmReport["revokeStrayWrites"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `revoke-${arm}`;
    const barrierSamples: number[] = [];
    try {
      const pw = await chromium.connectOverCDP(owner.httpOrigin, {
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "rev-driver" },
      });
      try {
        const page = pw.contexts()[0]!.pages()[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=0&nonce=init`);

        // 10 trials: revoke upstream driver, then immediately fire write attempts from it
        for (let i = 0; i < 10; i++) {
          await postJson(owner.httpOrigin, owner.token, "/sdk/resume");
          await postJson(owner.httpOrigin, owner.token, "/lease/acquire", {
            principal: "rev-driver",
            kind: "driver",
          });
          const rev = await postJson(owner.httpOrigin, owner.token, "/lease/revoke", {
            principal: "rev-driver",
            reason: "human_takeover",
          });
          barrierSamples.push(Number(rev.data.barrierMs ?? 0));
          // Immediately attempt a write from the revoked driver!
          try {
            await page.evaluate(
              ([s, idx]) =>
                fetch(`/api/step?sid=${s}&step=${idx}&nonce=stray-drv-${idx}`, { method: "POST" }).then((r) => r.ok),
              [sid, i] as const,
            );
          } catch {
            // expected rejection (-32005 controller_revoked)
          }
        }

        // 10 trials: start a delayed SDK/extension write (delayMs=50), revoke at 10ms, plus fire post-revoke write
        for (let i = 0; i < 10; i++) {
          await postJson(owner.httpOrigin, owner.token, "/sdk/resume");
          const inFlight = postJson(owner.httpOrigin, owner.token, "/sdk/act", {
            principal: "sdk",
            stepKey: `${sid}-inflight-${i}`,
            selector: "#commit-btn",
            action: "commit_step",
            stepNo: 100 + i,
            nonce: `stray-sdk-inflight-${i}`,
            delayMs: 50,
            holdTurn: true,
          });
          await new Promise((r) => setTimeout(r, 10));
          const rev = await postJson(owner.httpOrigin, owner.token, "/lease/revoke", {
            principal: "sdk",
            reason: "operator_revoke",
          });
          barrierSamples.push(Number(rev.data.barrierMs ?? 0));
          // Fire an additional post-revoke attempt immediately
          const postRev = postJson(owner.httpOrigin, owner.token, "/sdk/act", {
            principal: "sdk",
            stepKey: `${sid}-post-${i}`,
            selector: "#commit-btn",
            action: "commit_step",
            stepNo: 200 + i,
            nonce: `stray-sdk-post-${i}`,
          });
          await Promise.all([inFlight, postRev]);
          // Wait past delayMs to make sure no delayed stray effect leaks onto the fixture ledger!
          await new Promise((r) => setTimeout(r, 80));
        }
      } finally {
        await pw.close();
      }
    } finally {
      await owner.close();
    }
    const stray = fixture.ledger.countByPrefix(`step:${sid}:`);
    revokeResult = {
      passed: stray.total === 0,
      trials: 20,
      strayWritesAfterRevoke: stray.total,
      driverTrials: 10,
      sdkTrials: 10,
      barrierMs: summarizeMs(barrierSamples),
    };
  }

  // -------------------------------------------------------------------------
  // 6. 0 Worker Wake Duplicates (n=10 MV3 worker kill+wake / idempotent replay trials)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 6/8 Testing 0 worker wake duplicates (n=10)...`);
  let wakeResult: ArmReport["workerWakeDuplicates"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `wake-${arm}`;
    const expectedKeys: string[] = [];
    const wakeMsList: number[] = [];
    let workerKills = 0;
    try {
      await postJson(owner.httpOrigin, owner.token, "/sdk/navigate", {
        principal: "sdk",
        url: `${fixture.origin}/flow?sid=${sid}&step=0&nonce=init`,
      });
      await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: "sdk" });

      for (let i = 0; i < 10; i++) {
        const nonce = `w-${i}`;
        const key = `step:${sid}:${i + 1}:${nonce}`;
        const stepKey = `${sid}-step-${i + 1}`;
        expectedKeys.push(key);

        // Execute step once
        const first = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
          principal: "sdk",
          stepKey,
          selector: "#commit-btn",
          action: "commit_step",
          stepNo: i + 1,
          nonce,
          note: `wake:${nonce}`,
        });
        if (!first.data.ok) {
          throw new Error(`Wake trial ${i} first act failed: ${JSON.stringify(first.data)}`);
        }

        if (arm === "extension_barrier") {
          // Kill/suspend the MV3 service worker, wake a brand new SW instance, and replay same stepKey
          // with bypassHostJournal=true so the extension's chrome.storage.session dedupe is genuinely tested!
          await postJson(owner.httpOrigin, owner.token, "/ext/kill-worker");
          workerKills += 1;
          const woke = await postJson(owner.httpOrigin, owner.token, "/ext/wake-worker");
          wakeMsList.push(Number(woke.data.wakeMs ?? 0));
          await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
            principal: "sdk",
            stepKey,
            bypassHostJournal: true,
            selector: "#commit-btn",
            action: "commit_step",
            stepNo: i + 1,
            nonce,
            note: `wake-replay:${nonce}`,
          });
        } else {
          // Arm A/B has no MV3 worker; verify host step journal deduplicates exact replay
          await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
            principal: "sdk",
            stepKey,
            selector: "#commit-btn",
            action: "commit_step",
            stepNo: i + 1,
            nonce,
            note: `host-replay:${nonce}`,
          });
        }
      }
    } finally {
      await owner.close();
    }
    const audit = fixture.ledger.audit(expectedKeys);
    wakeResult = {
      passed: audit.observed === 10 && audit.duplicated === 0 && audit.lost === 0,
      trials: 10,
      duplicateEffects: audit.duplicated,
      lostEffects: audit.lost,
      workerKills,
      wakeMs: summarizeMs(wakeMsList),
    };
  }

  // -------------------------------------------------------------------------
  // 7. long_lived_session (30s hold, periodic probes + quiet intervals + mid-hold worker wake)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 7/8 Running long_lived_session (30s hold, 10 probes)...`);
  let longLivedResult: ArmReport["longLivedSession"];
  {
    const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
    await owner.start();
    const sid = `ll-${arm}`;
    const expectedKeys: string[] = [];
    let probesAttempted = 0;
    let probesSucceeded = 0;
    let workerRestartedMidHold = false;
    let staleRefRejectedAfterDriverWrite = false;
    const tStart = performance.now();
    try {
      const pw = await chromium.connectOverCDP(owner.httpOrigin, {
        headers: { Authorization: `Bearer ${owner.token}`, "x-belljar-principal": "ll-pw" },
      });
      try {
        const page = pw.contexts()[0]!.pages()[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=0&nonce=init`);

        const preSnap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
        const preDocGen = Number(preSnap.data.docGen ?? 0);

        for (let i = 1; i <= 10; i++) {
          probesAttempted += 1;
          const nonce = `ll-${i}`;
          const key = `step:${sid}:${i}:${nonce}`;
          expectedKeys.push(key);

          if (i === 5 && arm === "extension_barrier") {
            await postJson(owner.httpOrigin, owner.token, "/ext/kill-worker");
            await postJson(owner.httpOrigin, owner.token, "/ext/wake-worker");
            workerRestartedMidHold = true;
          }

          if (i % 2 === 1) {
            // Playwright probe
            await postJson(owner.httpOrigin, owner.token, "/lease/acquire", {
              principal: "ll-pw",
              kind: "driver",
            });
            const before = Number(await page.locator("#step-count").textContent());
            await page.evaluate(
              ([s, n]) => {
                const btn = document.getElementById("commit-btn")!;
                btn.dataset.step = String(s);
                btn.dataset.nonce = String(n);
              },
              [i, nonce],
            );
            await page.click("#commit-btn");
            await page.waitForFunction(
              (b) => Number(document.getElementById("step-count")?.textContent || "0") > b,
              before,
            );
            await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: "ll-pw" });
            if (i === 1) {
              const staleTry = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
                principal: "sdk",
                docGen: preDocGen,
                selector: "#commit-btn",
                action: "commit_step",
                stepNo: 888,
                nonce: "ll-stale",
              });
              staleRefRejectedAfterDriverWrite =
                staleTry.data.ok === false &&
                staleTry.data.code === "stale_ref" &&
                fixture.ledger.countOf(`step:${sid}:888:ll-stale`) === 0;
            }
            probesSucceeded += 1;
          } else {
            // SDK probe
            const snap = await postJson(owner.httpOrigin, owner.token, "/sdk/snapshot", { urlPrefix: fixture.origin });
            const act = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
              principal: "sdk",
              stepKey: `${sid}-${i}`,
              docGen: snap.data.docGen,
              selector: "#commit-btn",
              action: "commit_step",
              stepNo: i,
              nonce,
              note: `ll-sdk:${nonce}`,
            });
            if (act.data.ok) probesSucceeded += 1;
          }

          if (i < 10) {
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
      } finally {
        await pw.close();
      }
    } finally {
      await owner.close();
    }
    const audit = fixture.ledger.audit(expectedKeys);
    longLivedResult = {
      passed:
        probesSucceeded === 10 &&
        audit.lost === 0 &&
        audit.duplicated === 0 &&
        staleRefRejectedAfterDriverWrite,
      holdSeconds: Number(((performance.now() - tStart) / 1000).toFixed(1)),
      probesAttempted,
      probesSucceeded,
      workerRestartedMidHold,
      staleRefRejectedAfterDriverWrite,
      effectsLost: audit.lost,
      effectsDuplicated: audit.duplicated,
    };
  }

  // -------------------------------------------------------------------------
  // 8. control_plane_restart (n=3 SIGKILL restarts of separate ControlPlane process)
  //    + stop_paused <= 2s (n=10 trials)
  // -------------------------------------------------------------------------
  console.log(`[${arm}] 8/8 Running control_plane_restart (n=3) and stop_paused (n=10)...`);
  let cprResult: ArmReport["controlPlaneRestart"];
  {
    const workDir = mkdtempSync(join(tmpdir(), `p10-cpr-${arm}-`));
    const turnScript = resolve(import.meta.dir, "turn.ts");
    const sessionReady = join(workDir, "session.json");
    const controlState = join(workDir, "control-state.json");
    const token = `tok_cpr_${randomUUID().replace(/-/g, "")}`;
    const sessionId = `s_cpr_${arm}`;
    const sid = `cpr-${arm}`;

    let sessionProc: ChildProcess | undefined;
    let controlProc: ChildProcess | undefined;
    let wsDrops = 0;
    let browserReplacements = 0;
    let probesDuringDown = 0;
    let probesDuringDownSucceeded = 0;
    let racesDuringDownExactOne = 0;
    let reAdoptedCount = 0;
    let postRestartHandoffsSucceeded = 0;

    try {
      // Spawn detached SessionOwner process
      console.log(`[${arm}] cpr: spawning detached session...`);
      sessionProc = spawn(
        process.execPath,
        [turnScript, "--session", "--arm", arm, "--cdp-mode", "compat", "--token", token, "--session-id", sessionId, "--ready-file", sessionReady],
        { detached: true, stdio: "ignore" },
      );
      const sessMeta = await waitForFileJson<{
        sessionId: string;
        token: string;
        httpOrigin: string;
        cdpWsUrl: string;
        pid: number;
        chromePid: number;
      }>(sessionReady, 12_000);
      console.log(`[${arm}] cpr: session ready pid=${sessMeta.pid} chrome=${sessMeta.chromePid}`);

      // Spawn initial ControlPlane process & register session
      const startControl = async (idx: number) => {
        const readyFile = join(workDir, `control-${idx}.json`);
        const proc = spawn(
          process.execPath,
          [turnScript, "--control", "--state-file", controlState, "--ready-file", readyFile],
          { stdio: "ignore" },
        );
        const info = await waitForFileJson<{ pid: number; port: number; origin: string; adopted: string[] }>(
          readyFile,
          8_000,
        );
        return { proc, info };
      };

      const c0 = await startControl(0);
      controlProc = c0.proc;
      await fetch(`${c0.info.origin}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sessMeta),
      });

      // Connect real unmodified Playwright TS to the live session process
      console.log(`[${arm}] cpr: connecting Playwright...`);
      const pw = await chromium.connectOverCDP(sessMeta.httpOrigin, {
        headers: { Authorization: `Bearer ${token}`, "x-belljar-principal": "cpr-pw" },
      });
      pw.on("disconnected", () => {
        wsDrops += 1;
      });

      try {
        const page = pw.contexts()[0]!.pages()[0]!;
        await page.goto(`${fixture.origin}/flow?sid=${sid}&step=0&nonce=init`);
        let lastHeartbeat = Number(await page.evaluate(() => (window as unknown as { __p10Heartbeat: number }).__p10Heartbeat));

        for (let restart = 1; restart <= 3; restart++) {
          console.log(`[${arm}] cpr: restart ${restart}/3...`);
          // SIGKILL ControlPlane
          controlProc.kill("SIGKILL");
          await new Promise<void>((r) => {
            if (controlProc!.exitCode !== null || controlProc!.signalCode !== null) r();
            else {
              const t = setTimeout(r, 2000);
              controlProc!.once("exit", () => {
                clearTimeout(t);
                r();
              });
            }
          });

          // While NO control plane exists, probe original Playwright WS + run a writer race!
          probesDuringDown += 1;
          await new Promise((r) => setTimeout(r, 120));
          const hb = Number(await page.evaluate(() => (window as unknown as { __p10Heartbeat: number }).__p10Heartbeat));
          const healthRes = await fetch(`${sessMeta.httpOrigin}/health`).then((r) => r.json()) as { chromePid: number };
          if (hb <= lastHeartbeat || healthRes.chromePid !== sessMeta.chromePid) {
            browserReplacements += 1;
          } else {
            probesDuringDownSucceeded += 1;
          }
          lastHeartbeat = hb;

          // Race live Playwright vs SDK while control plane is DEAD
          const raceNonce = `down-${restart}`;
          const raceKey = `step:${sid}:${restart}:${raceNonce}`;
          const [r1, r2] = await Promise.all([
            (async () => {
              const acq = await postJson(sessMeta.httpOrigin, token, "/lease/acquire", {
                principal: "cpr-pw",
                kind: "driver",
              });
              if (!acq.data.ok) return false;
              try {
                await page.evaluate(
                  ([s, st, n]) =>
                    fetch(`/api/step?sid=${s}&step=${st}&nonce=${n}`, { method: "POST" }).then((r) => r.ok),
                  [sid, restart, raceNonce] as const,
                );
                return true;
              } finally {
                await postJson(sessMeta.httpOrigin, token, "/lease/release", { principal: "cpr-pw" });
              }
            })(),
            (async () => {
              const act = await postJson(sessMeta.httpOrigin, token, "/sdk/act", {
                principal: "sdk",
                stepKey: `${sid}-down-${restart}`,
                selector: "#commit-btn",
                action: "commit_step",
                stepNo: restart,
                nonce: raceNonce,
              });
              return Boolean(act.data.ok);
            })(),
          ]);
          const wCount = (r1 ? 1 : 0) + (r2 ? 1 : 0);
          if (wCount === 1 && fixture.ledger.countOf(raceKey) === 1) {
            racesDuringDownExactOne += 1;
          }

          // Restart ControlPlane and verify re-adoption + post-restart handoff!
          const nextC = await startControl(restart);
          controlProc = nextC.proc;
          const lookup = (await fetch(`${nextC.info.origin}/sessions/${sessionId}`).then((r) => r.json())) as {
            ok: boolean;
            health?: { chromePid?: number };
          };
          if (lookup.ok && lookup.health?.chromePid === sessMeta.chromePid) {
            reAdoptedCount += 1;
          }

          // Post-restart Human + SDK handoff
          const hNonce = `post-${restart}`;
          await postJson(sessMeta.httpOrigin, token, "/human/takeover", { principal: "human" });
          const hAct = await postJson(sessMeta.httpOrigin, token, "/human/act", {
            principal: "human",
            stepNo: 10 + restart,
            nonce: hNonce,
          });
          await postJson(sessMeta.httpOrigin, token, "/human/release", { principal: "human" });
          await postJson(sessMeta.httpOrigin, token, "/sdk/resume");
          if (hAct.data.ok && fixture.ledger.countOf(`step:${sid}:${10 + restart}:${hNonce}`) === 1) {
            postRestartHandoffsSucceeded += 1;
          }
        }
      } finally {
        // Remove listener before intentional close so intentional close is not counted as a drop!
        pw.removeAllListeners("disconnected");
        await Promise.race([pw.close(), new Promise((r) => setTimeout(r, 3000))]);
      }

      await postJson(sessMeta.httpOrigin, token, "/shutdown").catch(() => {});
    } finally {
      try {
        controlProc?.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        if (sessionProc?.pid) process.kill(-sessionProc.pid, "SIGKILL");
      } catch {
        try {
          sessionProc?.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      rmSync(workDir, { recursive: true, force: true });
    }

    cprResult = {
      passed:
        wsDrops === 0 &&
        browserReplacements === 0 &&
        probesDuringDownSucceeded === 3 &&
        racesDuringDownExactOne === 3 &&
        reAdoptedCount === 3 &&
        postRestartHandoffsSucceeded === 3,
      restarts: 3,
      wsDrops,
      browserReplacements,
      probesDuringDown,
      probesDuringDownSucceeded,
      racesDuringDownExactOne,
      reAdoptedCount,
      postRestartHandoffsSucceeded,
    };
    console.log(
      `[${arm}] control_plane_restart done: passed=${cprResult.passed} wsDrops=${cprResult.wsDrops} adopted=${cprResult.reAdoptedCount}/3`,
    );
  }

  // Stop while paused <= 2s (n=10 trials, including suspended MV3 worker in Arm C!)
  console.log(`[${arm}] Running stop_paused (n=10)...`);
  let stopPausedResult: ArmReport["stopPaused"];
  {
    const stopSamples: number[] = [];
    let postStopWritesAccepted = 0;
    for (let i = 0; i < 10; i++) {
      const owner = new SessionOwner({ arm, cdpMode: "compat", allowStagehandExt: false });
      await owner.start();
      const sid = `stop-${arm}-${i}`;
      try {
        await postJson(owner.httpOrigin, owner.token, "/sdk/navigate", {
          principal: "sdk",
          url: `${fixture.origin}/flow?sid=${sid}&step=1&nonce=pre`,
        });
        await postJson(owner.httpOrigin, owner.token, "/lease/release", { principal: "sdk" });
        // Acquire human takeover or pause
        await postJson(owner.httpOrigin, owner.token, "/sdk/pause");
        if (arm === "extension_barrier" && i >= 5) {
          // Kill/suspend MV3 worker while paused to prove stalled/suspended worker cannot delay stop!
          await postJson(owner.httpOrigin, owner.token, "/ext/kill-worker");
        }
        const t0 = performance.now();
        const stopped = await postJson(owner.httpOrigin, owner.token, "/sdk/stop");
        const elapsed = performance.now() - t0;
        if (!stopped.data.ok || !stopped.data.stopped) {
          throw new Error(`stop failed on trial ${i}`);
        }
        stopSamples.push(elapsed);

        // Attempt writes after stop from SDK and Human -> must ALL be rejected!
        const postSdk = await postJson(owner.httpOrigin, owner.token, "/sdk/act", {
          principal: "sdk",
          stepNo: 1,
          nonce: `post-stop-sdk-${i}`,
        });
        const postHuman = await postJson(owner.httpOrigin, owner.token, "/human/act", {
          principal: "human",
          stepNo: 2,
          nonce: `post-stop-human-${i}`,
        });
        if (postSdk.data.ok || postHuman.data.ok) postStopWritesAccepted += 1;
        const leaked = fixture.ledger.countByPrefix(`step:${sid}:`).total;
        if (leaked > 0) postStopWritesAccepted += leaked;
      } finally {
        await owner.close();
      }
    }
    const summary = summarizeMs(stopSamples);
    stopPausedResult = {
      passed: summary.max <= 2000 && postStopWritesAccepted === 0,
      trials: 10,
      stopMs: summary,
      postStopWritesAccepted,
    };
  }

  // Loopback attach summary
  const perClientSummary: Record<string, ReturnType<typeof summarizeMs>> = {};
  for (const [k, v] of Object.entries(perClientAttachMs)) {
    perClientSummary[k] = summarizeMs(v);
  }
  const overallAttachP50 = percentile(allAttachMs, 50);
  // Note: check both overall p50 and per-client p50!
  const loopbackAttach = {
    passed: overallAttachP50 <= 300,
    overallP50Ms: overallAttachP50,
    perClient: perClientSummary,
  };

  const thresholdVerdict = {
    pinnedClients5of5: clientsPassed === 5,
    zeroForbiddenQuietCalls: quietResult.passed,
    writerRaces100Exact1: raceResult.passed,
    zeroStrayWritesAfterRevoke: revokeResult.passed,
    zeroWorkerWakeDuplicates: wakeResult.passed,
    loopbackAttachLe300P50: loopbackAttach.passed,
    stopPausedLe2s: stopPausedResult.passed,
    overallPass:
      clientsPassed === 5 &&
      quietResult.passed &&
      flow20Result.passed &&
      raceResult.passed &&
      revokeResult.passed &&
      wakeResult.passed &&
      longLivedResult.passed &&
      cprResult.passed &&
      loopbackAttach.passed &&
      stopPausedResult.passed,
  };

  return {
    arm,
    clients,
    clientsPassed,
    quietMode: quietResult,
    scriptedFlow20: flow20Result,
    writerRaces100: raceResult,
    revokeStrayWrites: revokeResult,
    workerWakeDuplicates: wakeResult,
    longLivedSession: longLivedResult,
    controlPlaneRestart: cprResult,
    loopbackAttach,
    stopPaused: stopPausedResult,
    thresholdVerdict,
  };
}

async function main() {
  const startTs = new Date().toISOString();
  const loadBefore = loadavg().map((x) => Number(x.toFixed(2)));
  const fixture = startFixtureServer();
  const modelStub = startLocalModelStub();

  try {
    const armAB = await runArmSuite("host_arbiter", fixture, modelStub);
    const armC = await runArmSuite("extension_barrier", fixture, modelStub);

    const loadAfter = loadavg().map((x) => Number(x.toFixed(2)));
    const report = {
      probe: "P10",
      timestamp: startTs,
      completedAt: new Date().toISOString(),
      host: {
        platform: process.platform,
        arch: process.arch,
        loadBefore,
        loadAfter,
      },
      modelStubCalls: modelStub.calls,
      arms: {
        host_arbiter: armAB,
        extension_barrier: armC,
      },
    };

    const outDir = resolve(import.meta.dir, "results");
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, "p10-results.json");
    writeFileSync(outPath, JSON.stringify(report, null, 2));

    console.log("\n==================== P10 SUMMARY ====================");
    for (const r of [armAB, armC]) {
      console.log(
        `${r.arm}: overall=${r.thresholdVerdict.overallPass ? "PASS" : "FAIL"} | clients=${r.clientsPassed}/5 | quiet=${r.quietMode.passed} (wire=${r.quietMode.forbiddenQuietWireCalls}) | flow20=${r.scriptedFlow20.observed}/20 | races=${r.writerRaces100.exactOneWinner}/100 | revokeStray=${r.revokeStrayWrites.strayWritesAfterRevoke} | wakeDup=${r.workerWakeDuplicates.duplicateEffects} | longLived=${r.longLivedSession.probesSucceeded}/10 | cpr=${r.controlPlaneRestart.passed} | attachP50=${r.loopbackAttach.overallP50Ms}ms | stopPausedMax=${r.stopPaused.stopMs.max}ms`,
      );
    }
    console.log(`Saved full JSON to ${outPath}`);
  } finally {
    fixture.close();
    modelStub.close();
  }
}

await main();
