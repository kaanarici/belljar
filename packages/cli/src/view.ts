// SPDX-License-Identifier: Apache-2.0
// `belljar view`: a timeline as one HTML file that needs nothing else. All text from the file is escaped.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type Command, option } from "./command.ts";
import { parseTimeline, type Timeline, type TimelineEvent } from "./timeline.ts";
import { viewSource } from "./trace-command.ts";

const MAX_DETAIL_CHARS = 200_000;
const MAX_HOSTS = 6;

const CSS = `
:root{--bg:#fbfbfa;--panel:#fff;--fg:#1c1c1e;--muted:#6b6b70;--line:#e6e6e3;--ok:#1f8a4c;--bad:#c2372f;--acc:#3a5ccc;--chip:#f1f1ef}
@media (prefers-color-scheme:dark){:root{--bg:#121214;--panel:#1a1a1d;--fg:#ececef;--muted:#9a9aa2;--line:#2a2a2f;--ok:#4cc47f;--bad:#ef6b62;--acc:#8ea6ff;--chip:#232327}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:1040px;margin:0 auto;padding:28px 20px 64px}h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--muted);font-size:12px;margin-bottom:18px;word-break:break-all}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:18px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.card b{display:block;font-size:18px;font-variant-numeric:tabular-nums}.card span{color:var(--muted);font-size:12px}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:14px}
.bar button{border:1px solid var(--line);background:var(--panel);color:var(--fg);border-radius:999px;padding:4px 12px;cursor:pointer;font:inherit;font-size:12px}
.bar button[aria-pressed=false]{opacity:.45}
.bar input{flex:1;min-width:180px;border:1px solid var(--line);background:var(--panel);color:var(--fg);border-radius:8px;padding:6px 10px;font:inherit}
ol{list-style:none;margin:0;padding:0;border-left:2px solid var(--line)}
li.ev{position:relative;margin:0 0 8px 14px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px 12px}
li.ev::before{content:"";position:absolute;left:-21px;top:14px;width:10px;height:10px;border-radius:50%;background:var(--muted)}
li.ok::before{background:var(--ok)}li.bad::before{background:var(--bad)}li.bad{border-color:color-mix(in srgb,var(--bad) 45%,var(--line))}
.row{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.t:empty{display:none}.t{color:var(--muted);font-variant-numeric:tabular-nums;font-size:12px;min-width:64px}
.k{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);background:var(--chip);border-radius:4px;padding:1px 6px}
.op{font-weight:600}.tg{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.st{font-size:12px;border-radius:4px;padding:1px 6px;background:var(--chip)}.ok .st{color:var(--ok)}.bad .st{color:var(--bad)}
.d{color:var(--muted);font-size:12px;margin-left:auto;font-variant-numeric:tabular-nums}
.u{color:var(--acc);font-size:12px;word-break:break-all;margin-top:2px}
details{margin-top:6px}summary{cursor:pointer;color:var(--muted);font-size:12px}
pre{white-space:pre-wrap;word-break:break-word;max-height:420px;overflow:auto;background:var(--chip);border-radius:8px;padding:8px;font-size:12px;margin:6px 0 0}
img{max-width:100%;border:1px solid var(--line);border-radius:8px;margin-top:6px}
.hosts{color:var(--muted);font-size:12px;margin:-8px 0 16px}
.hidden{display:none}
.card,.row{overflow-wrap:anywhere;min-width:0}
li.ev:focus{outline:2px solid var(--acc);outline-offset:2px}
li[data-kind=goal]{background:var(--chip);margin-top:18px}
.description{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;margin-top:6px;max-height:260px;overflow:auto}
.strip{display:flex;overflow-x:auto;gap:10px;padding:4px 0}
figure{flex:0 0 168px;margin:0;background:var(--chip);padding:6px;border-radius:8px}
figure img{display:block;margin:0;width:100%;aspect-ratio:16/10;object-fit:contain;background:var(--panel)}
figcaption,.hint{font-size:12px;color:var(--muted)}
figcaption{margin-top:4px}
#failures[aria-pressed=true]{color:var(--bad);border-color:currentColor}
#failures[aria-pressed=false]{opacity:1}
`;

