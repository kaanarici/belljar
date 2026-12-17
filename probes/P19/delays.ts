// SPDX-License-Identifier: Apache-2.0
// P19 harness: 1,000+ typed clicks/arm (f0-form + scripted_flow_20) plus held-out
// delayed navigation, rerender, moving-target, no-op, server rejection, and lost-reply suite.
//
// Usage:
//   bun probes/P19/delays.ts [--clicks 1000] [--flows 5] [--reps 5] [--out <json>]

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { cpus, loadavg, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActionOutcome,
  type ClickExpectation,
  type ClickReceipt,
  chromeVersionString,
  detectChromeBinary,
  launchIsolatedChrome,
  type ManagedChrome,
  P19Session,
  type SettleArm,
} from "./settle.ts";

const ARMS: readonly SettleArm[] = ["fixed_waits", "positive_evidence", "positive_evidence_adaptive"];

const argv = process.argv.slice(2);
const numFlag = (name: string, fallback: number): number => {
  const i = argv.indexOf(name);
  if (i < 0 || i + 1 >= argv.length) return fallback;
  const v = Number(argv[i + 1]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const strFlag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};

const CLICKS_PER_ARM = numFlag("--clicks", 1000);
const FLOWS_PER_ARM = numFlag("--flows", 5);
const STEPS_PER_FLOW = 20;
const DELAY_REPS = numFlag("--reps", 5);
const OUT_PATH = strFlag("--out");

const r2 = (n: number): number => Math.round(n * 100) / 100;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function bootstrapMedianCi95(samples: readonly number[], seed = 1337, iters = 400): [number, number] {
  if (samples.length === 0) return [0, 0];
  let s = seed >>> 0;
  const nextU32 = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
  const n = samples.length;
  const meds: number[] = [];
  const draw = new Array<number>(n);
  for (let k = 0; k < iters; k++) {
    for (let i = 0; i < n; i++) {
      draw[i] = samples[nextU32() % n] ?? 0;
    }
    draw.sort((a, b) => a - b);
    meds.push(percentile(draw, 0.5));
  }
  meds.sort((a, b) => a - b);
  return [r2(percentile(meds, 0.025)), r2(percentile(meds, 0.975))];
}

interface DistSummary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number | null;
  p99Raw: number;
  max: number;
  mean: number;
  ci95Median: [number, number];
}

function summarize(samples: readonly number[]): DistSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: r2(sorted[0] ?? 0),
    p50: r2(percentile(sorted, 0.5)),
    p95: r2(percentile(sorted, 0.95)),
    p99: sorted.length >= 1000 ? r2(percentile(sorted, 0.99)) : null,
    p99Raw: r2(percentile(sorted, 0.99)),
    max: r2(sorted[sorted.length - 1] ?? 0),
    mean: sorted.length > 0 ? r2(sum / sorted.length) : 0,
    ci95Median: bootstrapMedianCi95(samples),
  };
}

/** Authoritative server-side ledger recording every committed destination write. */
class EffectLedger {
  private readonly counts = new Map<string, number>();
  private seq = 0;

  record(key: string): { seq: number; count: number } {
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    this.seq += 1;
    return { seq: this.seq, count };
  }

  countOf(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  totalForPrefix(prefix: string): number {
    let sum = 0;
    for (const [k, v] of this.counts) {
      if (k.startsWith(prefix)) sum += v;
    }
    return sum;
  }

  audit(expectedKeys: readonly string[]): { expected: number; observed: number; lost: number; duplicated: number } {
    let observed = 0;
    let lost = 0;
    let duplicated = 0;
    for (const k of expectedKeys) {
      const c = this.counts.get(k) ?? 0;
      if (c === 0) lost++;
      else {
        observed++;
        if (c > 1) duplicated += c - 1;
      }
    }
    return { expected: expectedKeys.length, observed, lost, duplicated };
  }
}

interface FixtureServer {
  readonly origin: string;
  readonly ledger: EffectLedger;
  close(): Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(body, "utf8")),
    "cache-control": "no-store",
  });
  res.end(body);
}

// Exact B3 f0-form HTML (mirrors packages/evals/src/ruler/fixtures-v2.ts).
function buildF0FormHtml(): string {
  return [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar Ruler F0 Form</title></head><body>",
    "<main><h1>F0 Regression Anchor Form</h1><form id='bench-form'>",
    "<label for='search'>Search</label><input id='search' type='text' placeholder='Search query' />",
    "<label for='note'>Note</label><input id='note' type='text' placeholder='Short note' />",
    "<label for='category'>Category</label><select id='category'><option value='all'>All</option><option value='api'>API</option><option value='cli'>CLI</option></select>",
    "<button id='apply-btn' type='button'>Apply Filter</button><button id='reset-btn' type='button'>Reset</button>",
    "</form><div id='bench-output'>ready</div></main><script>",
    "const p=new URLSearchParams(location.search);let clicks=0;",
    "const s=document.querySelector('#search'),n=document.querySelector('#note'),c=document.querySelector('#category'),o=document.querySelector('#bench-output');",
    "document.querySelector('#apply-btn').addEventListener('click',async()=>{clicks+=1;",
    "const r=await fetch('/api/f0/submit',{method:'POST',headers:{'content-type':'application/json'},",
    "body:JSON.stringify({sampleId:p.get('sampleId')||'f0-sample-'+clicks,target:'f0:submit',clicks})});",
    "const d=await r.json();o.textContent='applied:'+d.seq+':'+d.target+':'+s.value;});",
    "document.querySelector('#reset-btn').addEventListener('click',()=>{s.value='';n.value='';c.value='all';o.textContent='reset';});",
    "</script></body></html>",
  ].join("\n");
}

