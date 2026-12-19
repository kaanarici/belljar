// SPDX-License-Identifier: Apache-2.0
// Independent destination for the handoff harness. Each order page has a Buy button (the effect counted in the
// ledger), a quantity field, a link that opens a new tab, a notes field and a harmless Tick button. Elements sit
// at fixed coordinates so a driver and a person can click them by position.
// usage: bun origin.ts <ledger.jsonl>
import { appendFileSync } from "node:fs";

const ledgerPath = process.argv[2] ?? "ledger.jsonl";
type Order = { buys: number; qtys: string[]; ticks: number; len: number; lenAtMs: number };
const orders = new Map<string, Order>();
const order = (id: string): Order => {
  const o = orders.get(id) ?? { buys: 0, qtys: [], ticks: 0, len: 0, lenAtMs: 0 };
  orders.set(id, o);
  return o;
};

const shop = (id: string) => `<!doctype html><html><head><title>Shop ${id}</title><style>
body{margin:0;font:16px sans-serif}
#buy{position:absolute;left:20px;top:20px;width:200px;height:60px}
#tick{position:absolute;left:300px;top:20px;width:100px;height:60px}
#qty{position:absolute;left:20px;top:100px;width:200px;height:30px}
#pop{position:absolute;left:20px;top:150px;display:block;width:200px;height:30px}
#notes{position:absolute;left:20px;top:200px;width:400px;height:100px}
#status{position:absolute;left:20px;top:320px}
</style></head><body>
<button id="buy" type="button">Buy</button>
<button id="tick" type="button">Tick</button>
<input id="qty" aria-label="Quantity" value="1">
<a id="pop" href="/shop?order=${encodeURIComponent(`${id}-popup`)}" target="_blank">Open details</a>
<textarea id="notes" aria-label="Notes"></textarea>
<p id="status">idle</p>
<script>
const id = ${JSON.stringify(id)};
const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ order: id, ...body }) });
document.getElementById("buy").addEventListener("click", async () => {
  const res = await post("/api/buy", { qty: document.getElementById("qty").value });
  if (res.ok) document.getElementById("status").textContent = "Order confirmed " + id;
});
document.getElementById("tick").addEventListener("click", () => post("/api/tick", {}));
document.getElementById("notes").addEventListener("input", (e) => post("/api/len", { len: e.target.value.length }));
</script></body></html>`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const id = url.searchParams.get("order") ?? "";
    if (req.method === "GET" && url.pathname === "/shop")
      return new Response(shop(id), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      const body = (await req.json()) as { order: string; qty?: string; len?: number };
      const o = order(body.order);
      if (url.pathname === "/api/buy") {
        o.buys += 1;
        o.qtys.push(String(body.qty));
        appendFileSync(
          ledgerPath,
          `${JSON.stringify({ order: body.order, n: o.buys, qty: body.qty, atMs: Date.now() })}\n`,
        );
      } else if (url.pathname === "/api/tick") {
        o.ticks += 1;
      } else if (url.pathname === "/api/len") {
        o.len = Math.max(o.len, body.len ?? 0);
        o.lenAtMs = Date.now();
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/ctl/order") return Response.json(order(id));
    return new Response("not found", { status: 404 });
  },
});
console.log(JSON.stringify({ port: server.port }));
