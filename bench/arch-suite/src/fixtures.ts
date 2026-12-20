// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { Server } from "bun";

export interface EffectAudit {
  readonly expected: number;
  readonly observed: number;
  readonly lost: number;
  readonly duplicated: number;
}

/**
 * Authoritative server-side ledger recording every state-mutating request from local fixtures.
 * Detects both dropped writes (`lost`) and double-delivered writes (`duplicated`).
 */
export class EffectLedger {
  private readonly counts = new Map<string, number>();

  record(key: string): number {
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return next;
  }

  audit(expectedKeys: readonly string[]): EffectAudit {
    let observed = 0;
    let lost = 0;
    let duplicated = 0;
    for (const key of expectedKeys) {
      const c = this.counts.get(key) ?? 0;
      if (c === 0) {
        lost += 1;
      } else {
        observed += 1;
        if (c > 1) duplicated += c - 1;
      }
    }
    return { expected: expectedKeys.length, observed, lost, duplicated };
  }

  countOf(key: string): number {
    return this.counts.get(key) ?? 0;
  }
}

export interface LocalFixtureServer {
  readonly origin: string;
  readonly port: number;
  readonly ledger: EffectLedger;
  readonly downloadPayload: Uint8Array;
  readonly downloadSha256: string;
  readonly extractExpectedRows: number;
  readonly extractExpectedChecksum: number;
  close(): Promise<void>;
}

const EXTRACT_ROWS = 2_500;
const DOWNLOAD_BYTES_LEN = 256 * 1024;

function buildDeterministicBytes(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}

function buildExtractHtml(): { html: string; checksum: number } {
  const parts: string[] = [
    "<!doctype html><html><head><meta charset='utf-8'><title>Extraction Heavy Fixture</title></head><body>",
    "<header><h1>Catalog Index</h1><p id='meta'>2500 deterministic records</p></header>",
    "<table id='catalog'><thead><tr><th>ID</th><th>SKU</th><th>Category</th><th>Price</th><th>Stock</th><th>Tags</th></tr></thead><tbody>",
  ];
  const categories = ["compute", "storage", "network", "browser", "security"];
  let checksum = 0;
  for (let i = 1; i <= EXTRACT_ROWS; i++) {
    const priceCents = ((i * 7919) % 99_900) + 100;
    const stock = (i * 37) % 500;
    const cat = categories[i % categories.length] ?? "compute";
    checksum = (checksum + priceCents + stock) % 1_000_000_007;
    parts.push(
      `<tr class='item-row' data-id='${i}' data-price='${priceCents}' data-stock='${stock}'>` +
        `<td class='col-id'>${i}</td>` +
        `<td class='col-sku'><a href='/item/${i}'>SKU-${String(i).padStart(5, "0")}</a></td>` +
        `<td class='col-cat'><span class='badge'>${cat}</span></td>` +
        `<td class='col-price'>$${(priceCents / 100).toFixed(2)}</td>` +
        `<td class='col-stock'>${stock}</td>` +
        `<td class='col-tags'><span>tier-${i % 4}</span> <span>region-${i % 3}</span></td>` +
        "</tr>",
    );
  }
  parts.push(
    `</tbody></table><div id='checksum' data-rows='${EXTRACT_ROWS}' data-checksum='${checksum}'>${checksum}</div></body></html>`,
  );
  return { html: parts.join(""), checksum };
}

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

function buildFilesHtml(sid: string): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Files Fixture</title></head>
<body>
  <h1>File Transfer Fixture</h1>
  <input id="file-input" type="file" />
  <button id="upload-btn" type="button">Submit File</button>
  <pre id="upload-result">pending</pre>
  <a id="download-link" href="/download/payload.bin" download="payload.bin">Download Payload</a>
  <script>
    document.getElementById("upload-btn").addEventListener("click", async () => {
      const input = document.getElementById("file-input");
      const file = input.files && input.files[0];
      if (!file) {
        document.getElementById("upload-result").textContent = "error:no_file";
        return;
      }
      const buf = await file.arrayBuffer();
      const res = await fetch("/api/upload?sid=${encodeURIComponent(sid)}&name=" + encodeURIComponent(file.name), {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: buf,
      });
      const json = await res.json();
      document.getElementById("upload-result").textContent = JSON.stringify(json);
    });
  </script>
