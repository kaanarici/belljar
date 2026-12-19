// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { WriteLedger } from "./ledger.ts";

export interface RulerFixtureServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly runId?: string;
  readonly ledger?: WriteLedger;
  readonly corruptMode?: boolean;
  readonly extraServerDelayMs?: number;
  readonly f1SearchBaseLatencyMs?: number;
  readonly f1BundleTargetBytes?: number;
}

export interface RulerFixtureServer {
  readonly origin: string;
  readonly port: number;
  readonly ledger: WriteLedger;
  readonly fixtureHashes: Readonly<Record<string, string>>;
  readonly manifestHash: string;
  getExtraServerDelayMs(): number;
  setExtraServerDelayMs(delayMs: number): void;
  setCorruptMode(enabled: boolean): void;
  getRequestCounts(): Readonly<Record<string, number>>;
  close(): Promise<void>;
}

interface FixtureBundle {
  readonly f0Html: string;
  readonly f1Html: string;
  readonly f1Bundle: string;
  readonly f1Iframe1: string;
  readonly f1Iframe2: string;
  readonly f2MpaHtml: string;
  readonly f2NextHtml: string;
  readonly f2Assets: ReadonlyMap<string, { contentType: string; body: string }>;
  readonly f4DefaultHtml: string;
  readonly fixtureHashes: Readonly<Record<string, string>>;
  readonly manifestHash: string;
}

const DEFAULT_F1_BUNDLE_BYTES = 1_572_864;
const DEFAULT_F1_SEARCH_LATENCY_MS = 150;
const F2_ASSET_COUNT = 40;

const sha256Hex = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const parseDelayEnv = (env: Readonly<Record<string, string | undefined>> = process.env): number => {
  const parsed = Number(env.BELLJAR_RULER_DELAY_MS ?? "0");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendText(res: http.ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": String(Buffer.byteLength(body, "utf8")),
    "cache-control": "no-store",
  });
  res.end(body);
}

const sendHtml = (res: http.ServerResponse, html: string): void =>
  sendText(res, 200, "text/html; charset=utf-8", html);
const sendJson = (res: http.ServerResponse, status: number, body: unknown): void =>
  sendText(res, status, "application/json; charset=utf-8", JSON.stringify(body));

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
    "body:JSON.stringify({sampleId:p.get('sampleId')||'f0-sample-'+clicks,tenantId:p.get('tenantId')||'default',target:'f0:submit',payload:{search:s.value,note:n.value,category:c.value,clicks}})});",
    "const d=await r.json();o.textContent='applied:'+d.seq+':'+d.target+':'+s.value;});",
    "document.querySelector('#reset-btn').addEventListener('click',()=>{s.value='';n.value='';c.value='all';o.textContent='reset';});",
    "</script></body></html>",
  ].join("\n");
}

function buildF1Html(): string {
  return [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar Ruler F1 SPA 5K</title><style>",
    "body{margin:0;font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0}",
    "#f1-header{position:sticky;top:0;z-index:40;display:flex;gap:12px;align-items:center;padding:10px 16px;background:#111827;border-bottom:1px solid #334155}",
    "#f1-cookie-banner{position:fixed;inset:0;z-index:100;display:none;align-items:center;justify-content:center;background:rgba(15,23,42,.88)}",
    "#f1-cookie-banner.visible{display:flex}",
    "#f1-vlist{height:320px;overflow-y:auto;border:1px solid #334155;margin:12px 16px}.vrow{height:28px;line-height:28px;padding:0 10px;border-bottom:1px solid #1e293b}",
    "#f1-dom-grid{display:grid;grid-template-columns:repeat(8,1fr);gap:4px;padding:12px 16px;font-size:11px}.f1-cell{padding:2px 4px;border:1px solid #1e293b}",
    "</style></head><body><header id='f1-header'><strong>F1-SPA5K</strong>",
    "<nav id='f1-nav'><button type='button' data-route='overview'>Overview</button><button type='button' data-route='records'>Records</button><button type='button' data-route='settings'>Settings</button></nav>",
    "<input id='f1-search' type='search' placeholder='Search 10,000 rows' />",
    "<button id='f1-commit-btn' type='button'>Commit Action</button><button id='f1-toggle-banner' type='button'>Toggle Cookie Banner</button>",
    "<span id='f1-live-tick'>tick:0</span><span id='f1-route-label'>route:overview</span><span id='f1-commit-status'>idle</span></header>",
    "<div id='f1-cookie-banner' role='dialog' aria-label='Cookie Preferences'><div><p>Cookie banner occluding controls.</p><button id='f1-dismiss-banner' type='button'>Accept Cookies</button></div></div>",
    "<main id='f1-main'><section id='f1-shadow-l1'></section>",
    "<section id='f1-frames'><iframe id='f1-frame-1' title='Frame 1' src='/f1-iframe?id=1' width='320' height='80'></iframe><iframe id='f1-frame-2' title='Frame 2' src='/f1-iframe?id=2' width='320' height='80'></iframe></section>",
    "<section id='f1-search-panel'><div id='f1-search-status'>search:idle</div><ul id='f1-search-results'></ul></section>",
    "<section id='f1-vlist'><div id='f1-vlist-spacer'><div id='f1-vlist-window'></div></div></section>",
    "<section id='f1-dom-grid'></section></main><script src='/f1-bundle.js' defer></script></body></html>",
  ].join("\n");
}