const SCRIPT = `
(() => {
  const off = new Set();
  const q = document.getElementById("q");
  const failures = document.getElementById("failures");
  const items = Array.from(document.querySelectorAll("li.ev"));
  function apply() {
    const query = q.value.trim().toLowerCase();
    const failedOnly = failures.getAttribute("aria-pressed") === "true";
    for (const li of items) {
      const hide = off.has(li.dataset.kind) || (failedOnly && !li.classList.contains("bad"))
        || !li.textContent.toLowerCase().includes(query);
      li.classList.toggle("hidden", hide);
    }
    document.getElementById("empty").hidden = items.some(li => !li.classList.contains("hidden"));
  }
  for (const b of document.querySelectorAll("button[data-kind]")) {
    b.addEventListener("click", () => {
      const k = b.dataset.kind;
      if (off.has(k)) off.delete(k); else off.add(k);
      b.setAttribute("aria-pressed", String(!off.has(k)));
      apply();
    });
  }
  failures.addEventListener("click", () => {
    failures.setAttribute("aria-pressed", String(failures.getAttribute("aria-pressed") !== "true"));
    apply();
  });
  q.addEventListener("input", apply);
  document.addEventListener("keydown", event => {
    if (event.target === q || event.ctrlKey || event.metaKey || event.altKey || !["j","k"].includes(event.key)) return;
    const visible = items.filter(li => !li.classList.contains("hidden"));
    if (!visible.length) return;
    event.preventDefault();
    const current = visible.indexOf(document.activeElement?.closest("li.ev"));
    const next = event.key === "j" ? current + 1 : current < 0 ? visible.length - 1 : current - 1;
    const item = visible[Math.max(0, Math.min(next, visible.length - 1))];
    item.focus({preventScroll:true});
    item.scrollIntoView({block:"center"});
  });
})();
`;

const hash = (text: string) => createHash("sha256").update(text).digest("base64");

