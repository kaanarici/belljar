// SPDX-License-Identifier: Apache-2.0
// Independent destination for the submit-once harness. It owns the effect ledger: one line per POST that
// mutated state, written before any response byte. usage: bun origin.ts <ledger.jsonl>
import { appendFileSync } from "node:fs";

const ledgerPath = process.argv[2] ?? "ledger.jsonl";
const counts = new Map<string, number>();
const holds = new Map<string, (status: number) => void>();
const holdNext = new Set<string>();

const page = (body: string) =>
  new Response(`<!doctype html><html><body>${body}</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

const shop = (order: string, mode: string) =>
  page(`<h1>Shop</h1><button id="buy" type="button">Buy</button><p id="status">idle</p>
<script>
document.getElementById("buy").addEventListener("click", async () => {
  const status = document.getElementById("status");
  status.textContent = "sending";
  try {
    const res = await fetch("/api/buy", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ order: ${JSON.stringify(order)}, mode: ${JSON.stringify(mode)} }) });
    const data = await res.json();
    // "reject": the server refuses and records nothing, but the page confirms optimistically anyway.
    if (!res.ok && ${JSON.stringify(mode)} !== "reject") { status.textContent = "error " + res.status; return; }
    if (data.noop) { status.textContent = "Request accepted"; return; }
    if (${JSON.stringify(mode)} === "delayed") { status.textContent = "processing";
      setTimeout(() => { location.href = "/done?order=" + encodeURIComponent(data.order); }, 700); return; }
    status.textContent = "Order confirmed " + data.order;
  } catch (e) { status.textContent = "error " + e; }
});
</script>`);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const order = url.searchParams.get("order") ?? "";
    if (req.method === "GET" && url.pathname === "/shop")
      return shop(order, url.searchParams.get("mode") ?? "immediate");
    if (req.method === "GET" && url.pathname === "/done")
      return page(`<p id="status">Order confirmed ${order}</p>`);
    if (req.method === "POST" && url.pathname === "/api/buy") {
      const body = (await req.json()) as { order: string; mode: string };
      if (body.mode === "noop") return Response.json({ ok: true, noop: true, order: body.order });
      if (body.mode === "reject") return Response.json({ order: body.order }, { status: 500 });
      const n = (counts.get(body.order) ?? 0) + 1;
      counts.set(body.order, n);
      appendFileSync(ledgerPath, `${JSON.stringify({ order: body.order, n, atMs: Date.now() })}\n`);
      if (holdNext.delete(body.order)) {
        const status = await new Promise<number>((resolve) => holds.set(body.order, resolve));
        if (status !== 200) return new Response("held then failed", { status });
      }
      return Response.json({ ok: true, order: body.order });
    }
    if (url.pathname === "/ctl/hold") {
      holdNext.add(order);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/ctl/release") {
      holds.get(order)?.(Number(url.searchParams.get("status") ?? "200"));
      holds.delete(order);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/ctl/count") return Response.json({ count: counts.get(order) ?? 0 });
    return new Response("not found", { status: 404 });
  },
});
console.log(JSON.stringify({ port: server.port }));