function buildF1IframeHtml(id: number): string {
  return [
    `<!doctype html><html lang='en'><head><meta charset='utf-8'><title>F1 Subframe ${id}</title></head><body>`,
    `<div id='frame-root-${id}' data-frame-id='${id}'><h2>Embedded Frame ${id}</h2>`,
    `<button id='frame-btn-${id}' type='button'>Frame ${id} Ping</button><span id='frame-out-${id}'>ready:${id}</span></div>`,
    `<script>let n=0;document.getElementById('frame-btn-${id}').addEventListener('click',()=>{n+=1;document.getElementById('frame-out-${id}').textContent='pong:${id}:'+n;});</script>`,
    "</body></html>",
  ].join("\n");
}

function buildF1BundleRuntime(): string {
  return [
    "(function(){",
    "function djb2(s){let h=5381;for(let i=0;i<s.length;i++){h=((h<<5)+h+s.charCodeAt(i))|0;}return h>>>0;}",
    "const cat=(globalThis.__F1_CATALOG__||[]).map(r=>({id:r.i,k:r.k,h:djb2(r.k+':'+r.v),s:r.s}));",
    "globalThis.__F1_INDEX_SUM__=cat.reduce((a,r)=>(a+r.h)>>>0,0);if(typeof document==='undefined')return;",
    "const p=new URLSearchParams(location.search),TOT=10000,WIN=50,RH=28;",
    "const vl=document.getElementById('f1-vlist'),sp=document.getElementById('f1-vlist-spacer'),wn=document.getElementById('f1-vlist-window');",
    "if(sp)sp.style.height=(TOT*RH)+'px';",
    "function drawWin(st){if(!wn)return;const c=Math.max(0,Math.min(TOT-WIN,st));wn.style.transform='translateY('+(c*RH)+'px)';",
    "const f=document.createDocumentFragment();for(let i=0;i<WIN;i++){const idx=c+i,it=cat[idx%Math.max(1,cat.length)];",
    "const d=document.createElement('div');d.className='vrow';d.dataset.rowIndex=String(idx);d.textContent='Row '+idx+' | '+(it?it.k:'rec')+' | '+(it?it.h:idx);f.appendChild(d);}wn.replaceChildren(f);}",
    "drawWin(0);if(vl)vl.addEventListener('scroll',()=>drawWin(Math.floor(vl.scrollTop/RH)));",
    "const h1=document.getElementById('f1-shadow-l1');",
    "if(h1&&h1.attachShadow){const s1=h1.attachShadow({mode:'open'}),l2=document.createElement('div');l2.id='f1-shadow-l2';s1.appendChild(l2);",
    "const s2=l2.attachShadow({mode:'open'}),l3=document.createElement('div');l3.id='f1-shadow-l3';s2.appendChild(l3);",
    "const s3=l3.attachShadow({mode:'open'}),b=document.createElement('button'),o=document.createElement('span');",
    "b.id='f1-shadow-action';b.type='button';b.textContent='Shadow L3 Action';o.id='f1-shadow-status';o.textContent='shadow:ready';",
    "let sc=0;b.addEventListener('click',()=>{sc+=1;o.textContent='shadow:clicked:'+sc;});s3.append(b,o);}",
    "const gd=document.getElementById('f1-dom-grid');",
    "if(gd){const need=Math.max(0,5000-document.querySelectorAll('*').length),f=document.createDocumentFragment();",
    "for(let i=0;i<need;i++){const e=document.createElement('div');e.className='f1-cell';e.dataset.nodeId=String(i);e.textContent='N'+i;f.appendChild(e);}",
    "gd.appendChild(f);gd.dataset.nodeCount=String(document.querySelectorAll('*').length);}",
    "const bn=document.getElementById('f1-cookie-banner');if(bn&&p.get('occlude')==='1')bn.classList.add('visible');",
    "const dm=document.getElementById('f1-dismiss-banner');if(dm&&bn)dm.addEventListener('click',()=>bn.classList.remove('visible'));",
    "const tg=document.getElementById('f1-toggle-banner');if(tg&&bn)tg.addEventListener('click',()=>bn.classList.toggle('visible'));",
    "let tick=0;const tk=document.getElementById('f1-live-tick');setInterval(()=>{tick+=1;if(tk)tk.textContent='tick:'+tick;},250);",
    "let rt='overview';const rl=document.getElementById('f1-route-label');",
    "for(const b of document.querySelectorAll('#f1-nav button[data-route]')){b.addEventListener('click',()=>{rt=b.getAttribute('data-route')||'overview';history.pushState({route:rt},'','/f1-spa5k/'+rt);if(rl)rl.textContent='route:'+rt;});}",
    "const si=document.getElementById('f1-search'),ss=document.getElementById('f1-search-status'),sl=document.getElementById('f1-search-results');let stmr=0;",
    "if(si)si.addEventListener('input',()=>{clearTimeout(stmr);stmr=setTimeout(async()=>{if(ss)ss.textContent='search:loading';",
    "const d=await(await fetch('/api/f1/search?q='+encodeURIComponent(si.value))).json();if(ss)ss.textContent='search:rows:'+d.rows.length;",
    "if(sl){const f=document.createDocumentFragment();for(const r of d.rows){const li=document.createElement('li');li.textContent=r.id+':'+r.label;f.appendChild(li);}sl.replaceChildren(f);}},60);});",
    "let cseq=0;const cb=document.getElementById('f1-commit-btn'),cs=document.getElementById('f1-commit-status');",
    "if(cb)cb.addEventListener('click',async()=>{cseq+=1;",
    "const r=await fetch('/api/f1/commit',{method:'POST',headers:{'content-type':'application/json'},",
    "body:JSON.stringify({sampleId:p.get('sampleId')||'f1-sample-'+cseq,tenantId:p.get('tenantId')||'default',target:'f1:commit',payload:{route:rt,query:si?si.value:'',tick}})});",
    "const d=await r.json();if(cs)cs.textContent=d.status+':'+d.seq+':'+d.target;});",
    "})();",
  ].join("\n");
}

