// SPDX-License-Identifier: Apache-2.0
// Slice 06 real-driver acceptance harness.
// Drives the installed belljar binary, its auto-started daemon and real Chrome with the pinned
// upstream clients (Playwright TS 1.66.0, Playwright Python 1.66.0, Puppeteer 26.2.0,
// Browser Use 1.0.12, and Stagehand 4.5.0 typed refusal), plus invariants I06-I08.
//
// Usage (needs Python 3.11+):
//   bun run build:binary   # writes dist-bin/, use the one for this machine as <binary>
//   (cd bench/drivers && bun install && python3 -m venv .venv && .venv/bin/pip install playwright==1.66.0 browser-use==1.0.12)
//   NO_PROXY=127.0.0.1,localhost bun bench/drivers/run.ts <binary> <outDir> [scenario[,scenario...]]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";

const { chromium } = await import(Bun.resolveSync("playwright-core", import.meta.dir));
const puppeteer = (await import(Bun.resolveSync("puppeteer-core", import.meta.dir))).default;
const { localBrowser } = await import(Bun.resolveSync("@browserbasehq/stagehand", import.meta.dir));

const [bin = "", outDir = "", scenarioArg = "pw-ts,pw-py,puppeteer,browser-use,stagehand,tickets"] =
  process.argv.slice(2);
if (!bin || !outDir) {
  console.error("Usage: bun bench/drivers/run.ts <binary> <outDir> [scenarios]");
  process.exit(2);
}
const scenarios = new Set(scenarioArg.split(",").filter(Boolean));
mkdirSync(outDir, { recursive: true });

const PY_BIN = join(import.meta.dir, ".venv/bin/python");
const PY_SCRIPT = join(import.meta.dir, "py_clients.py");

// ---------------------------------------------------------------------------
// Independent Local Origin + Effect Ledger
// ---------------------------------------------------------------------------
class EffectLedger {
  private readonly counts = new Map<string, number>();
  private readonly log: Array<{ ts: number; key: string; actor: string; seq: number }> = [];

  record(key: string, actor: string): number {
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    this.log.push({ ts: Date.now(), key, actor, seq: next });
    return next;
  }

  forSid(sid: string): { total: number; keys: Record<string, number> } {
    const keys: Record<string, number> = {};
    let total = 0;
    for (const [k, c] of this.counts) {
      if (k.startsWith(`${sid}:`)) {
        keys[k] = c;
        total += c;
      }
    }
    return { total, keys };
  }
}

const ledger = new EffectLedger();
const originSrv: Server<undefined> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/flow") {
      const sid = u.searchParams.get("sid") ?? "default";
      const tab = u.searchParams.get("tab") ?? "1";
      const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Flow ${sid} tab ${tab}</title></head>
<body style="margin:0;padding:16px;font-family:sans-serif">
  <h1 id="heading">Tab ${tab} (${sid})</h1>
  <input id="note-input" type="text" value="" />
  <button id="commit-btn" type="button" style="position:fixed;left:20px;top:120px;width:180px;height:48px">Commit Step</button>
  <div id="step-count">0</div>
  <div id="last-status">idle</div>
  <script>
    let n = 0;
    const btn = document.getElementById("commit-btn");
    const note = document.getElementById("note-input");
    const cnt = document.getElementById("step-count");
    const st = document.getElementById("last-status");
    btn.addEventListener("click", async () => {
      n += 1;
      const actor = note.value || ("click-" + n);
      const res = await fetch("/api/step?sid=${encodeURIComponent(sid)}&tab=${encodeURIComponent(tab)}&n=" + n, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actor }),
      });
      const data = await res.json();
      cnt.textContent = String(n);
      st.textContent = "ok:" + data.key + ":" + data.count;
    });
  </script>
</body></html>`;
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (u.pathname === "/api/step" && req.method === "POST") {
      const sid = u.searchParams.get("sid") ?? "default";
      const tab = u.searchParams.get("tab") ?? "1";
      const n = u.searchParams.get("n") ?? "0";
      const body = (await req.json().catch(() => ({}))) as { actor?: string };
      const key = `${sid}:tab${tab}:step${n}`;
      const count = ledger.record(key, body.actor ?? "unknown");
      return Response.json({ ok: true, key, count });
    }
    return new Response("not found", { status: 404 });
  },
});
const originBase = `http://127.0.0.1:${originSrv.port}`;