const ENTITIES: Readonly<Record<string, string>> = {
  "\u2014": "-",
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const safe = (raw: unknown) => String(raw).replace(/[\u2014&<>"']/g, (char) => ENTITIES[char] ?? "");
/** An element around text that may come from a page; nothing without text. */
const el = (tag: string, name: string, text?: string | number) =>
  text ? `<${tag} class="${name}">${safe(text)}</${tag}>` : "";

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return kib < 1024 ? `${kib.toFixed(1)} KiB` : `${(kib / 1024).toFixed(2)} MiB`;
}

function detailOf({ kind, ok, detail }: TimelineEvent): string {
  const text = detail?.slice(0, MAX_DETAIL_CHARS);
  if (!text) return "";
  if (kind === "tab" || kind === "goal" || kind === "judge") return el("div", "description", text);
  const isClosed = kind === "snapshot" || (kind === "action" && ok);
  const label = kind === "snapshot" ? "accessibility tree" : "detail";
  return `<details${isClosed ? "" : " open"}><summary>${label}</summary><pre>${safe(text)}</pre></details>`;
}

function rowOf(event: TimelineEvent, startMs: number): string {
  const { kind, ok, atMs, durationMs, bytes, frames = [], screenshot } = event;
  const since = atMs === undefined ? "" : `+${((atMs - startMs) / 1000).toFixed(3)}s`;
  const extras = [
    durationMs === undefined ? "" : `${Math.round(durationMs)} ms`,
    bytes === undefined ? "" : sizeOf(bytes),
  ];
  const strip = frames.map(({ label, image }) => {
    const preview = image ? `<img loading="lazy" alt="" src="${safe(image)}">` : "Preview unavailable";
    return `<figure>${preview}<figcaption>${safe(label)}</figcaption></figure>`;
  });
  const state = ok === undefined ? "" : ok ? " ok" : " bad";
  return [
    `<li tabindex="-1" class="ev${state}" data-kind="${kind}"><div class="row">`,
    `<span class="t">${since}</span>`,
    el("span", "k", kind) + el("span", "op", event.label),
    el("span", "tg", event.target) + el("span", "st", event.status),
    el("span", "d", extras.filter(Boolean).join(" · ")),
    `</div>${el("div", "u", event.url)}${detailOf(event)}`,
    strip.length ? `<div class="strip">${strip.join("")}</div>` : "",
    screenshot
      ? `<details open><summary>screenshot</summary><img alt="screenshot" src="${safe(screenshot)}"></details>`
      : "",
    "</li>",
  ].join("");
}

export function renderTimeline({ title, source, meta, events, cards }: Timeline): string {
  const times = events.flatMap(({ atMs }) => atMs ?? []);
  const [start = 0, end = 0] = [times[0], times.at(-1)];
  const requests = events.filter(({ kind }) => kind === "http");
  const actions = events.filter(({ kind }) => kind === "action" || kind === "navigate");
  const failed = (some: readonly TimelineEvent[]) => some.filter(({ ok }) => ok === false).length;
  const lostJudges = failed(events.filter(({ kind }) => kind === "judge"));
  const byHost = Map.groupBy(requests, ({ url = "" }) => URL.parse(url)?.host ?? "(unknown)");
  const hosts = [...byHost].sort(([, a], [, b]) => b.length - a.length).slice(0, MAX_HOSTS);
  const received = requests.reduce((sum, { bytes = 0 }) => sum + bytes, 0);
  const all = [...cards];
  if (actions.length)
    all.push([
      `${actions.length}`,
      `${actions.length === 1 ? "step" : "steps"} (${failed(actions)} failed or refused)`,
    ]);
  if (lostJudges) all.push([`${lostJudges}`, `failed judge check${lostJudges === 1 ? "" : "s"}`]);
  if (times.length) all.push([`${((end - start) / 1000).toFixed(2)} s`, "span"]);
  if (requests.length)
    all.push([`${requests.length}`, `requests (${failed(requests)} failed)`], [sizeOf(received), "received"]);
  const facts = [`source: ${source}`, ...meta.map(([name, value]) => `${name}: ${value}`)];
  const kinds = [...new Set(events.map(({ kind }) => kind))];
  const policy = `default-src 'none'; img-src data:; style-src 'sha256-${hash(CSS)}'; script-src 'sha256-${hash(SCRIPT)}'; base-uri 'none'; form-action 'none'`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>${safe(title)}</title><style>${CSS}</style></head>
<body><main>
<h1>${safe(title)}</h1>
${el("div", "sub", facts.join("  ·  "))}
<div class="cards">
${all.map(([value, label]) => `<div class="card"><b>${safe(value)}</b><span>${safe(label)}</span></div>`).join("\n")}
</div>
${el("div", "hosts", hosts.map(([host, some]) => `${host} (${some.length})`).join(", "))}
<div class="bar">${kinds.map((kind) => `<button type="button" data-kind="${kind}" aria-pressed="true">${kind}</button>`).join("")}<button type="button" id="failures" aria-pressed="false">Failures only</button><input aria-label="Filter timeline" id="q" type="search" placeholder="Filter by text, URL, or target"><span class="hint">j next · k previous</span></div>
<p id="empty" hidden>No matching events</p>
<ol>
${events.map((event) => rowOf(event, start)).join("\n")}
</ol>
</main><script>${SCRIPT}</script></body></html>
`;
}

export const VIEW: Command = {
  usage: "view <trace.belljartrace|receipts.json|leaseHandle[:traceId]> [options]",
  summary:
    "Render a .belljartrace NDJSON file, receipts JSON export, or verified remote lease trace as a self-contained HTML timeline.",
  takes: [1, 1],
  options: {
    out: option("<path>", "Write HTML here (default: a temp .html file)"),
    endpoint: option("<url>", "Remote daemon or router URL (or BELLJAR_ENDPOINT)"),
    "api-key-file": option("<path>", "API key file for --endpoint (or BELLJAR_API_KEY_FILE)"),
  },
  async run([target = ""], flags) {
    const { text, label } = await viewSource(target, flags);
    const html = renderTimeline(parseTimeline(text, label));
    const name =
      basename(label)
        .replace(/[^\w.-]+/g, "_")
        .slice(-120) || "trace";
    const out = flags.text("out") ?? join(mkdtempSync(join(tmpdir(), "belljar-view-")), `${name}.html`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, html, { mode: 0o600 });
    return { text: out };
  },
};