function buildF1Bundle(targetBytes: number): string {
  const runtime = buildF1BundleRuntime();
  const header = "globalThis.__F1_CATALOG__=[";
  const footer = `];\n${runtime}\n`;
  const parts: string[] = [header];
  let byteCount = Buffer.byteLength(header, "utf8") + Buffer.byteLength(footer, "utf8");
  let idx = 0;
  while (byteCount < targetBytes) {
    const prefix = idx === 0 ? "" : ",";
    const rec = `${prefix}{i:${idx},k:"sku_${String(idx).padStart(6, "0")}",v:"r${idx % 16}-t${idx % 4}-p${(idx * 2654435761) >>> 0}",s:${(idx * 37) % 1000}}`;
    parts.push(rec);
    byteCount += Buffer.byteLength(rec, "utf8");
    idx += 1;
  }
  parts.push(footer);
  return parts.join("");
}

function buildF2DomRows(prefix: string, rowCount: number): string {
  return Array.from(
    { length: rowCount },
    (_, i) =>
      `<div class="f2-row" data-row="${i}"><span class="k">${prefix}-${i}</span><span class="v">val-${(i * 31) % 997}</span><em class="m">ok</em></div>`,
  ).join("");
}

function buildF2MpaHtml(): string {
  return [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar Ruler F2 MPA Start</title></head><body>",
    "<main id='f2-start'><h1>F2 Multi-Page Flow (Start)</h1>",
    "<p><a id='f2-next-link' href='/f2-next'>Navigate to Next Document</a></p>",
    `<section id='f2-grid'>${buildF2DomRows("src", 500)}</section></main></body></html>`,
  ].join("\n");
}