// ---------------------------------------------------------------------------
// Deterministic Local OpenAI-Compatible Model Stub for Browser Use (0 API keys)
// ---------------------------------------------------------------------------
let buPlan = { tab1Url: "", tab2Url: "" };
let buCallSeq = 0;
const modelSrv: Server<undefined> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/v1/chat/completions" && req.method === "POST") {
      buCallSeq += 1;
      const body = (await req.json()) as { tools?: Array<{ function?: { name?: string } }> };
      const tools = body.tools ?? [];
      const pyTool = tools.find((t) => t.function?.name === "python") ?? tools[0];
      const finishTool = tools.find((t) => t.function?.name === "finish");
      if (buCallSeq === 1 && pyTool?.function?.name) {
        // Exercises tab tracking: new_tab -> commit on tab 2 -> switch back to tab 1 -> switch back to tab 2
        const code = [
          `tabs_before = list_tabs()`,
          `t1 = tabs_before[0]["target_id"] if tabs_before else None`,
          `t2 = new_tab(${JSON.stringify(buPlan.tab2Url)})`,
          `wait(0.25)`,
          `fill_input("#note-input", "browser-use-tab2")`,
          `js("document.getElementById('commit-btn').click()")`,
          `wait(0.35)`,
          `st = js("document.getElementById('last-status').textContent")`,
          `if t1: switch_tab(t1, activate=True)`,
          `wait(0.1)`,
          `switch_tab(t2, activate=True)`,
          `wait(0.1)`,
          `print("BU_DONE:", st, "TABS:", len(list_tabs()))`,
        ].join("\n");
        return Response.json({
          id: `chatcmpl-i06-${buCallSeq}`,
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
                    id: `call_i06_${buCallSeq}`,
                    type: "function",
                    function: { name: pyTool.function.name, arguments: JSON.stringify({ code }) },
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
          id: `chatcmpl-i06-${buCallSeq}`,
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
                    id: `call_i06_${buCallSeq}`,
                    type: "function",
                    function: {
                      name: "finish",
                      arguments: JSON.stringify({ result: "committed:tab2", success: true }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        });
      }
      return Response.json({
        id: `chatcmpl-i06-${buCallSeq}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "local-stub",
        choices: [
          { index: 0, message: { role: "assistant", content: "committed:tab2" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }
    return new Response("not found", { status: 404 });
  },
});
const modelOrigin = `http://127.0.0.1:${modelSrv.port}`;

// ---------------------------------------------------------------------------
// Isolated Installed-Binary Daemon Helper
// ---------------------------------------------------------------------------
function makeHome(name: string) {
  const dir = join(outDir, name);
  const homeDir = join(dir, "home");
  const tmpDir = `${join(dir, "tmp")}/`;
  const runtimeDir = join(dir, "run");
  const tracePath = join(dir, "cdp-trace.log");
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: homeDir,
    TMPDIR: tmpDir,
    BELLJAR_HOME: join(homeDir, ".belljar"),
    BELLJAR_RUNTIME_DIR: runtimeDir,
    BELLJAR_CDP_TRACE: tracePath,
    BELLJAR_DAEMON_IDLE_MS: "300000",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  return { dir, env, runtimeDir, tracePath };
}
type Home = ReturnType<typeof makeHome>;

async function cli(h: Home, session: string, args: string[]) {
  const p = Bun.spawn([bin, "browse", ...args, "--session", session, "--json"], {
    env: h.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {
    try {
      json = JSON.parse(err) as Record<string, unknown>;
    } catch {}
  }
  return { code, json, err: err.slice(0, 300) };
}

async function stopDaemon(h: Home) {
  const p = Bun.spawn([bin, "daemon", "stop"], { env: h.env, stdout: "pipe", stderr: "pipe" });
  await p.exited;
}

function readSession(h: Home, name: string) {
  const sdir = join(h.runtimeDir, "sessions");
  const cur = JSON.parse(readFileSync(join(sdir, `${name}.json`), "utf8")) as {
    endpoint: string;
    leaseId: string;
    generation: number;
    turn?: number;
  };
  const bearer = readFileSync(join(sdir, `${name}.bearer`), "utf8").trim();
  return { ...cur, bearer };
}

interface ControlResponseBody {
  grant?: { token: string; grantId: string };
  endpoint?: { cdpBasePath?: string; wsPath?: string };
  ticket?: { token: string; discoveryUrl: string; wsUrl: string; expiresAtMs: number };
  error?: { code?: string; reason?: string; retryable?: boolean; requestId?: string };
}

async function postControl(h: Home, name: string, body: Record<string, unknown>) {
  const s = readSession(h, name);
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${s.bearer}`,
      "if-match": `"g${s.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : {}) as ControlResponseBody };
}

function traceLines(h: Home): Array<{ method?: string; sessionId?: string }> {
  if (!existsSync(h.tracePath)) return [];
  return readFileSync(h.tracePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as { method?: string; sessionId?: string };
      } catch {
        return {};
      }
    });
}

interface RpcReply {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

async function openRawWs(wsUrl: string, headers?: Record<string, string>) {
  const ws = headers ? new WebSocket(wsUrl, { headers } as unknown as string[]) : new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map<number, (v: RpcReply) => void>();
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e) => {
      for (const fn of pending.values()) fn({ error: { code: -1, message: "socket_closed" } });
      pending.clear();
      resolve({ code: e.code, reason: e.reason });
    }),
  );
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as RpcReply;
    if (typeof msg.id === "number") {
      const fn = pending.get(msg.id);
      if (fn) {
        pending.delete(msg.id);
        fn(msg);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws_connect_failed")), { once: true });
  });
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<RpcReply>((resolve) => {
      const n = ++id;
      pending.set(n, resolve);
      ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (pending.delete(n)) resolve({ error: { code: -1, message: "timeout" } });
      }, 5000);
    });
  return { send, closed, close: () => ws.close() };
}