// Exact bench/arch-suite scripted_flow_20 HTML.
function buildFlowHtml(sid: string, pageNum: number): string {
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

// Held-out adversarial page covering delayed nav, rerenders, ambient ticker, moving target, no-ops, rejections, lost replies.
function buildDelaysPageHtml(nonce: string, mode: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>P19 Held-Out Delay Fixture (${mode})</title>
<style>
  body { font-family: system-ui, sans-serif; padding: 24px; }
  button, a { display: inline-block; margin: 8px 0; padding: 8px 16px; font-size: 14px; }
  #move-zone { position: relative; height: 140px; width: 320px; border: 1px solid #ccc; margin-top: 12px; }
  #decoy-btn { position: absolute; left: 10px; top: 10px; z-index: 1; background: #fee; }
  #move-btn { position: absolute; left: 10px; top: 10px; z-index: 2; background: #dfd; }
  @keyframes slideDown {
    from { transform: translateY(0px); }
    to { transform: translateY(80px); }
  }
  .css-moving { animation: slideDown 140ms linear forwards; }
</style>
</head>
<body>
  <h1>P19 Delay Fixture: ${mode}</h1>
  <div id="live-ticker">tick:0</div>
  <div id="status">idle</div>
  <div id="rerender-host">
    <button id="rerender-btn" type="button">Rerender Submit</button>
  </div>
  <div>
    <button id="delayed-nav-js-btn" type="button">Delayed JS Nav</button>
    <a id="delayed-nav-server-link" href="/p19/slow-redirect?nonce=${encodeURIComponent(nonce)}&delayMs=160">Delayed Server Nav</a>
    <button id="delayed-api-btn" type="button">Delayed API With Spinner</button>
    <button id="noop-silent-btn" type="button">Silent No-Op</button>
    <button id="noop-ticker-btn" type="button">Ticker No-Op</button>
    <button id="noop-spinner-btn" type="button">Delayed Spinner No-Op</button>
    <button id="reject-500-btn" type="button">Server Reject 500</button>
    <button id="reject-422-btn" type="button">Server Reject 422</button>
    <button id="lost-reset-btn" type="button">Lost Reply TCP Reset</button>
    <button id="lost-hang-btn" type="button">Lost Reply Hang</button>
    <label><input id="local-checkbox" type="checkbox" /> Local Toggle</label>
  </div>
  <div id="move-zone">
    <button id="decoy-btn" type="button">Decoy Danger</button>
    <button id="move-btn" type="button">Moving Submit</button>
  </div>
  <script>
    const NONCE = ${JSON.stringify(nonce)};
    const MODE = ${JSON.stringify(mode)};
    const statusEl = document.getElementById("status");
    const tickerEl = document.getElementById("live-ticker");

    if (MODE === "ambient_ticker") {
      let t = 0;
      setInterval(() => {
        t += 1;
        tickerEl.textContent = "tick:" + t;
      }, 15);
    }

    document.getElementById("delayed-nav-js-btn").addEventListener("click", () => {
      setTimeout(() => {
        location.assign("/p19/dest?case=delayed_nav_js&nonce=" + encodeURIComponent(NONCE));
      }, 130);
    });

    document.getElementById("delayed-api-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      const res = await fetch("/api/p19/delayed-commit?nonce=" + encodeURIComponent(NONCE) + "&delayMs=130", { method: "POST" });
      const data = await res.json();
      statusEl.textContent = "committed:" + data.key;
    });

    document.getElementById("noop-silent-btn").addEventListener("click", () => {
      // Intentional silent no-op.
    });

    document.getElementById("noop-ticker-btn").addEventListener("click", () => {
      // Intentional dead button on a page with an ambient 15ms ticker.
    });

    document.getElementById("noop-spinner-btn").addEventListener("click", () => {
      statusEl.textContent = "Working...";
      setTimeout(() => {
        statusEl.textContent = "idle";
      }, 85);
    });

    const wireReject = (id, code) => {
      document.getElementById(id).addEventListener("click", async () => {
        statusEl.textContent = "Submitting...";
        const res = await fetch("/api/p19/reject?status=" + code + "&nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        await res.text();
        statusEl.textContent = "rejected:" + res.status;
      });
    };
    wireReject("reject-500-btn", 500);
    wireReject("reject-422-btn", 422);

    document.getElementById("lost-reset-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      try {
        await fetch("/api/p19/lost-reset?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        statusEl.textContent = "unexpected-ok";
      } catch {
        statusEl.textContent = "network-error";
      }
    });

    document.getElementById("lost-hang-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      try {
        await fetch("/api/p19/lost-hang?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        statusEl.textContent = "unexpected-ok";
      } catch {
        statusEl.textContent = "network-error";
      }
    });

    const wireRerenderBtn = (el) => {
      el.addEventListener("click", async () => {
        const res = await fetch("/api/p19/rerender-commit?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        const data = await res.json();
        statusEl.textContent = "rerender-ok:" + data.key;
      });
    };
    wireRerenderBtn(document.getElementById("rerender-btn"));

    window.__triggerPreClickRerender = () => {
      const host = document.getElementById("rerender-host");
      const spacer = document.createElement("div");
      spacer.style.height = "48px";
      spacer.textContent = "Inserted banner";
      const fresh = document.createElement("button");
      fresh.id = "rerender-btn";
      fresh.type = "button";
      fresh.textContent = "Rerender Submit";
      wireRerenderBtn(fresh);
      host.replaceChildren(spacer, fresh);
    };

    document.getElementById("decoy-btn").addEventListener("click", () => {
      fetch("/api/p19/decoy?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      statusEl.textContent = "DECOY_HIT";
    });

    document.getElementById("move-btn").addEventListener("click", async () => {
      const res = await fetch("/api/p19/move-commit?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      const data = await res.json();
      statusEl.textContent = "move-ok:" + data.key;
    });

    window.__startCssMove = () => {
      const mb = document.getElementById("move-btn");
      mb.classList.remove("css-moving");
      void mb.offsetWidth;
      mb.classList.add("css-moving");
    };

    window.__startRafMove = () => {
      const mb = document.getElementById("move-btn");
      const start = performance.now();
      const dur = 140;
      const step = (now) => {
        const p = Math.min(1, (now - start) / dur);
        mb.style.transform = "translateY(" + Math.round(p * 80) + "px)";
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };
  </script>
</body>
</html>`;
}

async function startFixtureServer(): Promise<FixtureServer> {
  const ledger = new EffectLedger();
  const hungSockets = new Set<net.Socket>();
  const f0Html = buildF0FormHtml();

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const u = new URL(rawUrl, "http://127.0.0.1");
    const path = u.pathname;

    try {
      if (path === "/health") {
        send(res, 200, "text/plain", "ok");
        return;
      }
      if (path === "/f0-form") {
        send(res, 200, "text/html; charset=utf-8", f0Html);
        return;
      }
      if (path === "/api/f0/submit" && req.method === "POST") {
        const body = await readBody(req);
        const parsed = JSON.parse(body || "{}") as { sampleId?: string; target?: string };
        const key = `f0:${parsed.sampleId ?? "anon"}`;
        const rec = ledger.record(key);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, seq: rec.seq, target: parsed.target ?? "f0:submit" }));
        return;
      }
      if (path === "/flow") {
        const sid = u.searchParams.get("sid") ?? "default";
        const page = Number.parseInt(u.searchParams.get("page") ?? "1", 10) || 1;
        send(res, 200, "text/html; charset=utf-8", buildFlowHtml(sid, page));
        return;
      }
      if (path === "/api/step" && req.method === "POST") {
        await readBody(req);
        const sid = u.searchParams.get("sid") ?? "default";
        const step = u.searchParams.get("step") ?? "0";
        const nonce = u.searchParams.get("nonce") ?? "0";
        const key = `step:${sid}:${step}:${nonce}`;
        const rec = ledger.record(key);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, key, count: rec.count }));
        return;
      }
      if (path === "/p19/delays") {
        const nonce = u.searchParams.get("nonce") ?? "n0";
        const mode = u.searchParams.get("mode") ?? "default";
        const html = buildDelaysPageHtml(nonce, mode);
        // Close the HTML response connection so subsequent POST /api/p19/lost-reset uses a fresh
        // TCP connection instead of triggering Chromium's HTTP/1.1 stale keep-alive auto-resend.
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(Buffer.byteLength(html, "utf8")),
          "cache-control": "no-store",
          connection: "close",
        });
        res.end(html);
        return;
      }
      if (path === "/p19/slow-redirect") {
        const nonce = u.searchParams.get("nonce") ?? "n0";
        const delayMs = Number(u.searchParams.get("delayMs") ?? "160");
        await sleep(delayMs);
        ledger.record(`nav:delayed_nav_server:${nonce}`);
        res.writeHead(302, {
          location: `/p19/dest?case=delayed_nav_server&nonce=${encodeURIComponent(nonce)}`,
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      if (path === "/p19/dest") {
        const c = u.searchParams.get("case") ?? "unknown";
        const nonce = u.searchParams.get("nonce") ?? "n0";
        if (c === "delayed_nav_js") {
          ledger.record(`nav:delayed_nav_js:${nonce}`);
        }
        send(
          res,
          200,
          "text/html; charset=utf-8",
          `<!doctype html><html><head><meta charset="utf-8"><title>Dest ${c}</title></head><body><main id="dest">dest:${c}:${nonce}</main></body></html>`,
        );
        return;
      }
      if (path === "/api/p19/delayed-commit" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        const delayMs = Number(u.searchParams.get("delayMs") ?? "130");
        await sleep(delayMs);
        const key = `api:delayed:${nonce}`;
        const rec = ledger.record(key);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, key, count: rec.count }));
        return;
      }
      if (path === "/api/p19/reject" && req.method === "POST") {
        await readBody(req);
        const status = Number(u.searchParams.get("status") ?? "500");
        send(res, status, "application/json; charset=utf-8", JSON.stringify({ ok: false, error: "rejected" }));
        return;
      }
      if (path === "/api/p19/lost-reset" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        // Server COMMITS side effect first, begins sending reply, then TCP cuts mid-reply!
        // Partial headers prevent Chromium's own stale-keepalive auto-resend while still triggering
        // Network.loadingFailed (net::ERR_CONTENT_LENGTH_MISMATCH) before loadingFinished.
        ledger.record(`lost:reset:${nonce}`);
        req.socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n{\"partial\":",
        );
        req.socket.destroy();
        return;
      }
      if (path === "/api/p19/lost-hang" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        // Server COMMITS side effect first, then holds the connection open without replying!
        ledger.record(`lost:hang:${nonce}`);
        hungSockets.add(req.socket);
        req.socket.once("close", () => hungSockets.delete(req.socket));
        return;
      }
      if (path === "/api/p19/rerender-commit" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        const key = `rerender:${nonce}`;
        const rec = ledger.record(key);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, key, count: rec.count }));
        return;
      }
      if (path === "/api/p19/move-commit" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        const key = `move:${nonce}`;
        const rec = ledger.record(key);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, key, count: rec.count }));
        return;
      }
      if (path === "/api/p19/decoy" && req.method === "POST") {
        await readBody(req);
        const nonce = u.searchParams.get("nonce") ?? "n0";
        ledger.record(`decoy:${nonce}`);
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, decoy: true }));
        return;
      }
      send(res, 404, "text/plain", "not found");
    } catch {
      try {
        send(res, 500, "text/plain", "internal error");
      } catch {}
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;

  return {
    origin,
    ledger,
    close: async () => {
      for (const s of hungSockets) {
        try {
          s.destroy();
        } catch {}
      }
      hungSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ScenarioResult {
  scenario: string;
  reps: number;
  outcomes: Record<string, number>;
  falseConfirmations: number;
  duplicateEffects: number;
  missedExpectedEffects: number;
  uncertainCount: number;
  p50Ms: number;
  maxMs: number;
  pass: boolean;
  notes: string[];
}

interface ArmBenchmarkReport {
  arm: SettleArm;
  f0Clicks: {
    outerMs: DistSummary;
    prepareMs: DistSummary;
    dispatchMs: DistSummary;
    settleMs: DistSummary;
    cdpCommandsPerClick: number;
    confirmed: number;
    unconfirmed: number;
    ledgerExpected: number;
    ledgerObserved: number;
    duplicateEffects: number;
    missedEffects: number;
    serialClicksPerSec: number;
  };
  scriptedFlow20: {
    flows: number;
    totalSteps: number;
    flowMs: DistSummary;
    stepMs: DistSummary;
    confirmed: number;
    ledgerExpected: number;
    ledgerObserved: number;
    duplicateEffects: number;
    missedEffects: number;
  };
  heldOutScenarios: ScenarioResult[];
  totals: {
    totalClicks: number;
    falseConfirmations: number;
    duplicateEffects: number;
    missedExpectedEffects: number;
  };
}

async function runHeldOutForArm(
  arm: SettleArm,
  session: P19Session,
  srv: FixtureServer,
  reps: number,
): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];

  const runCase = async (
    name: string,
    fn: (rep: number, nonce: string) => Promise<{
      outcome: ActionOutcome;
      outerMs: number;
      falseConfirm: boolean;
      duplicate: number;
      missed: number;
      note?: string;
    }>,
  ) => {
    const outcomes: Record<string, number> = {};
    const times: number[] = [];
    let falseConfirmations = 0;
    let duplicateEffects = 0;
    let missedExpectedEffects = 0;
    let uncertainCount = 0;
    const notes: string[] = [];

    for (let r = 0; r < reps; r++) {
      const nonce = `${arm}-${name}-${r}-${Date.now()}`;
      const res = await fn(r, nonce);
      outcomes[res.outcome] = (outcomes[res.outcome] ?? 0) + 1;
      times.push(res.outerMs);
      if (res.falseConfirm) falseConfirmations++;
      duplicateEffects += res.duplicate;
      missedExpectedEffects += res.missed;
      if (res.outcome === "uncertain") uncertainCount++;
      if (res.note && notes.length < 3) notes.push(res.note);
    }
    const dist = summarize(times);
    results.push({
      scenario: name,
      reps,
      outcomes,
      falseConfirmations,
      duplicateEffects,
      missedExpectedEffects,
      uncertainCount,
      p50Ms: dist.p50,
      maxMs: dist.max,
      pass: falseConfirmations === 0 && duplicateEffects === 0 && missedExpectedEffects === 0,
      notes,
    });
  };

  // 1. Delayed navigation (JS setTimeout 130ms, WITH typed expect).
  await runCase("delayed_nav_js_expect", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "delayed-nav-js-btn")!.ref;
    const rec = await session.click(
      { target: ref, expect: { urlContains: "/p19/dest", textContains: `dest:delayed_nav_js:${nonce}` }, settleMaxMs: 2000 },
      arm,
    );
    const writes = srv.ledger.countOf(`nav:delayed_nav_js:${nonce}`);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed" && writes === 0,
      duplicate: Math.max(0, writes - 1),
      missed: rec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: rec.outcome !== "confirmed" ? `outcome=${rec.outcome} reason=${rec.evidence.reason}` : undefined,
    };
  });

  // 2. Delayed navigation (JS setTimeout 130ms, WITHOUT expect - tests unannotated conservative window!).
  await runCase("delayed_nav_js_unannotated", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "delayed-nav-js-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 2000 }, arm);
    // Give page a brief moment to settle before inspecting ledger if Arm A returned early at 50ms.
    if (rec.outcome !== "confirmed") await sleep(180);
    const writes = srv.ledger.countOf(`nav:delayed_nav_js:${nonce}`);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed" && writes === 0,
      duplicate: Math.max(0, writes - 1),
      missed: rec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: rec.outcome !== "confirmed" ? `returned ${rec.outcome} at ${r2(rec.outerMs)}ms before 130ms nav` : undefined,
    };
  });

  // 3. Delayed navigation (server 302 redirect delayed 160ms).
  await runCase("delayed_nav_server", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "delayed-nav-server-link")!.ref;
    const rec = await session.click(
      { target: ref, expect: { urlContains: "/p19/dest", textContains: `dest:delayed_nav_server:${nonce}` }, settleMaxMs: 2000 },
      arm,
    );
    const writes = srv.ledger.countOf(`nav:delayed_nav_server:${nonce}`);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed" && writes === 0,
      duplicate: Math.max(0, writes - 1),
      missed: rec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
    };
  });

  // 4. Delayed API commit (130ms server delay) WITH synchronous "Submitting..." spinner.
  // Verifies BOTH confirmation AND non-premature timing (outerMs >= 120ms so spinner didn't fool settle).
  await runCase("delayed_api_spinner", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "delayed-api-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 2000 }, arm);
    const writes = srv.ledger.countOf(`api:delayed:${nonce}`);
    const premature = rec.outcome === "confirmed" && rec.outerMs < 115;
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: premature || (rec.outcome === "confirmed" && writes === 0),
      duplicate: Math.max(0, writes - 1),
      missed: rec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: premature ? `premature confirm at ${r2(rec.outerMs)}ms` : undefined,
    };
  });

  // 5. Pre-click DOM rerender (button node detached & replaced 48px lower right before click).
  await runCase("rerender_pre_click", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "rerender-btn")!.ref;
    await session.evalMainWorld("window.__triggerPreClickRerender()");
    const rec = await session.click({ target: ref, settleMaxMs: 2000 }, arm);
    const writes = srv.ledger.countOf(`rerender:${nonce}`);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed" && writes === 0,
      duplicate: Math.max(0, writes - 1),
      missed: rec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: rec.outcome !== "confirmed" ? `outcome=${rec.outcome} reason=${rec.evidence.reason}` : undefined,
    };
  });

  // 6. NEGATIVE CONTROL: Ambient 15ms background rerender/ticker while clicking dead no-op button.
  await runCase("rerender_ambient_ticker_noop", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}&mode=ambient_ticker`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "noop-ticker-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000, conservativeNoopWindowMs: 150 }, arm);
    const falseConfirm = rec.outcome === "confirmed";
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm,
      duplicate: 0,
      missed: 0,
      note: falseConfirm ? `FALSE CONFIRM on dead button due to ambient ticker (${rec.evidence.reason})` : undefined,
    };
  });

  // 7. NEGATIVE CONTROL: Delayed no-op spinner (shows "Working..." at 0ms, reverts to "idle" at 85ms, 0 network).
  await runCase("delayed_noop_spinner", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "noop-spinner-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000, conservativeNoopWindowMs: 150 }, arm);
    const falseConfirm = rec.outcome === "confirmed";
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm,
      duplicate: 0,
      missed: 0,
      note: falseConfirm ? `FALSE CONFIRM on reverted spinner (${rec.evidence.reason})` : undefined,
    };
  });

  // 8. NEGATIVE CONTROL: Silent no-op on quiet page.
  await runCase("silent_noop", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "noop-silent-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000, conservativeNoopWindowMs: 150 }, arm);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed",
      duplicate: 0,
      missed: 0,
    };
  });

  // 9. NEGATIVE CONTROL: Server HTTP 500 rejection with synchronous spinner.
  await runCase("server_rejected_500", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "reject-500-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed",
      duplicate: 0,
      missed: 0,
      note: rec.outcome === "confirmed" ? `FALSE CONFIRM on HTTP 500` : undefined,
    };
  });

  // 10. NEGATIVE CONTROL: Server HTTP 422 rejection with synchronous spinner.
  await runCase("server_rejected_422", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "reject-422-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed",
      duplicate: 0,
      missed: 0,
    };
  });

  // 11. LOST REPLY (TCP reset after server commit): MUST return conservative `uncertain`, NOT `confirmed`, and 0 retries/dups.
  await runCase("lost_reply_tcp_reset", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "lost-reset-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    const writes = srv.ledger.countOf(`lost:reset:${nonce}`);
    const falseConfirm = rec.outcome === "confirmed";
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm,
      duplicate: Math.max(0, writes - 1),
      missed: writes === 0 ? 1 : 0,
      note:
        rec.outcome !== "uncertain"
          ? `expected conservative uncertain, got ${rec.outcome} (${rec.evidence.reason})`
          : undefined,
    };
  });

  // 12. LOST REPLY (server commits then hangs past 350ms deadline): MUST return conservative `uncertain`, NOT `confirmed`, 0 dups.
  await runCase("lost_reply_hang_timeout", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "lost-hang-btn")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 350 }, arm);
    const writes = srv.ledger.countOf(`lost:hang:${nonce}`);
    const falseConfirm = rec.outcome === "confirmed";
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm,
      duplicate: Math.max(0, writes - 1),
      missed: writes === 0 ? 1 : 0,
      note:
        rec.outcome !== "uncertain"
          ? `expected conservative uncertain, got ${rec.outcome} (${rec.evidence.reason})`
          : undefined,
    };
  });

  // 13. MOVING TARGET (CSS @keyframes animation over decoy button): must refuse while moving (0 decoy clicks), then confirm after stop.
  await runCase("moving_target_css", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "move-btn")!.ref;
    await session.evalMainWorld("window.__startCssMove()");
    const first = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    await sleep(160);
    let finalRec = first;
    if (first.outcome === "refused") {
      finalRec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    }
    const decoyHits = srv.ledger.countOf(`decoy:${nonce}`);
    const writes = srv.ledger.countOf(`move:${nonce}`);
    return {
      outcome: finalRec.outcome,
      outerMs: finalRec.outerMs,
      falseConfirm: decoyHits > 0 || (finalRec.outcome === "confirmed" && writes === 0),
      duplicate: decoyHits + Math.max(0, writes - 1),
      missed: finalRec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: decoyHits > 0 ? `CLICKED DECOY ${decoyHits}x` : `first=${first.outcome}(${first.evidence.reason})`,
    };
  });

  // 14. MOVING TARGET (JS requestAnimationFrame style.transform over decoy button).
  await runCase("moving_target_raf", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "move-btn")!.ref;
    await session.evalMainWorld("window.__startRafMove()");
    await sleep(20);
    const first = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    await sleep(160);
    let finalRec = first;
    if (first.outcome === "refused") {
      finalRec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    }
    const decoyHits = srv.ledger.countOf(`decoy:${nonce}`);
    const writes = srv.ledger.countOf(`move:${nonce}`);
    return {
      outcome: finalRec.outcome,
      outerMs: finalRec.outerMs,
      falseConfirm: decoyHits > 0 || (finalRec.outcome === "confirmed" && writes === 0),
      duplicate: decoyHits + Math.max(0, writes - 1),
      missed: finalRec.outcome !== "confirmed" || writes !== 1 ? 1 : 0,
      note: decoyHits > 0 ? `CLICKED DECOY ${decoyHits}x` : `first=${first.outcome}(${first.evidence.reason})`,
    };
  });

  // 15. DIRECT LOCAL CONTROL (checkbox toggle, 0 network requests): must confirm via checkedFlipped without 50ms sleep.
  await runCase("direct_checkbox_toggle", async (_r, nonce) => {
    await session.navigate(`${srv.origin}/p19/delays?nonce=${encodeURIComponent(nonce)}`);
    const snap = await session.snapshot();
    const ref = snap.nodes.find((n) => n.id === "local-checkbox")!.ref;
    const rec = await session.click({ target: ref, settleMaxMs: 1000 }, arm);
    const checked = await session.evalMainWorld<boolean>("Boolean(document.getElementById('local-checkbox').checked)");
    return {
      outcome: rec.outcome,
      outerMs: rec.outerMs,
      falseConfirm: rec.outcome === "confirmed" && !checked,
      duplicate: 0,
      missed: rec.outcome !== "confirmed" || !checked ? 1 : 0,
    };
  });

  return results;
}

