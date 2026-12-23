// SPDX-License-Identifier: Apache-2.0
// Pages that need more than a plain click, made the way the usual libraries work.

const page = (body: string, script = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Pointer</title><style>
body{margin:0;font:16px sans-serif}ul{display:inline-block;vertical-align:top;width:180px;min-height:200px;margin:10px;padding:5px;background:#eee;list-style:none}
li{padding:12px;margin:4px;background:#fff;user-select:none}li:hover{transform:translateY(-3px)}li .edit{display:none}li:hover .edit{display:block}
</style></head><body>${body}<script>${script}</script></body></html>`;

const COLUMNS = `
<ul id="todo" aria-label="To do"><li id="a" draggable="true">Write<b class="edit">Edit</b></li><li id="b" draggable="true">Review</li></ul>
<ul id="done" aria-label="Done"><li id="c" draggable="true">Plan<b class="edit">Edit</b></li></ul>
<ul id="locked" aria-label="Locked"><li id="d" draggable="true">Archive<b class="edit">Edit</b></li></ul>
<p id="live" role="status" aria-live="polite"></p>`;

/** Follows the mouse as dnd-kit does: from 5 px on, one frame late, with what is dragged under the mouse. */
const following = (holdMs = 0) => `
let drag = null;
const say = (words) => { document.getElementById("live").textContent = words; };
for (const li of document.querySelectorAll("li")) {
  li.draggable = false;
  li.addEventListener("pointerdown", (e) => { drag = { li, x: e.clientX, y: e.clientY, at: performance.now(), isOn: false }; });
}
addEventListener("pointermove", (e) => {
  if (!drag) return;
  const [dx, dy] = [e.clientX - drag.x, e.clientY - drag.y];
  if (!drag.isOn && performance.now() - drag.at < ${holdMs}) { drag = null; return; }
  if (!drag.isOn && Math.hypot(dx, dy) < 5) return;
  if (!drag.isOn) { drag.isOn = true; say("Picked up " + drag.li.id); }
  const { li } = drag;
  requestAnimationFrame(() => {
    if (!drag) return;
    li.style.transform = "translate(" + dx + "px," + dy + "px)";
    drag.over = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.tagName === "UL");
  });
});
addEventListener("pointerup", () => {
  if (!drag) return;
  const { li, over, isOn } = drag;
  drag = null;
  if (!isOn) return;
  if (over && over.id !== "locked" && over !== li.parentNode) {
    over.append(li);
    li.style.transform = "";
    say(li.id + " was dropped on " + over.id);
    return;
  }
  li.style.transition = "transform 300ms";
  li.style.transform = "none";
  say(li.id + " went back");
});`;

/** What the browser itself drags. */
const CARRYING = `
let carried = null;
for (const li of document.querySelectorAll("li")) {
  li.addEventListener("dragstart", (e) => { carried = li; li.style.opacity = ".5"; e.dataTransfer.setData("text/plain", li.id); });
  li.addEventListener("dragend", () => { li.style.opacity = "1"; });
}
for (const id of ["todo", "done"]) {
  const list = document.getElementById(id);
  list.addEventListener("dragover", (e) => e.preventDefault());
  list.addEventListener("drop", (e) => { e.preventDefault(); list.append(document.getElementById(e.dataTransfer.getData("text/plain"))); });
}`;

export const POINTER_PAGES: Readonly<Record<string, string>> = {
  "/carried": page(COLUMNS, CARRYING),
  "/followed": page(COLUMNS, following()),
  "/held": page(COLUMNS, following(250)),
  "/refused-later": page(
    COLUMNS,
    `${CARRYING}
document.getElementById("done").addEventListener("drop", () => {
  fetch("/api/move", { method: "POST" }).then((r) => { if (!r.ok) document.getElementById("todo").prepend(carried); });
});`,
  ),
  "/covered": page(
    `${COLUMNS}<div style="position:fixed;left:200px;top:0;width:220px;height:300px;background:#0003" id="veil"></div>`,
    CARRYING,
  ),
  "/leaving": page(
    COLUMNS,
    `${following()}\nconst done = document.getElementById("done");addEventListener("pointermove", () => { if (drag?.isOn) done.remove(); });`,
  ),
  "/far": page(
    `${COLUMNS}<div style="height:3000px"></div><ul id="far"></ul><div style="height:900px"></div>`,
    `${following()}`,
  ),
  // Draws the card anew in the other column, while a picture is still on its way.
  "/loading": page(
    `${COLUMNS}<img src="/slow.png">`,
    following().replace(
      "over.append(li);",
      "li.remove(); over.insertAdjacentHTML('beforeend', '<li id=' + li.id + '>' + li.textContent + '</li>');",
    ),
  ),
  "/slider": page(
    `<div id="track" style="position:relative;margin:60px;width:400px;height:10px;background:#ccc">
<div id="thumb" role="slider" aria-label="Volume" aria-valuenow="0" tabindex="0" style="position:absolute;top:-5px;left:0;width:20px;height:20px;background:#06c"></div></div>
<input id="range" type="range" min="0" max="100" value="0" aria-label="Brightness" style="margin:60px;width:400px">`,
    `const thumb = document.getElementById("thumb");let isDown = false;
thumb.addEventListener("mousedown", (e) => { isDown = true; e.preventDefault(); });
addEventListener("mouseup", () => { isDown = false; });
addEventListener("mousemove", (e) => { if (!isDown) return; requestAnimationFrame(() => {
  const value = Math.max(0, Math.min(100, Math.round((e.clientX - 70) / 4)));
  thumb.style.left = value * 3.8 + "px"; thumb.setAttribute("aria-valuenow", value); }); });`,
  ),
  "/canvas": page(
    `<canvas id="pad" width="600" height="400"></canvas>`,
    `const pad = document.getElementById("pad");const ink = pad.getContext("2d");let isDown = false;window.strokes = 0;
pad.addEventListener("pointerdown", (e) => { isDown = true; ink.beginPath(); ink.moveTo(e.offsetX, e.offsetY); });
pad.addEventListener("pointermove", (e) => { if (!isDown || location.hash === "#dry") return; ink.lineTo(e.offsetX, e.offsetY); ink.stroke(); });
pad.addEventListener("pointerup", () => { isDown = false; });
pad.addEventListener("dblclick", (e) => { ink.fillRect(e.offsetX, e.offsetY, 20, 20); });`,
  ),
  "/clicks": page(
    `<div id="spot" style="width:200px;height:60px;background:#fdd">Right here</div><ul id="menu" hidden><li>Rename</li></ul>
<div id="alerting" oncontextmenu="alert('You selected a context menu')" style="width:200px;height:40px;background:#ddf">Alerting</div>
<p id="cell">Budget</p><p id="plain">Nothing listens here</p>
<div id="rows"><button>One</button><button>Two</button><button>Three</button></div><button id="off" disabled>Off</button>
<p id="keys"></p><a id="link" href="/clicks?tab">A link</a>
<input id="field" value="hello world"><p id="log"></p>`,
    `const $ = (id) => document.getElementById(id);
$("spot").addEventListener("contextmenu", (e) => { e.preventDefault(); $("menu").hidden = false; });
$("cell").addEventListener("dblclick", () => { $("cell").innerHTML = "<input value=Budget aria-label=Cell>"; });
let last = 0;const rows = [...$("rows").children];
rows.forEach((row, i) => row.addEventListener("click", (e) => {
  rows.forEach((other, j) => other.setAttribute("aria-pressed", e.shiftKey ? j >= Math.min(last, i) && j <= Math.max(last, i) : (e.metaKey && other.getAttribute("aria-pressed") === "true") || j === i));
  if (!e.shiftKey) last = i; }));
addEventListener("keydown", (e) => { $("keys").textContent += e.key + " "; });`,
  ),
  "/lists": page(
    `<select id="many" multiple aria-label="Toppings"><option>Ham</option><option value="c">Cheese</option><option>Olives</option><option disabled>Truffle</option></select>
<select id="one" aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select>
<div id="wide" style="width:300px;height:80px;overflow:auto"><div style="width:2000px;height:900px;background:linear-gradient(90deg,#eee,#333)"></div></div>
<div id="map" style="width:300px;height:100px;background:#cfc">1</div><div style="height:2000px"></div>`,
    `document.getElementById("map").addEventListener("wheel", (e) => { e.preventDefault(); e.currentTarget.textContent = String(1 + Math.sign(-e.deltaY)); }, { passive: false });`,
  ),
  "/frame": page(
    `<p>Outside</p><iframe src="/carried" style="width:700px;height:300px;margin:30px;border:5px solid"></iframe>`,
  ),
};

export function servePointerPages() {
  let [loads, posts] = [0, 0];
  let otherOrigin = "";
  const html = { "content-type": "text/html; charset=utf-8" };
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    // On every address, for `localhost` may be either of two.
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/move") return Response.json({ error: "no" }, { status: 409 });
      if (pathname === "/slow.png") {
        await Bun.sleep(4_000);
        return new Response("", { status: 404 });
      }
      if (pathname === "/count")
        return new Response(page(`<p id="n">load ${++loads}</p>`), { headers: html });
      if (pathname === "/order") {
        if (request.method === "POST") posts++;
        const form = `<form method="post"><button>Pay</button></form><p id="paid">paid ${posts}</p>`;
        return new Response(page(form), { headers: html });
      }
      const framed = `<iframe src="${otherOrigin}/slider" style="width:700px;height:300px;margin:30px"></iframe>`;
      const body = pathname === "/other-site" ? page(framed) : POINTER_PAGES[pathname];
      return body ? new Response(body, { headers: html }) : new Response("", { status: 404 });
    },
  });
  // The same server by another name is another site.
  otherOrigin = `http://localhost:${server.port}`;
  const stop = () => server.stop(true);
  return { origin: `http://127.0.0.1:${server.port}`, otherOrigin, posts: () => posts, stop };
}