function extractSnapRef(snapJson: Record<string, unknown>): { ref: string; snapshotId: number } {
  const snap = snapJson.snapshot as
    | { snapshotId?: number; elements?: Array<{ ref?: string; role?: string; name?: string }> }
    | undefined;
  const snapshotId = snap?.snapshotId ?? 1;
  const btn =
    snap?.elements?.find((e) => e.role === "button" || e.name?.includes("Commit")) ?? snap?.elements?.[0];
  return { ref: btn?.ref ?? "@e1", snapshotId };
}

async function completeSdkAndHumanSteps(
  h: Home,
  sessionName: string,
  oldRef: { ref: string; snapshotId: number },
  expectedTab2Url: string,
) {
  const staleActPayload = JSON.stringify({
    op: "click",
    target: oldRef.ref,
    snapshotId: oldRef.snapshotId,
  });
  // 1. Pre-handoff ref must be refused before resume
  const refusedBeforeResume = await cli(h, sessionName, ["act", staleActPayload]);
  const refusedBeforeOk = refusedBeforeResume.code !== 0;

  // 2. Resume --reviewed returns fresh snapshot on Tab 2
  const resumed = await cli(h, sessionName, ["resume", "--reviewed"]);
  const resumeSnap = resumed.json.snapshot as { url?: string; snapshotId?: number } | undefined;
  const resumedOnTab2 =
    resumed.code === 0 && Boolean(resumeSnap?.url?.includes(expectedTab2Url.split("?")[1] ?? "tab=2"));

  // 3. Pre-handoff ref MUST still be refused after resume (never silently retargeted!)
  const refusedAfterResume = await cli(h, sessionName, ["act", staleActPayload]);
  const refusedAfterOk = refusedAfterResume.code !== 0;

  // 4. SDK clicks #commit-btn on Tab 2 -> effect #2
  const sdkSnap = await cli(h, sessionName, ["snapshot"]);
  const sdkClick = await cli(h, sessionName, ["click", "#commit-btn"]);
  const sdkOk = sdkSnap.code === 0 && sdkClick.code === 0;

  // 5. Human clicks #commit-btn via /live/input -> effect #3, then /live/return
  const liveIssued = await postControl(h, sessionName, {
    op: "issue",
    scope: "live_view",
    mode: "interactive",
  });
  const liveTok = liveIssued.json.grant?.token as string;
  const s = readSession(h, sessionName);
  const hClick = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/live/input`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveTok}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "click", x: 100, y: 144 }),
  });
  await new Promise((r) => setTimeout(r, 250));
  const hRet = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/live/return`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveTok}`, "content-type": "application/json" },
    body: "{}",
  });
  const humanOk = hClick.status === 200 && hRet.status === 200;
  return { refusedBeforeOk, resumedOnTab2, resumedUrl: resumeSnap?.url, refusedAfterOk, sdkOk, humanOk };
}

async function runPy(mode: string, args: Record<string, unknown>) {
  const p = Bun.spawn([PY_BIN, PY_SCRIPT, mode, JSON.stringify(args)], {
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  const last = out.trim().split("\n").filter(Boolean).at(-1) ?? "{}";
  try {
    return { code, parsed: JSON.parse(last) as Record<string, unknown>, stderr: err.slice(0, 400) };
  } catch {
    return {
      code,
      parsed: { ok: false, error: `unparseable: ${out.slice(0, 300)}` } as Record<string, unknown>,
      stderr: err.slice(0, 400),
    };
  }
}

const report: Record<string, unknown> = {
  binary: bin,
  loadBefore: Bun.spawnSync(["sysctl", "-n", "vm.loadavg"]).stdout.toString().trim(),
  scenarios: {} as Record<string, unknown>,
};
const outScenarios = report.scenarios as Record<string, unknown>;

try {
  // =========================================================================
  // 1. Playwright TS (playwright-core@1.66.0)
  // =========================================================================
  if (scenarios.has("pw-ts")) {
    const h = makeHome("pw-ts");
    const sid = "pw-ts";
    const tab1Url = `${originBase}/flow?sid=${sid}&tab=1`;
    const tab2Url = `${originBase}/flow?sid=${sid}&tab=2`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s", ["open", tab1Url, "--allow", originBase]);
      const preSnap = await cli(h, "s", ["snapshot"]);
      const oldRef = extractSnapRef(preSnap.json);
      const s = readSession(h, "s");

      // Compat issue + discovery without and with trailing slash
      const issued = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
      });
      const tok = issued.json.grant?.token ?? "";
      const cdpBase = `${s.endpoint}${issued.json.endpoint?.cdpBasePath ?? ""}`;
      const vNoSlash = await fetch(`${cdpBase}/json/version`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      const vSlash = await fetch(`${cdpBase}/json/version/`, { headers: { authorization: `Bearer ${tok}` } });
      const vSlashBody = await vSlash.text();
      const discoveryOk = vNoSlash.status === 200 && vSlash.status === 200 && !vSlashBody.includes(tok);

      // Unmodified Playwright TS connectOverCDP + newPage + commit
      const t0 = performance.now();
      const browser = await chromium.connectOverCDP(cdpBase, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      const attachMs = Number((performance.now() - t0).toFixed(2));
      let pageCount = 0;
      try {
        const ctx = browser.contexts()[0];
        if (!ctx) throw new Error("no browser context");
        const p2 = await ctx.newPage();
        await p2.goto(tab2Url, { waitUntil: "domcontentloaded" });
        await p2.fill("#note-input", "pw-ts-tab2");
        const before = Number(await p2.locator("#step-count").textContent());
        await p2.click("#commit-btn");
        await p2.waitForFunction(
          (b: number) => Number(document.getElementById("step-count")?.textContent || "0") > b,
          before,
        );
        pageCount = ctx.pages().length;
      } finally {
        await browser.close();
      }

      const handoff = await completeSdkAndHumanSteps(h, "s", oldRef, tab2Url);
      const effects = ledger.forSid(sid);

      // Negative: quiet mode denies Playwright TS with 0 Runtime.enable / Audits.enable frames on pipe
      const hq = makeHome("pw-ts-quiet");
      let quietRefused = false;
      let quietPipeForbidden = -1;
      try {
        await cli(hq, "sq", ["open", tab1Url, "--allow", originBase]);
        const sq = readSession(hq, "sq");
        const qIssued = await postControl(hq, "sq", {
          op: "issue",
          scope: "cdp_owner",
          compatibility: "quiet",
        });
        const qBase = `${sq.endpoint}${qIssued.json.endpoint?.cdpBasePath ?? ""}`;
        const qTok = qIssued.json.grant?.token ?? "";
        const traceBefore = traceLines(hq).length;
        try {
          const qb = await chromium.connectOverCDP(qBase, {
            headers: { Authorization: `Bearer ${qTok}` },
            timeout: 3000,
          });
          try {
            const qp = qb.contexts()[0]?.pages()[0];
            if (!qp) throw new Error("no quiet page");
            await qp.locator("#commit-btn").click({ timeout: 1500 });
          } finally {
            await qb.close();
          }
        } catch {
          quietRefused = true;
        }
        const added = traceLines(hq).slice(traceBefore);
        quietPipeForbidden = added.filter(
          (f) => f.method === "Runtime.enable" || f.method === "Audits.enable",
        ).length;
      } finally {
        await stopDaemon(hq);
      }

      const pass =
        discoveryOk &&
        pageCount === 2 &&
        handoff.refusedBeforeOk &&
        handoff.resumedOnTab2 &&
        handoff.refusedAfterOk &&
        handoff.sdkOk &&
        handoff.humanOk &&
        effects.total === 3 &&
        quietRefused &&
        quietPipeForbidden === 0;
      res = {
        pass,
        version: "1.66.0",
        attachMs,
        discoveryOk,
        pageCount,
        handoff,
        effects,
        quietRefused,
        quietPipeForbidden,
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios["pw-ts"] = res;
    console.log("pw-ts:", JSON.stringify(res));
  }

  // =========================================================================
  // 2. Playwright Python (playwright==1.66.0)
  // =========================================================================
  if (scenarios.has("pw-py")) {
    const h = makeHome("pw-py");
    const sid = "pw-py";
    const tab1Url = `${originBase}/flow?sid=${sid}&tab=1`;
    const tab2Url = `${originBase}/flow?sid=${sid}&tab=2`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s", ["open", tab1Url, "--allow", originBase]);
      const preSnap = await cli(h, "s", ["snapshot"]);
      const oldRef = extractSnapRef(preSnap.json);
      const s = readSession(h, "s");
      const issued = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
      });
      const tok = issued.json.grant?.token ?? "";
      const cdpBase = `${s.endpoint}${issued.json.endpoint?.cdpBasePath ?? ""}`;

      const py = await runPy("playwright", { cdpUrl: cdpBase, token: tok, fixtureUrl: tab1Url, tab2Url });
      if (!py.parsed.ok) throw new Error(String(py.parsed.error ?? py.stderr));

      const handoff = await completeSdkAndHumanSteps(h, "s", oldRef, tab2Url);
      const effects = ledger.forSid(sid);

      // Negative: quiet mode refuses Playwright Python
      const hq = makeHome("pw-py-quiet");
      let quietRefused = false;
      let quietPipeForbidden = -1;
      try {
        await cli(hq, "sq", ["open", tab1Url, "--allow", originBase]);
        const sq = readSession(hq, "sq");
        const qIssued = await postControl(hq, "sq", {
          op: "issue",
          scope: "cdp_owner",
          compatibility: "quiet",
        });
        const traceBefore = traceLines(hq).length;
        const pyQ = await runPy("playwright-quiet", {
          cdpUrl: `${sq.endpoint}${qIssued.json.endpoint?.cdpBasePath ?? ""}`,
          token: qIssued.json.grant?.token ?? "",
        });
        quietRefused = Boolean(pyQ.parsed.ok && pyQ.parsed.refused);
        quietPipeForbidden = traceLines(hq)
          .slice(traceBefore)
          .filter((f) => f.method === "Runtime.enable" || f.method === "Audits.enable").length;
      } finally {
        await stopDaemon(hq);
      }

      const pass =
        py.parsed.pageCount === 2 &&
        handoff.refusedBeforeOk &&
        handoff.resumedOnTab2 &&
        handoff.refusedAfterOk &&
        handoff.sdkOk &&
        handoff.humanOk &&
        effects.total === 3 &&
        quietRefused &&
        quietPipeForbidden === 0;
      res = {
        pass,
        version: py.parsed.version,
        attachMs: py.parsed.attachMs,
        pageCount: py.parsed.pageCount,
        handoff,
        effects,
        quietRefused,
        quietPipeForbidden,
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios["pw-py"] = res;
    console.log("pw-py:", JSON.stringify(res));
  }

  // =========================================================================
  // 3. Puppeteer (puppeteer-core@26.2.0)
  // =========================================================================
  if (scenarios.has("puppeteer")) {
    const h = makeHome("puppeteer");
    const sid = "puppeteer";
    const tab1Url = `${originBase}/flow?sid=${sid}&tab=1`;
    const tab2Url = `${originBase}/flow?sid=${sid}&tab=2`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s", ["open", tab1Url, "--allow", originBase]);
      const preSnap = await cli(h, "s", ["snapshot"]);
      const oldRef = extractSnapRef(preSnap.json);
      const s = readSession(h, "s");
      const issued = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
      });
      const tok = issued.json.grant?.token ?? "";
      const cdpWs = `${s.endpoint.replace(/^http/, "ws")}${issued.json.endpoint?.wsPath ?? ""}`;

      const t0 = performance.now();
      const browser = await puppeteer.connect({
        browserWSEndpoint: cdpWs,
        headers: { Authorization: `Bearer ${tok}` },
      });
      const attachMs = Number((performance.now() - t0).toFixed(2));
      let pageCount = 0;
      try {
        const pages1 = await browser.pages();
        const p1 = pages1[0];
        if (!p1) throw new Error("no puppeteer page");
        const p2 = await browser.newPage();
        await p2.goto(tab2Url, { waitUntil: "domcontentloaded" });
        await p2.type("#note-input", "pptr-tab2");
        const before = Number(
          await p2.$eval("#step-count", (el: { textContent: string | null }) => el.textContent || "0"),
        );
        await p2.click("#commit-btn");
        await p2.waitForFunction(
          (b: number) => Number(document.getElementById("step-count")?.textContent || "0") > b,
          {},
          before,
        );
        // Exercise tab switching (activate tab 1 then back to tab 2) and close/detach (open + close tab 3)
        await p1.bringToFront();
        await p2.bringToFront();
        const p3 = await browser.newPage();
        const pagesWith3 = (await browser.pages()).length;
        await p3.close();
        await new Promise((r) => setTimeout(r, 150));
        pageCount = pagesWith3 === 3 ? (await browser.pages()).length : -1;
      } finally {
        await browser.disconnect();
      }

      const handoff = await completeSdkAndHumanSteps(h, "s", oldRef, tab2Url);
      const effects = ledger.forSid(sid);

      // Negative cases: other Audits.* denied in compat; Audits.enable denied in quiet & observer; 0 pipe frames
      const compatRaw = await openRawWs(cdpWs, { Authorization: `Bearer ${tok}` });
      let otherAuditsDenied = false;
      try {
        const r1 = await compatRaw.send("Audits.disable");
        const r2 = await compatRaw.send("Audits.checkContrast");
        const r3 = await compatRaw.send("Audits.getEncodedResponse", { requestId: "1", encoding: "webp" });
        otherAuditsDenied =
          r1.error?.code === -32003 && r2.error?.code === -32003 && r3.error?.code === -32003;
      } finally {
        compatRaw.close();
      }
      await cli(h, "s", ["resume", "--reviewed"]);

      const hq = makeHome("pptr-quiet");
      let quietAuditsDenied = false;
      let observerAuditsDenied = false;
      let quietPipeAudits = -1;
      try {
        await cli(hq, "sq", ["open", tab1Url, "--allow", originBase]);
        const sq = readSession(hq, "sq");
        const qOwner = await postControl(hq, "sq", {
          op: "issue",
          scope: "cdp_owner",
          compatibility: "quiet",
        });
        const qObs = await postControl(hq, "sq", { op: "issue", scope: "cdp_observer" });
        const qWsUrl = `${sq.endpoint.replace(/^http/, "ws")}${qOwner.json.endpoint?.wsPath ?? ""}`;
        const traceBefore = traceLines(hq).length;
        const qWs = await openRawWs(qWsUrl, { Authorization: `Bearer ${qOwner.json.grant?.token ?? ""}` });
        const qRes = await qWs.send("Audits.enable");
        quietAuditsDenied = qRes.error?.code === -32003;
        qWs.close();
        const oWs = await openRawWs(qWsUrl, { Authorization: `Bearer ${qObs.json.grant?.token ?? ""}` });
        const oRes = await oWs.send("Audits.enable");
        observerAuditsDenied = oRes.error?.code === -32003;
        oWs.close();
        quietPipeAudits = traceLines(hq)
          .slice(traceBefore)
          .filter((f) => f.method?.startsWith("Audits.") || f.method === "Runtime.enable").length;
      } finally {
        await stopDaemon(hq);
      }

      const pass =
        pageCount === 2 &&
        handoff.refusedBeforeOk &&
        handoff.resumedOnTab2 &&
        handoff.refusedAfterOk &&
        handoff.sdkOk &&
        handoff.humanOk &&
        effects.total === 3 &&
        otherAuditsDenied &&
        quietAuditsDenied &&
        observerAuditsDenied &&
        quietPipeAudits === 0;
      res = {
        pass,
        version: "26.2.0",
        attachMs,
        pageCount,
        handoff,
        effects,
        otherAuditsDenied,
        quietAuditsDenied,
        observerAuditsDenied,
        quietPipeAudits,
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios.puppeteer = res;
    console.log("puppeteer:", JSON.stringify(res));
  }

  // =========================================================================
  // 4. Browser Use (browser-use==1.0.12) via loopback ticket + tab tracking
  // =========================================================================
  if (scenarios.has("browser-use")) {
    const h = makeHome("browser-use");
    const sid = "browser-use";
    const tab1Url = `${originBase}/flow?sid=${sid}&tab=1`;
    const tab2Url = `${originBase}/flow?sid=${sid}&tab=2`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s", ["open", tab1Url, "--allow", originBase]);
      const preSnap = await cli(h, "s", ["snapshot"]);
      const oldRef = extractSnapRef(preSnap.json);
      const issued = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        ticketTtlMs: 30_000,
      });
      if (issued.status !== 201 || !issued.json.ticket?.discoveryUrl) {
        throw new Error(`ticket issue failed: ${issued.status} ${JSON.stringify(issued.json)}`);
      }
      const ticketDiscoveryUrl = issued.json.ticket.discoveryUrl as string;
      const ticketToken = issued.json.ticket.token as string;
      if (!ticketToken.startsWith("belljar_t1_")) {
        throw new Error(`unexpected ticket format: ${ticketToken.slice(0, 12)}`);
      }

      buPlan = { tab1Url, tab2Url };
      buCallSeq = 0;
      const py = await runPy("browser-use", {
        cdpUrl: ticketDiscoveryUrl,
        modelBaseUrl: `${modelOrigin}/v1`,
        tab2Url,
      });
      if (!py.parsed.ok) throw new Error(String(py.parsed.error ?? py.stderr));

      const handoff = await completeSdkAndHumanSteps(h, "s", oldRef, tab2Url);
      const effects = ledger.forSid(sid);
      const pass =
        handoff.refusedBeforeOk &&
        handoff.resumedOnTab2 &&
        handoff.refusedAfterOk &&
        handoff.sdkOk &&
        handoff.humanOk &&
        effects.total === 3 &&
        Number(py.parsed.socketBudgetBytes) < 103;
      res = {
        pass,
        version: py.parsed.version,
        attachMs: py.parsed.attachMs,
        bhRuntimeDirBytes: py.parsed.bhRuntimeDirBytes,
        socketBudgetBytes: py.parsed.socketBudgetBytes,
        modelCalls: buCallSeq,
        handoff,
        effects,
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios["browser-use"] = res;
    console.log("browser-use:", JSON.stringify(res));
  }

  // =========================================================================
  // 5. Stagehand v4 (@browserbasehq/stagehand@4.5.0) typed refusal until 09
  // =========================================================================
  if (scenarios.has("stagehand")) {
    const h = makeHome("stagehand");
    const tab1Url = `${originBase}/flow?sid=stagehand&tab=1`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s", ["open", tab1Url, "--allow", originBase]);
      // 5a. Control-plane typed refusal when requesting extensions
      const extReq = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        extensions: ["stagehand-v4"],
      });
      const controlTypedRefusal =
        extReq.status === 403 &&
        extReq.json.error?.code === "forbidden" &&
        extReq.json.error?.reason === "extension_confinement_unavailable" &&
        extReq.json.error?.retryable === false;

      // 5b. Real unmodified Stagehand v4 localBrowser.connect against compat endpoint
      const compat = await postControl(h, "s", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        ticketTtlMs: 20_000,
      });
      const s = readSession(h, "s");
      const cdpWs = `${s.endpoint.replace(/^http/, "ws")}${compat.json.endpoint?.wsPath ?? ""}`;
      const tok = compat.json.grant?.token ?? "";
      const ticketWs = compat.json.ticket?.wsUrl ?? cdpWs;
      const traceBefore = traceLines(h).length;
      let stagehandError = "";
      let stagehandRefused = false;
      try {
        const sh = await localBrowser.connect({
          cdpUrl: cdpWs,
          headers: { Authorization: `Bearer ${tok}` },
          extensionCdpUrl: ticketWs,
        });
        await sh.disconnect();
      } catch (err) {
        stagehandError = err instanceof Error ? err.message : String(err);
        stagehandRefused = stagehandError.includes("extension_confinement_unavailable");
      }
      const extPipeCalls = traceLines(h)
        .slice(traceBefore)
        .filter((f) => f.method?.startsWith("Extensions.")).length;

      const pass = controlTypedRefusal && stagehandRefused && extPipeCalls === 0;
      res = {
        pass,
        version: "4.5.0",
        controlStatus: extReq.status,
        controlError: extReq.json.error,
        controlTypedRefusal,
        stagehandRefused,
        stagehandError: stagehandError.slice(0, 220),
        extPipeCalls,
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios.stagehand = res;
    console.log("stagehand:", JSON.stringify(res));
  }

  // =========================================================================
  // 6. Loopback Ticket Security + I06/I07 Dual-Socket Revocation
  // =========================================================================
  if (scenarios.has("tickets")) {
    const h = makeHome("tickets");
    const tab1Url = `${originBase}/flow?sid=tickets&tab=1`;
    let res: Record<string, unknown> = { pass: false };
    try {
      await cli(h, "s1", ["open", tab1Url, "--allow", originBase]);
      await cli(h, "s2", ["open", tab1Url, "--allow", originBase]);
      const s1 = readSession(h, "s1");
      const s2 = readSession(h, "s2");

      // Issue short-lived ticket on s1 (120 ms) -> test expiry
      const shortIssued = await postControl(h, "s1", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        ticketTtlMs: 120,
      });
      if (shortIssued.status !== 201 || !shortIssued.json.ticket?.token) {
        throw new Error(
          `short ticket issue failed: ${shortIssued.status} ${JSON.stringify(shortIssued.json)}`,
        );
      }
      const shortTok = shortIssued.json.ticket.token;
      const base1 = `${s1.endpoint}${shortIssued.json.endpoint?.cdpBasePath ?? ""}`;
      const base2 = `${s2.endpoint}/v1/leases/${encodeURIComponent(s2.leaseId)}/cdp`;

      // Valid before expiry
      const beforeExp = await fetch(`${base1}/json/version?ticket=${encodeURIComponent(shortTok)}`);
      // Wrong lease refused
      const wrongLease = await fetch(`${base2}/json/version?ticket=${encodeURIComponent(shortTok)}`);
      // Non-CDP route refused
      const nonCdp = await fetch(
        `${s1.endpoint}/v1/leases/${encodeURIComponent(s1.leaseId)}/downloads?ticket=${encodeURIComponent(shortTok)}`,
      );
      // API key & raw grant token in URL refused
      const apiKeyInUrl = await fetch(`${base1}/json/version?ticket=belljar_sk_fake_key`);
      const grantInUrl = await fetch(
        `${base1}/json/version?token=${encodeURIComponent(shortIssued.json.grant?.token ?? "")}`,
      );
      // Disallowed cross-origin header refused (I06)
      const badOrigin = await fetch(`${base1}/json/version`, {
        headers: {
          authorization: `Bearer ${shortIssued.json.grant?.token ?? ""}`,
          origin: "https://evil.example",
        },
      });
      // Anonymous WS upgrade refused
      const anonWs = await fetch(`${s1.endpoint}/v1/leases/${encodeURIComponent(s1.leaseId)}/cdp/ws`);

      // Wait for expiry
      await new Promise((r) => setTimeout(r, 180));
      const afterExp = await fetch(`${base1}/json/version?ticket=${encodeURIComponent(shortTok)}`);

      // Dual-socket revocation (header WS + ticket WS on same grant revoke together, 0 stray frames)
      const dualIssued = await postControl(h, "s1", {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        ticketTtlMs: 20_000,
      });
      const grantTok = dualIssued.json.grant?.token ?? "";
      const grantId = dualIssued.json.grant?.grantId ?? "";
      const wsBase = `${s1.endpoint.replace(/^http/, "ws")}${dualIssued.json.endpoint?.wsPath ?? ""}`;
      const wsHeader = await openRawWs(wsBase, { Authorization: `Bearer ${grantTok}` });
      const wsTicket = await openRawWs(dualIssued.json.ticket?.wsUrl ?? "");
      const rev = await postControl(h, "s1", { op: "revoke", grantId });
      const [c1, c2] = await Promise.all([wsHeader.closed, wsTicket.closed]);
      const afterRevokeTicket = await fetch(
        `${base1}/json/version?ticket=${encodeURIComponent(dualIssued.json.ticket?.token ?? "")}`,
      );

      const pass =
        beforeExp.status === 200 &&
        wrongLease.status === 403 &&
        nonCdp.status === 401 &&
        apiKeyInUrl.status === 401 &&
        grantInUrl.status === 401 &&
        badOrigin.status === 403 &&
        anonWs.status === 401 &&
        afterExp.status === 410 &&
        rev.status === 204 &&
        c1.code === 4403 &&
        c2.code === 4403 &&
        afterRevokeTicket.status === 403;
      res = {
        pass,
        statuses: {
          beforeExp: beforeExp.status,
          wrongLease: wrongLease.status,
          nonCdp: nonCdp.status,
          apiKeyInUrl: apiKeyInUrl.status,
          grantInUrl: grantInUrl.status,
          badOrigin: badOrigin.status,
          anonWs: anonWs.status,
          afterExp: afterExp.status,
          revoke: rev.status,
          afterRevokeTicket: afterRevokeTicket.status,
        },
        dualCloseCodes: [c1.code, c2.code],
      };
    } catch (e) {
      res = { pass: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      await stopDaemon(h);
    }
    outScenarios.tickets = res;
    console.log("tickets:", JSON.stringify(res));
  }
} finally {
  originSrv.stop(true);
  modelSrv.stop(true);
}

report.loadAfter = Bun.spawnSync(["sysctl", "-n", "vm.loadavg"]).stdout.toString().trim();
report.allPass = Object.values(outScenarios).every((s) => Boolean((s as { pass?: boolean }).pass));
writeFileSync(join(outDir, "results.json"), JSON.stringify(report, null, 2));
console.log("SUMMARY allPass=", report.allPass);
process.exit(report.allPass ? 0 : 1);
