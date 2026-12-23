// SPDX-License-Identifier: Apache-2.0
// The shop everybody orders from: 400 rows with a link and a button each, and a form that is really sent.
import { once } from "node:events";
import { createServer } from "node:http";

/** An address that looks public, bound on this machine only: nobody has to be told to reach private ones. */
const HOST = "1.2.3.4";
export const SHOP = `http://${HOST}:4100`;

const rows = Array.from(
  { length: 400 },
  (_, i) =>
    `<tr><td><a href="/item/${i}">Item ${i}</a><td>$${i}.00<td><button type="button" aria-label="Add item ${i}">Add</button>`,
).join("");
const page = `<!doctype html><title>Shop</title><style>td{padding:4px 12px}</style><h1>Shop</h1>
<form method="post" action="/order"><label>Name <input name="name"></label> <label>City <input name="city"></label>
<label>Note <textarea name="note"></textarea></label> <button>Place order</button></form><table>${rows}</table>
<script>for (const b of document.querySelectorAll("td button")) b.onclick = () => (b.textContent = "Added")</script>`;

export async function openShop() {
  const orders = new Map<string, number>();
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "text/html");
    if (request.method !== "POST") return response.end(page);
    const id = new URLSearchParams(body).get("note") ?? "";
    orders.set(id, (orders.get(id) ?? 0) + 1);
    return response.end("<!doctype html><title>Thanks</title><h1>Order received</h1>");
  });
  server.listen(Number(new URL(SHOP).port), HOST);
  await once(server, "listening").catch((cause) => {
    throw new Error(`Give this machine the shop's address first: sudo ip addr add ${HOST}/32 dev lo`, {
      cause,
    });
  });
  return {
    /** How often an order arrived. Once is right. */
    arrived: (id: string) => orders.get(id) ?? 0,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
