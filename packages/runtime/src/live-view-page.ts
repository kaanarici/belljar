// SPDX-License-Identifier: Apache-2.0
/**
 * Self-contained viewer: reads the token from the URL fragment (never sent to servers), streams
 * `<page>/stream` frames, and forwards pointer/keyboard input to `<page>/input` when the stream's
 * `live-view-mode` header says `interactive` (the server enforces the mode either way).
 */
export function renderLiveViewPage(nonce: string, returnLabel = "Return control"): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live view</title>
<style nonce="${nonce}">html,body{margin:0;height:100%;background:#111;color:#ccc;font:13px system-ui,sans-serif}body{display:flex;flex-direction:column;overflow:hidden}#bar{display:none;align-items:center;gap:6px;padding:6px 10px;background:#1a1a1a;border-bottom:1px solid #2b2b2b;flex-shrink:0}body[data-mode=interactive][data-controls=on] #bar{display:flex}#bar button{background:#262626;color:#e5e5e5;border:1px solid #3a3a3a;border-radius:5px;padding:3px 9px;font:12px system-ui,sans-serif;cursor:pointer}#bar button:hover{background:#333}#bar .sp{flex:1}#stage{flex:1;min-height:0;display:grid;place-items:center;position:relative}img{display:block;max-width:100%;max-height:100%;outline:none}body[data-mode=interactive] img{cursor:pointer}#s{position:fixed;top:8px;left:8px;font-size:12px;color:#aaa}body[data-mode=interactive][data-controls=on] #s{position:static;margin-left:6px}</style></head>
<body data-controls="on"><div id="bar"><button id="bk" type="button" title="Back">&#8592;</button><button id="fw" type="button" title="Forward">&#8594;</button><button id="rl" type="button" title="Reload">&#8635;</button><span class="sp"></span><span id="s" role="status">Connecting…</span><button id="rt" type="button">${returnLabel}</button></div><div id="stage"><img id="v" alt="Live browser view" tabindex="0"></div>
<script nonce="${nonce}">
const token = new URLSearchParams(location.hash.slice(1)).get("token") || "";
const q = new URLSearchParams(location.search);
if (q.get("controls") === "0") document.body.dataset.controls = "off";
history.replaceState(null, "", location.pathname + location.search);
const base = location.pathname.replace(/\\/$/, ""), img = document.getElementById("v"), st = document.getElementById("s");
const auth = { authorization: "Bearer " + token };
let mode = "watch", w = 1, h = 1;
// The number tells the server when a browser sent a request a second time, as it does when its connection breaks.
const visit = crypto.getRandomValues(new Uint32Array(2)).join("-");
let sent = 0;
const post = (path, body) => fetch(base + path, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ ...body, once: visit + " " + ++sent }), signal: AbortSignal.timeout(15000) }).catch(() => undefined);
// One request at a time: sent side by side, a letter could overtake the one before it, and Return the last one.
const queue = [], cap = (d) => Math.max(-10000, Math.min(10000, d));
// Something they did may not have arrived. It stays said, and the next press of Return only asks them to look.
let sending, lost = "";
const drain = async () => {
  for (let e; (e = queue.shift()); ) {
    const res = await post("/input", e);
    if (!res || res.status >= 500) { lost = "unseen"; queue.length = 0; st.textContent = "Some input may not have arrived. Check the page"; }
    else if (res.status === 409) st.textContent = "Not accepted: someone else has control";
    else if (res.ok && !lost) st.textContent = "Interactive";
  }
  sending = undefined;
};
const send = (e) => {
  if (mode !== "interactive" || returning) return;
  const last = queue.at(-1);
  if (e.type === "type" && last?.type === "type" && last.text.length + e.text.length <= 4096) last.text += e.text;
  else if (e.type === "scroll" && last?.type === "scroll") Object.assign(last, e, { deltaX: cap(last.deltaX + e.deltaX), deltaY: cap(last.deltaY + e.deltaY) });
  else queue.push(e);
  sending ??= drain();
};
const at = (ev) => { const r = img.getBoundingClientRect(); return { x: Math.round((ev.clientX - r.left) * w / r.width), y: Math.round((ev.clientY - r.top) * h / r.height) }; };
document.getElementById("bk").addEventListener("click", () => send({ type: "navigate", action: "back" }));
document.getElementById("fw").addEventListener("click", () => send({ type: "navigate", action: "forward" }));
document.getElementById("rl").addEventListener("click", () => send({ type: "navigate", action: "reload" }));
let done = false, returning = false;
document.getElementById("rt").addEventListener("click", async () => {
  if (returning) return;
  returning = true;
  await sending;
  if (lost === "unseen") { lost = "seen"; returning = false; st.textContent += ", then press again"; return; }
  const res = await post("/return", {});
  const said = await res?.text();
  if (!res?.ok) { returning = false; st.textContent = said?.includes("last_input_in_flight") ? "Your last input is still on its way to the page. Press again in a moment" : "Could not return control"; return; }
  done = true; mode = "watch"; document.body.dataset.mode = "watch"; document.body.dataset.controls = "off"; document.getElementById("stage").replaceChildren(st);
  st.textContent = "Control returned. You can close this page.";
});
img.addEventListener("click", (ev) => { img.focus(); send({ type: "click", ...at(ev) }); });
img.addEventListener("wheel", (ev) => { if (mode !== "interactive") return; ev.preventDefault(); send({ type: "scroll", ...at(ev), deltaX: ev.deltaX, deltaY: ev.deltaY }); }, { passive: false });
addEventListener("paste", (ev) => { if (mode !== "interactive") return; const t = ev.clipboardData?.getData("text/plain"); if (t && t.length <= 4096) { ev.preventDefault(); send({ type: "type", text: t }); } });
addEventListener("message", (ev) => { if (mode !== "interactive" || ev.source !== parent || ev.source === window || ev.origin !== location.origin || !ev.data || ev.data.type !== "belljar:paste") return; const t = ev.data.text; if (typeof t === "string" && t.length > 0 && t.length <= 4096) send({ type: "type", text: t }); });
addEventListener("keydown", (ev) => { if (mode !== "interactive" || ev.metaKey || ev.ctrlKey) return; ev.preventDefault(); send(ev.key.length === 1 ? { type: "type", text: ev.key } : { type: "key", key: ev.key }); });
(async () => {
  const res = await fetch(base + "/stream", { headers: auth, cache: "no-store" });
  if (!res.ok || !res.body) { st.textContent = "Live view unavailable (" + res.status + ")"; return; }
  mode = res.headers.get("live-view-mode") === "interactive" ? "interactive" : "watch";
  document.body.dataset.mode = mode;
  if (mode === "watch" || document.body.dataset.controls === "off") document.getElementById("stage").appendChild(st);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    for (let i = buf.indexOf("\\n\\n"); i >= 0; i = buf.indexOf("\\n\\n")) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
      if (!data) continue;
      const msg = JSON.parse(data);
      if (ev === "frame") { w = msg.width; h = msg.height; img.src = "data:image/jpeg;base64," + msg.data; if (!done && !lost && !st.textContent.startsWith("Not accepted")) st.textContent = mode === "interactive" ? "Interactive" : ""; }
    }
  }
  if (!done) st.textContent = "Live view ended";
})().catch(() => { if (!done) st.textContent = "Live view disconnected"; });
</script></body></html>`;
}