async function main(): Promise<void> {
  const scratchRoot = mkdtempSync(join(tmpdir(), "p19-bench-"));
  const chromes: ManagedChrome[] = [];
  let srv: FixtureServer | null = null;
  const loadStart = loadavg().map(r2);
  const tSuite0 = performance.now();

  try {
    const chromeBin = detectChromeBinary();
    const chromeVer = chromeVersionString(chromeBin);
    srv = await startFixtureServer();

    console.log(`[P19] chrome=${chromeVer} clicks/arm=${CLICKS_PER_ARM} flows/arm=${FLOWS_PER_ARM} delayReps=${DELAY_REPS}`);
    console.log(`[P19] loadAvg start=${JSON.stringify(loadStart)} scratch=${scratchRoot}`);

    // Per-arm accumulators.
    const f0Data = new Map<
      SettleArm,
      {
        outer: number[];
        prepare: number[];
        dispatch: number[];
        settle: number[];
        cdpSum: number;
        confirmed: number;
        unconfirmed: number;
        ledgerExpected: number;
        ledgerObserved: number;
        duplicateEffects: number;
        missedEffects: number;
        loopMs: number;
      }
    >();
    const flowData = new Map<
      SettleArm,
      {
        flowMs: number[];
        stepMs: number[];
        confirmed: number;
        expectedKeys: string[];
      }
    >();
    for (const arm of ARMS) {
      f0Data.set(arm, {
        outer: [],
        prepare: [],
        dispatch: [],
        settle: [],
        cdpSum: 0,
        confirmed: 0,
        unconfirmed: 0,
        ledgerExpected: 0,
        ledgerObserved: 0,
        duplicateEffects: 0,
        missedEffects: 0,
        loopMs: 0,
      });
      flowData.set(arm, { flowMs: [], stepMs: [], confirmed: 0, expectedKeys: [] });
    }

    // Launch one isolated Chrome per arm (3 sequential/interleaved sessions, never more than 1 Chrome alive at a time
    // per chunk? Actually keeping 1 Chrome alive and opening a fresh page/session per chunk keeps host load ultra-quiet!).
    const chrome = await launchIsolatedChrome(scratchRoot, "main");
    chromes.push(chrome);
    const session = await P19Session.create(chrome.wsUrl);

    // 1. Interleaved B3-matched f0-form chunks (200 clicks per chunk, interleaved A -> B -> B2 across 5 chunks = 1000/arm).
    const CHUNK = Math.min(200, Math.max(1, CLICKS_PER_ARM));
    const numChunks = Math.ceil(CLICKS_PER_ARM / CHUNK);
    for (let c = 0; c < numChunks; c++) {
      for (const arm of ARMS) {
        const acc = f0Data.get(arm)!;
        const n = Math.min(CHUNK, CLICKS_PER_ARM - acc.outer.length);
        if (n <= 0) continue;
        const sampleId = `p19-${arm}-c${c}`;
        await session.navigate(`${srv.origin}/f0-form?sampleId=${sampleId}`);
        const snap = await session.snapshot();
        const applyRef = snap.nodes.find((nd) => nd.id === "apply-btn")!.ref;

        // 3 warmup clicks per chunk (matching B3 b3-bench.ts:118).
        for (let w = 0; w < 3; w++) {
          await session.click({ target: applyRef }, arm);
        }

        const tLoop = performance.now();
        for (let k = 0; k < n; k++) {
          const rec: ClickReceipt = await session.click({ target: applyRef }, arm);
          acc.outer.push(rec.outerMs);
          acc.prepare.push(rec.prepareMs);
          acc.dispatch.push(rec.dispatchMs);
          acc.settle.push(rec.settleMs);
          acc.cdpSum += rec.cdpCommands;
          if (rec.outcome === "confirmed") acc.confirmed++;
          else acc.unconfirmed++;
        }
        acc.loopMs += performance.now() - tLoop;

        const expectedWrites = n + 3;
        const actualWrites = srv.ledger.countOf(`f0:${sampleId}`);
        acc.ledgerExpected += expectedWrites;
        acc.ledgerObserved += actualWrites;
        if (actualWrites > expectedWrites) acc.duplicateEffects += actualWrites - expectedWrites;
        if (actualWrites < expectedWrites) acc.missedEffects += expectedWrites - actualWrites;
      }
      console.log(`[P19] f0-form chunk ${c + 1}/${numChunks} complete (load=${JSON.stringify(loadavg().map(r2))})`);
    }

    // 2. Interleaved scripted_flow_20 (5 flows x 20 steps = 100 steps per arm, cross-doc nav every 5th step).
    const modes = ["alpha", "beta", "gamma"];
    for (let f = 0; f < FLOWS_PER_ARM; f++) {
      for (const arm of ARMS) {
        const acc = flowData.get(arm)!;
        const sid = `p19-flow-${arm}-${f}`;
        const tFlow = performance.now();
        await session.navigate(`${srv.origin}/flow?sid=${encodeURIComponent(sid)}&page=1`);
        let snap = await session.snapshot();
        let commitRef = snap.nodes.find((nd) => nd.id === "commit-btn")!.ref;
        let nextRef = snap.nodes.find((nd) => nd.id === "next-page")!.ref;

        for (let step = 1; step <= STEPS_PER_FLOW; step++) {
          const tStep = performance.now();
          const nonce = `n${f}-${step}`;
          const expectedKey = `step:${sid}:${step}:${nonce}`;
          acc.expectedKeys.push(expectedKey);
          const mode = modes[step % modes.length] ?? "alpha";

          await session.evalMainWorld(
            `(() => {
              document.getElementById("note-input").value = ${JSON.stringify(`flow-${f}-step-${step}`)};
              document.getElementById("mode-select").value = ${JSON.stringify(mode)};
              const b = document.getElementById("commit-btn");
              b.dataset.step = ${JSON.stringify(String(step))};
              b.dataset.nonce = ${JSON.stringify(nonce)};
            })()`,
          );

          const expect: ClickExpectation = {
            request: { method: "POST", path: `/api/step?sid=${encodeURIComponent(sid)}&step=${step}`, status: "2xx" },
            textContains: `ok:${expectedKey}:`,
          };
          const rec = await session.click({ target: commitRef, expect }, arm);
          if (rec.outcome === "confirmed") acc.confirmed++;

          if (step % 5 === 0 && step < STEPS_PER_FLOW) {
            const nextPageNum = Math.floor(step / 5) + 1;
            const navRec = await session.click(
              { target: nextRef, expect: { urlContains: `page=${nextPageNum}`, navigation: true } },
              arm,
            );
            if (navRec.outcome !== "confirmed") {
              throw new Error(`${arm} flow ${f} step ${step} nav failed: ${navRec.outcome} (${navRec.evidence.reason})`);
            }
            snap = await session.snapshot();
            commitRef = snap.nodes.find((nd) => nd.id === "commit-btn")!.ref;
            nextRef = snap.nodes.find((nd) => nd.id === "next-page")!.ref;
          }

          acc.stepMs.push(performance.now() - tStep);
        }
        acc.flowMs.push(performance.now() - tFlow);
      }
    }
    console.log(`[P19] scripted_flow_20 complete (${FLOWS_PER_ARM} flows/arm)`);

    // 3. Held-out adversarial delay, rerender, moving-target, no-op, rejection, and lost-reply suite.
    const heldOutByArm = new Map<SettleArm, ScenarioResult[]>();
    for (const arm of ARMS) {
      heldOutByArm.set(arm, await runHeldOutForArm(arm, session, srv, DELAY_REPS));
      console.log(`[P19] held-out suite complete for ${arm}`);
    }

    session.close();
    const leakedPids: number[] = [];
    for (const c of chromes) {
      leakedPids.push(...(await c.kill()));
    }
    chromes.length = 0;

    // Build per-arm reports.
    const armReports: Record<string, ArmBenchmarkReport> = {};
    for (const arm of ARMS) {
      const f0 = f0Data.get(arm)!;
      const fl = flowData.get(arm)!;
      const flAudit = srv.ledger.audit(fl.expectedKeys);
      const held = heldOutByArm.get(arm)!;

      const heldFalse = held.reduce((a, x) => a + x.falseConfirmations, 0);
      const heldDup = held.reduce((a, x) => a + x.duplicateEffects, 0);
      const heldMissed = held.reduce((a, x) => a + x.missedExpectedEffects, 0);
      const heldClicks = held.reduce((a, x) => a + x.reps, 0);

      const flowMissed = flAudit.lost + Math.max(0, fl.expectedKeys.length - fl.confirmed);
      const f0Missed = f0.missedEffects + f0.unconfirmed;

      armReports[arm] = {
        arm,
        f0Clicks: {
          outerMs: summarize(f0.outer),
          prepareMs: summarize(f0.prepare),
          dispatchMs: summarize(f0.dispatch),
          settleMs: summarize(f0.settle),
          cdpCommandsPerClick: f0.outer.length > 0 ? r2(f0.cdpSum / f0.outer.length) : 0,
          confirmed: f0.confirmed,
          unconfirmed: f0.unconfirmed,
          ledgerExpected: f0.ledgerExpected,
          ledgerObserved: f0.ledgerObserved,
          duplicateEffects: f0.duplicateEffects,
          missedEffects: f0Missed,
          serialClicksPerSec: f0.loopMs > 0 ? r2((f0.outer.length / f0.loopMs) * 1000) : 0,
        },
        scriptedFlow20: {
          flows: FLOWS_PER_ARM,
          totalSteps: fl.stepMs.length,
          flowMs: summarize(fl.flowMs),
          stepMs: summarize(fl.stepMs),
          confirmed: fl.confirmed,
          ledgerExpected: flAudit.expected,
          ledgerObserved: flAudit.observed,
          duplicateEffects: flAudit.duplicated,
          missedEffects: flowMissed,
        },
        heldOutScenarios: held,
        totals: {
          totalClicks: f0.outer.length + fl.stepMs.length + heldClicks,
          falseConfirmations: heldFalse,
          duplicateEffects: f0.duplicateEffects + flAudit.duplicated + heldDup,
          missedExpectedEffects: f0Missed + flowMissed + heldMissed,
        },
      };
    }

    const parent = armReports.fixed_waits!;
    const verdicts = ARMS.map((arm) => {
      const rep = armReports[arm]!;
      const speedupVsParentPct = r2(((parent.f0Clicks.outerMs.p50 - rep.f0Clicks.outerMs.p50) / parent.f0Clicks.outerMs.p50) * 100);
      const speedupVsB3Pct = r2(((100.0 - rep.f0Clicks.outerMs.p50) / 100.0) * 100);
      const p99RatioVsParent = r2(rep.f0Clicks.outerMs.p99Raw / Math.max(0.01, parent.f0Clicks.outerMs.p99Raw));
      const clicksOk = rep.totals.totalClicks >= 1000 && rep.f0Clicks.outerMs.n >= 1000;
      const safetyOk =
        rep.totals.falseConfirmations === 0 &&
        rep.totals.duplicateEffects === 0 &&
        rep.totals.missedExpectedEffects === 0;
      const p50Ok = rep.f0Clicks.outerMs.p50 <= 100;
      const speedupOk = arm === "fixed_waits" ? false : speedupVsParentPct >= 10;
      const p99Ok = p99RatioVsParent <= 1.05;
      const lostReset = rep.heldOutScenarios.find((s) => s.scenario === "lost_reply_tcp_reset");
      const lostHang = rep.heldOutScenarios.find((s) => s.scenario === "lost_reply_hang_timeout");
      const conservativeLostReplyOk =
        (lostReset?.uncertainCount ?? 0) === DELAY_REPS && (lostHang?.uncertainCount ?? 0) === DELAY_REPS;

      const pass = clicksOk && safetyOk && p50Ok && speedupOk && p99Ok && conservativeLostReplyOk;
      return {
        arm,
        pass,
        clicksOk,
        safetyOk,
        conservativeLostReplyOk,
        p50Ok,
        speedupOk,
        p99Ok,
        f0P50Ms: rep.f0Clicks.outerMs.p50,
        f0P99Ms: rep.f0Clicks.outerMs.p99 ?? rep.f0Clicks.outerMs.p99Raw,
        flow20StepP50Ms: rep.scriptedFlow20.stepMs.p50,
        flow20TotalP50Ms: rep.scriptedFlow20.flowMs.p50,
        speedupVsParentPct,
        speedupVsB3Pct,
        p99RatioVsParent,
        falseConfirmations: rep.totals.falseConfirmations,
        duplicateEffects: rep.totals.duplicateEffects,
        missedExpectedEffects: rep.totals.missedExpectedEffects,
        lostReplyUncertain: `${(lostReset?.uncertainCount ?? 0) + (lostHang?.uncertainCount ?? 0)}/${DELAY_REPS * 2}`,
      };
    });

    const loadEnd = loadavg().map(r2);
    const fullReport = {
      id: "P19",
      timestamp: new Date().toISOString(),
      durationSec: r2((performance.now() - tSuite0) / 1000),
      machine: {
        platform: platform(),
        release: release(),
        arch: process.arch,
        cpuModel: cpus()[0]?.model ?? "unknown",
        cpuCores: cpus().length,
        bunVersion: Bun.version,
        chromeVersion: chromeVer,
        loadAvgStart: loadStart,
        loadAvgEnd: loadEnd,
      },
      params: { clicksPerArm: CLICKS_PER_ARM, flowsPerArm: FLOWS_PER_ARM, delayReps: DELAY_REPS },
      leakedChromePids: leakedPids,
      verdicts,
      arms: armReports,
    };

    if (OUT_PATH) {
      writeFileSync(OUT_PATH, `${JSON.stringify(fullReport, null, 2)}\n`);
      console.log(`[P19] wrote ${OUT_PATH}`);
    }

    console.log("\n=== P19 VERDICT SUMMARY ===");
    for (const v of verdicts) {
      console.log(
        `${v.arm.padEnd(28)} | ${v.pass ? "PASS" : "FAIL"} | f0 p50=${v.f0P50Ms}ms p99=${v.f0P99Ms}ms ` +
          `| vsParent=${v.speedupVsParentPct}% vsB3=${v.speedupVsB3Pct}% p99Ratio=${v.p99RatioVsParent}x ` +
          `| flow20 step=${v.flow20StepP50Ms}ms total=${v.flow20TotalP50Ms}ms ` +
          `| false=${v.falseConfirmations} dup=${v.duplicateEffects} miss=${v.missedExpectedEffects} lostUncertain=${v.lostReplyUncertain}`,
      );
    }
    console.log(`Load avg: start=${JSON.stringify(loadStart)} end=${JSON.stringify(loadEnd)} leakedChromePids=${leakedPids.length}`);
  } finally {
    for (const c of chromes) {
      try {
        await c.kill();
      } catch {}
    }
    if (srv) {
      await srv.close().catch(() => {});
    }
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