</body>
</html>`;
}

function buildSlowStreamHtml(): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Slow Stream Fixture</title></head>
<body>
  <div id="counter">0</div>
  <script>
    window.__payload = "X".repeat(64 * 1024);
    window.__startBurst = function(count) {
      let i = 0;
      const timer = setInterval(() => {
        if (i >= count) { clearInterval(timer); return; }
        i += 1;
        console.log("burst-" + i + "-" + window.__payload);
        document.getElementById("counter").textContent = String(i);
      }, 2);
      return count;
    };
  </script>
</body>
</html>`;
}

export async function startLocalFixtureServer(): Promise<LocalFixtureServer> {
  const ledger = new EffectLedger();
  const downloadPayload = buildDeterministicBytes(DOWNLOAD_BYTES_LEN, 0x51a7c0de);
  const downloadSha256 = createHash("sha256").update(downloadPayload).digest("hex");
  const extract = buildExtractHtml();
  const slowHtml = buildSlowStreamHtml();

  const htmlHeaders = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  };

  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/health") {
        return new Response("ok", { status: 200 });
      }
      if (path === "/idle") {
        const sid = url.searchParams.get("sid") ?? "anon";
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><title>Idle ${sid}</title></head>` +
            `<body><main id="idle-marker" data-sid="${sid}">ready:${sid}</main></body></html>`,
          { status: 200, headers: htmlHeaders },
        );
      }
      if (path === "/api/ping") {
        const sid = url.searchParams.get("sid") ?? "anon";
        const seq = url.searchParams.get("seq") ?? "0";
        const key = `ping:${sid}:${seq}`;
        const count = ledger.record(key);
        return Response.json({ ok: true, key, count });
      }
      if (path === "/flow") {
        const sid = url.searchParams.get("sid") ?? "default";
        const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1;
        return new Response(buildFlowHtml(sid, page), { status: 200, headers: htmlHeaders });
      }
      if (path === "/api/step" && req.method === "POST") {
        const sid = url.searchParams.get("sid") ?? "default";
        const step = url.searchParams.get("step") ?? "0";
        const nonce = url.searchParams.get("nonce") ?? "0";
        const key = `step:${sid}:${step}:${nonce}`;
        const count = ledger.record(key);
        return Response.json({ ok: true, key, count });
      }
      if (path === "/extract") {
        return new Response(extract.html, { status: 200, headers: htmlHeaders });
      }
      if (path === "/files") {
        const sid = url.searchParams.get("sid") ?? "files";
        return new Response(buildFilesHtml(sid), { status: 200, headers: htmlHeaders });
      }
      if (path === "/api/upload" && req.method === "POST") {
        const sid = url.searchParams.get("sid") ?? "files";
        const name = url.searchParams.get("name") ?? "upload.bin";
        const bytes = new Uint8Array(await req.arrayBuffer());
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const key = `upload:${sid}:${sha256}`;
        const count = ledger.record(key);
        return Response.json({ ok: true, name, bytes: bytes.byteLength, sha256, key, count });
      }
      if (path === "/download/payload.bin") {
        return new Response(Buffer.from(downloadPayload), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": 'attachment; filename="payload.bin"',
            "cache-control": "no-store",
          },
        });
      }
      if (path === "/profile/set") {
        const token = url.searchParams.get("token") ?? "empty";
        const safeTok = token.replace(/[^a-zA-Z0-9_-]/g, "");
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><title>Profile Set</title></head>` +
            `<body><div id="set-ok">${safeTok}</div>` +
            `<script>localStorage.setItem("bj_prof_ls", ${JSON.stringify(safeTok)});</script></body></html>`,
          {
            status: 200,
            headers: {
              ...htmlHeaders,
              "set-cookie": `bj_prof=${safeTok}; Path=/; Max-Age=3600`,
            },
          },
        );
      }
      if (path === "/profile/check") {
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><title>Profile Check</title></head>` +
            `<body><div id="profile-state"></div>` +
            `<script>document.getElementById("profile-state").textContent = document.cookie + "|" + (localStorage.getItem("bj_prof_ls") || "");</script></body></html>`,
          { status: 200, headers: htmlHeaders },
        );
      }
      if (path === "/slow-stream") {
        return new Response(slowHtml, { status: 200, headers: htmlHeaders });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const port = server.port ?? 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    ledger,
    downloadPayload,
    downloadSha256,
    extractExpectedRows: EXTRACT_ROWS,
    extractExpectedChecksum: extract.checksum,
    close: async () => {
      server.stop(true);
    },
  };
}
