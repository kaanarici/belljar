// SPDX-License-Identifier: Apache-2.0
// Local origin server + authoritative EffectLedger for the I19s positive-evidence click benchmark.
import http from "node:http";
import type net from "node:net";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class EffectLedger {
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
    for (const [k, v] of this.counts) if (k.startsWith(prefix)) sum += v;
    return sum;
  }
}

export interface FixtureServer {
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

function buildF0FormHtml(prefix: string): string {
  return [
    "<!doctype html><html lang='en'><head><meta charset='utf-8'><title>Belljar F0 Form</title></head><body>",
    "<main><h1>F0 Form</h1><form id='bench-form'>",
    "<label for='search'>Search</label><input id='search' type='text' placeholder='Search query' />",
    "<label for='note'>Note</label><input id='note' type='text' placeholder='Short note' />",
    "<label for='category'>Category</label><select id='category'><option value='all'>All</option><option value='api'>API</option></select>",
    "<button id='apply-btn' type='button'>Apply Filter</button><button id='reset-btn' type='button'>Reset</button>",
    "</form><div id='bench-output'>ready</div></main><script>",
    `const PREFIX=${JSON.stringify(prefix)};let clicks=0;`,
    "const s=document.querySelector('#search'),o=document.querySelector('#bench-output');",
    "document.querySelector('#apply-btn').addEventListener('click',async()=>{clicks+=1;",
    "const r=await fetch('/api/f0/submit',{method:'POST',headers:{'content-type':'application/json'},",
    "body:JSON.stringify({sampleId:PREFIX+':'+clicks,target:'f0:submit',clicks})});",
    "const d=await r.json();o.textContent='applied:'+d.seq+':'+d.target+':'+s.value;});",
    "</script></body></html>",
  ].join("\n");
}

function buildDelaysPageHtml(nonce: string, mode: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>P19 Delay Fixture (${mode})</title>
<style>
  body { font-family: system-ui, sans-serif; padding: 24px; }
  button, a { display: inline-block; margin: 8px 0; padding: 8px 16px; font-size: 14px; }
  #move-zone { position: relative; height: 140px; width: 320px; border: 1px solid #ccc; margin-top: 12px; }
  #decoy-btn { position: absolute; left: 10px; top: 10px; z-index: 1; background: #fee; }
  #move-btn { position: absolute; left: 10px; top: 10px; z-index: 2; background: #dfd; }
  @keyframes slideDown { from { transform: translateY(0px); } to { transform: translateY(80px); } }
  .css-moving { animation: slideDown 160ms linear forwards; }
</style></head><body>
  <h1>P19 Delay Fixture: ${mode}</h1>
  <div id="live-ticker">tick:0</div>
  <div id="status">idle</div>
  <div id="rerender-host"><button id="rerender-btn" type="button">Rerender Submit</button></div>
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
    const statusEl = document.getElementById("status");
    const tickerEl = document.getElementById("live-ticker");
    if (${JSON.stringify(mode)} === "ambient_ticker") {
      let t = 0;
      setInterval(() => { t += 1; tickerEl.textContent = "tick:" + t; }, 15);
    }
    document.getElementById("delayed-nav-js-btn").addEventListener("click", () => {
      setTimeout(() => { location.assign("/p19/dest?case=delayed_nav_js&nonce=" + encodeURIComponent(NONCE)); }, 130);
    });
    document.getElementById("delayed-api-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      const res = await fetch("/api/p19/delayed-commit?nonce=" + encodeURIComponent(NONCE) + "&delayMs=130", { method: "POST" });
      const data = await res.json();
      statusEl.textContent = "committed:" + data.key;
    });
    document.getElementById("noop-spinner-btn").addEventListener("click", () => {
      statusEl.textContent = "Working...";
      setTimeout(() => { statusEl.textContent = "idle"; }, 85);
    });
    for (const [id, code] of [["reject-500-btn", 500], ["reject-422-btn", 422]]) {
      document.getElementById(id).addEventListener("click", async () => {
        statusEl.textContent = "Submitting...";
        const res = await fetch("/api/p19/reject?status=" + code + "&nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        await res.text();
        statusEl.textContent = "rejected:" + res.status;
      });
    }
    document.getElementById("lost-reset-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      try { await fetch("/api/p19/lost-reset?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); statusEl.textContent = "unexpected-ok"; }
      catch { statusEl.textContent = "network-error"; }
    });
    document.getElementById("lost-hang-btn").addEventListener("click", async () => {
      statusEl.textContent = "Submitting...";
      try { await fetch("/api/p19/lost-hang?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); statusEl.textContent = "unexpected-ok"; }
      catch { statusEl.textContent = "network-error"; }
    });
    const wireRerenderBtn = (el) => el.addEventListener("click", async () => {
      const res = await fetch("/api/p19/rerender-commit?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      const data = await res.json();
      statusEl.textContent = "rerender-ok:" + data.key;
    });
    wireRerenderBtn(document.getElementById("rerender-btn"));
    document.addEventListener("p19:rerender", () => {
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
    });
    document.getElementById("decoy-btn").addEventListener("click", () => {
      fetch("/api/p19/decoy?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      statusEl.textContent = "DECOY_HIT";
    });
    document.getElementById("move-btn").addEventListener("click", async () => {
      const res = await fetch("/api/p19/move-commit?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      const data = await res.json();
      statusEl.textContent = "move-ok:" + data.key;
    });
    document.addEventListener("p19:css-move", () => {
      const mb = document.getElementById("move-btn");
      mb.classList.remove("css-moving");
      void mb.offsetWidth;
      mb.classList.add("css-moving");
    });
    document.addEventListener("p19:raf-move", () => {
      const mb = document.getElementById("move-btn");
      const start = performance.now();
      const step = (now) => {
        const p = Math.min(1, (now - start) / 160);
        mb.style.transform = "translateY(" + Math.round(p * 80) + "px)";
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  </script></body></html>`;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const ledger = new EffectLedger();
  const hungSockets = new Set<net.Socket>();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = u.pathname;
    const nonce = u.searchParams.get("nonce") ?? "n0";
    try {
      if (path === "/f0-form") {
        send(res, 200, "text/html; charset=utf-8", buildF0FormHtml(u.searchParams.get("prefix") ?? "f0"));
        return;
      }
      if (path === "/api/f0/submit" && req.method === "POST") {
        const parsed = JSON.parse((await readBody(req)) || "{}") as { sampleId?: string; target?: string };
        const rec = ledger.record(`f0:${parsed.sampleId ?? "anon"}`);
        send(
          res,
          200,
          "application/json",
          JSON.stringify({ ok: true, seq: rec.seq, target: parsed.target ?? "f0:submit" }),
        );
        return;
      }
      if (path === "/p19/delays") {
        const html = buildDelaysPageHtml(nonce, u.searchParams.get("mode") ?? "default");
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
        await sleep(Number(u.searchParams.get("delayMs") ?? "160"));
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
        if (c === "delayed_nav_js") ledger.record(`nav:delayed_nav_js:${nonce}`);
        send(
          res,
          200,
          "text/html; charset=utf-8",
          `<!doctype html><html><body><main id="dest">dest:${c}:${nonce}</main></body></html>`,
        );
        return;
      }
      if (path === "/api/p19/delayed-commit" && req.method === "POST") {
        await readBody(req);
        await sleep(Number(u.searchParams.get("delayMs") ?? "130"));
        const rec = ledger.record(`api:delayed:${nonce}`);
        send(
          res,
          200,
          "application/json",
          JSON.stringify({ ok: true, key: `api:delayed:${nonce}`, count: rec.count }),
        );
        return;
      }
      if (path === "/api/p19/reject" && req.method === "POST") {
        await readBody(req);
        send(
          res,
          Number(u.searchParams.get("status") ?? "500"),
          "application/json",
          JSON.stringify({ ok: false }),
        );
        return;
      }
      if (path === "/api/p19/lost-reset" && req.method === "POST") {
        await readBody(req);
        ledger.record(`lost:reset:${nonce}`);
        req.socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n{"partial":',
        );
        req.socket.destroy();
        return;
      }
      if (path === "/api/p19/lost-hang" && req.method === "POST") {
        await readBody(req);
        ledger.record(`lost:hang:${nonce}`);
        hungSockets.add(req.socket);
        req.socket.once("close", () => hungSockets.delete(req.socket));
        return;
      }
      if (
        path === "/api/p19/rerender-commit" ||
        path === "/api/p19/move-commit" ||
        path === "/api/p19/decoy"
      ) {
        await readBody(req);
        const tag = path.includes("rerender") ? "rerender" : path.includes("move") ? "move" : "decoy";
        const rec = ledger.record(`${tag}:${nonce}`);
        send(
          res,
          200,
          "application/json",
          JSON.stringify({ ok: true, key: `${tag}:${nonce}`, count: rec.count }),
        );
        return;
      }
      send(res, 404, "text/plain", "not found");
    } catch {
      send(res, 500, "text/plain", "error");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    ledger,
    close: async () => {
      for (const s of hungSockets) s.destroy();
      hungSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
