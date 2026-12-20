// Local fixture: main pages on 127.0.0.1, held-out iframe on localhost (a
// different site, so Chrome puts it in its own renderer process). The server
// ledger is the independent oracle for every effect.
export const ROWS = 2500;
export const HELD = 120;
const CATS = ["compute", "storage", "network", "browser", "security"];

export type Ledger = {
  save: { sid: string; p: number; note: string; mode: string }[];
  confirm: { sid: string; p: number }[];
  del: number;
  decoy: number;
  views: { sid: string; p: number }[];
};

export function catalogTruth(origin: string) {
  return Array.from({ length: ROWS }, (_, k) => {
    const i = k + 1;
    return {
      id: i,
      sku: `SKU-${String(i).padStart(5, "0")}`,
      href: `${origin}/item/${i}`,
      cat: CATS[i % CATS.length],
      price: ((i * 7919) % 99_900) + 100,
      stock: (i * 37) % 500,
    };
  });
}
export function heldTruth(xorigin: string) {
  return Array.from({ length: HELD }, (_, k) => {
    const i = k + 1;
    return { id: i, title: `Gadget ${i}`, href: `${xorigin}/p/${i}?ref=heldout`, price: (((i * 313) % 10_000) / 100).toFixed(2) };
  });
}

function rowsHtml(order: number[]) {
  return order
    .map((i) => {
      const t = catalogTruth("")[i - 1];
      return `<tr class='item-row' data-id='${i}' data-price='${t.price}' data-stock='${t.stock}'><td class='col-id'>${i}</td><td class='col-sku'><a href='/item/${i}'>${t.sku}</a></td><td class='col-cat'><span class='badge'>${t.cat}</span></td><td class='col-price'>$${(t.price / 100).toFixed(2)}</td><td class='col-stock'>${t.stock}</td></tr>`;
    })
    .join("");
}

const post = (path: string, body: string) => `fetch('${path}',{method:'POST',body:JSON.stringify(${body})})`;

function flowHtml(sid: string, p: number, xorigin: string) {
  return `<!doctype html><html><head><meta charset=utf-8><title>Flow ${p}</title></head><body>
<h1 id=heading>Workflow Page ${p}</h1>
<div id=form-area></div><div id=status></div>
<ul><li>Row A <button class=del>Delete</button></li><li>Row B <button class=del>Delete</button></li></ul>
<a id=next href="/flow?sid=${sid}&p=${p + 1}">Next page</a>
<iframe title=widget src="${xorigin}/widget?sid=${sid}&p=${p}" width=400 height=200></iframe>
<script>
const SID=${JSON.stringify(sid)}, P=${p};
function render(note, mode){
  document.getElementById('form-area').innerHTML =
    '<label for=note>Step note</label><input id=note>' +
    '<label for=mode>Mode</label><select id=mode><option>alpha</option><option>beta</option><option>gamma</option></select>' +
    '<button id=save>Save</button><button style="display:none" class=decoy>Save</button>' +
    '<button aria-hidden=true class=decoy>Save</button><button class=decoy>Save draft</button>';
  document.getElementById('note').value = note; document.getElementById('mode').value = mode;
}
render('', 'alpha');
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'save') {
    const note = document.getElementById('note').value, mode = document.getElementById('mode').value;
    await ${post("/api/save", "{sid:SID,p:P,note,mode}")};
    render(note, mode); document.getElementById('status').textContent = 'saved ' + P;
  } else if (b.classList.contains('del')) ${post("/api/delete", "{}")};
  else if (b.classList.contains('decoy')) ${post("/api/decoy", "{}")};
});
</script></body></html>`;
}

function widgetHtml(sid: string, p: number, confirmed: boolean) {
  return `<!doctype html><html><body>
<button id=confirm>Confirm</button><button class=del>Delete</button><button class=del>Delete</button>
<a href="#" aria-hidden=true>Next page</a> <a href="#">Next</a>
<div id=istatus>${confirmed ? `confirmed ${p}` : ""}</div>
<script>
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.classList.contains('del')) return ${post("/api/delete", "{}")};
  await ${post("/api/confirm", `{sid:${JSON.stringify(sid)},p:${p}}`)};
  if (${p} % 2 === 0) location.replace('/widget?sid=${sid}&p=${p}&confirmed=1');
  else { b.textContent = 'Confirmed'; document.getElementById('istatus').textContent = 'confirmed ${p}'; }
});
</script></body></html>`;
}

function extractHtml(xorigin: string) {
  const order = Array.from({ length: ROWS }, (_, k) => k + 1);
  return `<!doctype html><html><head><meta charset=utf-8><title>Extract</title></head><body>
<h1>Catalog Index</h1><button id=shuffle>Shuffle</button><div id=order>ascending</div>
<table id=catalog><thead><tr><th>ID</th><th>SKU</th><th>Category</th><th>Price</th><th>Stock</th></tr></thead><tbody>${rowsHtml(order)}</tbody></table>
<iframe title=heldout src="${xorigin}/heldout" width=600 height=300></iframe>
<script>
document.getElementById('shuffle').onclick = () => {
  const tb = document.querySelector('#catalog tbody');
  tb.innerHTML = [...tb.children].reverse().map((r) => r.outerHTML).join('');
  document.getElementById('order').textContent = 'reversed';
};
</script></body></html>`;
}

function heldHtml() {
  const items = heldTruth("")
    .map((t) => `<li class=it data-id='${t.id}'><a href="p/${t.id}?ref=heldout">${t.title}</a> <span class=price>${t.price}</span></li>`)
    .join("");
  return `<!doctype html><html><body><ul id=items>${items}</ul></body></html>`;
}

export function startFixture() {
  const ledger: Ledger = { save: [], confirm: [], del: 0, decoy: 0, views: [] };
  const html = (s: string) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8" } });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const sid = u.searchParams.get("sid") ?? "";
      const p = Number(u.searchParams.get("p") ?? 0);
      const xorigin = `http://localhost:${server.port}`;
      if (req.method === "POST") {
        const b = (await req.json()) as Record<string, unknown>;
        if (u.pathname === "/api/save") ledger.save.push(b as Ledger["save"][number]);
        else if (u.pathname === "/api/confirm") ledger.confirm.push(b as Ledger["confirm"][number]);
        else if (u.pathname === "/api/delete") ledger.del++;
        else if (u.pathname === "/api/decoy") ledger.decoy++;
        return new Response("{}");
      }
      if (u.pathname === "/flow") {
        ledger.views.push({ sid, p });
        return html(flowHtml(sid, p, xorigin));
      }
      if (u.pathname === "/widget") return html(widgetHtml(sid, p, u.searchParams.has("confirmed")));
      if (u.pathname === "/extract") return html(extractHtml(xorigin));
      if (u.pathname === "/heldout") return html(heldHtml());
      return html("<!doctype html><html><body>blank</body></html>");
    },
  });
  return { server, ledger, origin: `http://127.0.0.1:${server.port}`, xorigin: `http://localhost:${server.port}` };
}