function buildF2NextHtml(): string {
  const css = Array.from({ length: 10 }, (_, i) => `<link rel="stylesheet" href="/f2-asset/${i + 1}.css" />`);
  const js = Array.from({ length: 10 }, (_, i) => `<script src="/f2-asset/${i + 11}.js" defer></script>`);
  const imgs = Array.from(
    { length: 20 },
    (_, i) => `<img src="/f2-asset/${i + 21}.svg" width="24" height="24" alt="Asset ${i + 21}" />`,
  );
  return [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar Ruler F2 MPA Destination</title>",
    ...css,
    "</head><body><main id='f2-dest'><h1>F2 Multi-Page Flow (Destination)</h1>",
    `<div id='f2-assets'>${imgs.join("")}</div><section id='f2-grid'>${buildF2DomRows("next", 500)}</section></main>`,
    ...js,
    "</body></html>",
  ].join("\n");
}

function buildF2AssetMap(): ReadonlyMap<string, { contentType: string; body: string }> {
  const map = new Map<string, { contentType: string; body: string }>();
  for (let n = 1; n <= F2_ASSET_COUNT; n++) {
    if (n <= 10) {
      const body = `.f2-row[data-row="${n}"]{border-left:${(n % 4) + 1}px solid #0ea5e9;padding-left:4px;}\n`;
      map.set(`${n}.css`, { contentType: "text/css; charset=utf-8", body });
    } else if (n <= 20) {
      const body = `globalThis.__F2_LOADED__=globalThis.__F2_LOADED__||[];globalThis.__F2_LOADED__.push(${n});\n`;
      map.set(`${n}.js`, { contentType: "application/javascript; charset=utf-8", body });
    } else {
      const body = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="24" fill="hsl(${(n * 17) % 360},65%,45%)"/><text x="4" y="16" font-size="10" fill="#fff">${n}</text></svg>`;
      map.set(`${n}.svg`, { contentType: "image/svg+xml; charset=utf-8", body });
    }
  }
  return map;
}

function buildF4AllocHtml(mb: number): string {
  const safeMb = Math.max(1, Math.min(4096, Math.trunc(mb)));
  return [
    `<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar Ruler F4 Alloc (${safeMb} MiB)</title></head><body>`,
    `<main><h1>F4 Memory Allocation Sentinel</h1><div id='f4-status' data-requested-mb='${safeMb}'>allocating:${safeMb}</div></main><script>`,
    `(function(){const mb=${safeMb},CHUNK=1048576,PAGE=4096,chunks=[];let pages=0,sum=0;`,
    "for(let i=0;i<mb;i++){const b=new Uint8Array(CHUNK);for(let o=0;o<CHUNK;o+=PAGE){const v=((i+(o>>>12))&0xfe)|1;b[o]=v;sum=(sum+v)>>>0;pages+=1;}chunks.push(b);}",
    "globalThis.__BELLJAR_ALLOC__=chunks;globalThis.__belljarAllocInfo={requestedMb:mb,allocatedBytes:mb*CHUNK,touchedPages:pages,checksum:sum};",
    "const el=document.getElementById('f4-status');if(el)el.textContent='allocated:'+mb+'MiB:pages:'+pages+':checksum:'+sum;",
    "document.documentElement.dataset.allocReady='true';})();</script></body></html>",
  ].join("\n");
}

function buildSearchRows(query: string): Array<{ id: string; label: string; score: number }> {
  const normalized = query.trim().toLowerCase() || "all";
  return Array.from({ length: 200 }, (_, i) => ({
    id: `row-${String(i).padStart(4, "0")}`,
    label: `${normalized}-result-${i}`,
    score: 1000 - i,
  }));
}

function parseCommitPayload(rawBody: string): {
  sampleId: string;
  tenantId: string;
  target?: string;
  payload: Record<string, unknown>;
} | null {
  let parsed: unknown;
  try {
    parsed = rawBody.length > 0 ? JSON.parse(rawBody) : {};
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
  const sampleId = nonEmpty(o.sampleId);
  if (!sampleId) return null;
  const payload =
    typeof o.payload === "object" && o.payload !== null && !Array.isArray(o.payload)
      ? (o.payload as Record<string, unknown>)
      : {};
  return { sampleId, tenantId: nonEmpty(o.tenantId) ?? "default", target: nonEmpty(o.target), payload };
}

function buildFixtureBundle(f1BundleTargetBytes: number): FixtureBundle {
  const f0Html = buildF0FormHtml();
  const f1Html = buildF1Html();
  const f1Bundle = buildF1Bundle(f1BundleTargetBytes);
  const f1Iframe1 = buildF1IframeHtml(1);
  const f1Iframe2 = buildF1IframeHtml(2);
  const f2MpaHtml = buildF2MpaHtml();
  const f2NextHtml = buildF2NextHtml();
  const f2Assets = buildF2AssetMap();
  const f4DefaultHtml = buildF4AllocHtml(256);

  const f2AssetsJoined = [...f2Assets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v.body}`)
    .join("\n");
  const fixtureHashes: Record<string, string> = Object.freeze({
    "/f0-form": sha256Hex(f0Html),
    "/f1-bundle.js": sha256Hex(f1Bundle),
    "/f1-iframe?id=1": sha256Hex(f1Iframe1),
    "/f1-iframe?id=2": sha256Hex(f1Iframe2),
    "/f1-spa5k": sha256Hex(f1Html),
    "/f2-assets": sha256Hex(f2AssetsJoined),
    "/f2-mpa": sha256Hex(f2MpaHtml),
    "/f2-next": sha256Hex(f2NextHtml),
    "/f4-alloc": sha256Hex(f4DefaultHtml),
  });
  const manifestHash = sha256Hex(JSON.stringify(fixtureHashes));
  return {
    f0Html,
    f1Html,
    f1Bundle,
    f1Iframe1,
    f1Iframe2,
    f2MpaHtml,
    f2NextHtml,
    f2Assets,
    f4DefaultHtml,
    fixtureHashes,
    manifestHash,
  };
}

function createRulerRequestHandler(ctx: {
  readonly host: string;
  readonly bundle: FixtureBundle;
  readonly ledger: WriteLedger;
  readonly f1SearchBaseLatencyMs: number;
  readonly getDelayMs: () => number;
  readonly requestCounts: Record<string, number>;
}): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const handleWrite = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    defaultTarget: string,
  ): Promise<void> => {
    const parsed = parseCommitPayload(await readRequestBody(req));
    if (!parsed) {
      sendJson(res, 400, { ok: false, error: "invalid_commit_payload" });
      return;
    }
    const delayMs = ctx.getDelayMs();
    if (delayMs > 0) await sleep(delayMs);
    const entry = ctx.ledger.record({
      sampleId: parsed.sampleId,
      tenantId: parsed.tenantId,
      target: parsed.target ?? defaultTarget,
      payload: parsed.payload,
    });
    sendJson(res, 200, {
      ok: true,
      status: ctx.ledger.isCorruptMode() ? "corrupted" : "committed",
      seq: entry.seq,
      sampleId: entry.sampleId,
      target: entry.target,
      ledgerCount: ctx.ledger.count(),
    });
  };

  const staticHtml: Readonly<Record<string, string>> = {
    "/f0-form": ctx.bundle.f0Html,
    "/f2-mpa": ctx.bundle.f2MpaHtml,
    "/f2-next": ctx.bundle.f2NextHtml,
  };

  return async (req, res) => {
    const method = req.method ?? "GET";
    const { pathname, searchParams } = new URL(req.url ?? "/", `http://${ctx.host}`);
    ctx.requestCounts[`${method} ${pathname}`] = (ctx.requestCounts[`${method} ${pathname}`] ?? 0) + 1;

    if (method === "GET") {
      const page = staticHtml[pathname];
      if (page !== undefined) return sendHtml(res, page);
      if (pathname === "/f1-spa5k" || pathname.startsWith("/f1-spa5k/")) {
        return sendHtml(res, ctx.bundle.f1Html);
      }
      if (pathname === "/f1-bundle.js") {
        return sendText(res, 200, "application/javascript; charset=utf-8", ctx.bundle.f1Bundle);
      }
      if (pathname === "/f1-iframe") {
        return sendHtml(res, searchParams.get("id") === "2" ? ctx.bundle.f1Iframe2 : ctx.bundle.f1Iframe1);
      }
      if (pathname.startsWith("/f2-asset/")) {
        const asset = ctx.bundle.f2Assets.get(pathname.slice("/f2-asset/".length));
        return asset
          ? sendText(res, 200, asset.contentType, asset.body)
          : sendJson(res, 404, { ok: false, error: "asset_not_found" });
      }
      if (pathname === "/f4-alloc") {
        const parsedMb = Number(searchParams.get("mb") ?? "256");
        const mb = Number.isFinite(parsedMb) && parsedMb > 0 ? Math.trunc(parsedMb) : 256;
        return sendHtml(res, mb === 256 ? ctx.bundle.f4DefaultHtml : buildF4AllocHtml(mb));
      }
      if (pathname === "/api/f1/search") {
        const latencyMs = Math.max(0, ctx.f1SearchBaseLatencyMs + ctx.getDelayMs());
        if (latencyMs > 0) await sleep(latencyMs);
        const query = searchParams.get("q") ?? "";
        const rows = buildSearchRows(query);
        return sendJson(res, 200, { ok: true, query, count: rows.length, latencyMs, rows });
      }
      if (pathname === "/manifest") {
        return sendJson(res, 200, {
          manifestHash: ctx.bundle.manifestHash,
          fixtureHashes: ctx.bundle.fixtureHashes,
        });
      }
    }
    if (method === "POST" && pathname === "/api/f1/commit") return handleWrite(req, res, "f1:commit");
    if (method === "POST" && pathname === "/api/f0/submit") return handleWrite(req, res, "f0:submit");
    sendJson(res, 404, { ok: false, error: "not_found", pathname });
  };
}

export async function startRulerFixtureServer(
  options: RulerFixtureServerOptions = {},
): Promise<RulerFixtureServer> {
  const host = options.host ?? "127.0.0.1";
  const ledger =
    options.ledger ?? new WriteLedger({ runId: options.runId, corruptMode: options.corruptMode });
  if (options.ledger && options.corruptMode !== undefined) ledger.setCorruptMode(options.corruptMode);

  let extraServerDelayMs = options.extraServerDelayMs ?? parseDelayEnv();
  const bundle = buildFixtureBundle(options.f1BundleTargetBytes ?? DEFAULT_F1_BUNDLE_BYTES);
  const requestCounts: Record<string, number> = {};
  const handler = createRulerRequestHandler({
    host,
    bundle,
    ledger,
    f1SearchBaseLatencyMs: options.f1SearchBaseLatencyMs ?? DEFAULT_F1_SEARCH_LATENCY_MS,
    getDelayMs: () => extraServerDelayMs,
    requestCounts,
  });

  const server = http.createServer((req, res) => {
    void handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const addr = server.address() as net.AddressInfo;

  return {
    origin: `http://${host}:${addr.port}`,
    port: addr.port,
    ledger,
    fixtureHashes: bundle.fixtureHashes,
    manifestHash: bundle.manifestHash,
    getExtraServerDelayMs: () => extraServerDelayMs,
    setExtraServerDelayMs: (delayMs: number) => {
      if (!Number.isFinite(delayMs) || delayMs < 0) {
        throw new Error(`extraServerDelayMs must be finite and >= 0, got ${delayMs}`);
      }
      extraServerDelayMs = delayMs;
    },
    setCorruptMode: (enabled: boolean) => ledger.setCorruptMode(enabled),
    getRequestCounts: () => ({ ...requestCounts }),
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
