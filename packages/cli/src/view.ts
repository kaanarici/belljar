// SPDX-License-Identifier: Apache-2.0
/**
 * `belljar view`: renders a `.belljartrace` NDJSON file, a flight trace, a task, CLI agent transcript, recording, semantic, retirement, or batch
 * receipt export as one self-contained HTML timeline. No external assets; every page value is escaped.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isPlainObject } from "@belljar/contracts";
import {
  collectArtifact,
  num,
  type Rec,
  str,
  type Timeline,
  type TimelineEvent,
  type TimelineKind,
} from "./view-parse.ts";

export type { Timeline, TimelineEvent, TimelineKind } from "./view-parse.ts";

const MAX_SCREENSHOT_CHARS = 12 * 1024 * 1024;
const MAX_DETAIL_CHARS = 200_000;

function screenshotUri(rec: Rec): string | undefined {
  for (const key of ["screenshot", "screenshotBase64", "screenshotPng"]) {
    const raw = str(rec[key]);
    if (!raw || raw.length > MAX_SCREENSHOT_CHARS) continue;
    const m = raw.match(/^data:image\/(png|jpeg|webp);base64,(.*)$/s);
    const mime = m ? m[1] : "png";
    const b64 = (m ? (m[2] ?? "") : raw).replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return `data:image/${mime};base64,${b64}`;
  }
  return undefined;
}

function targetText(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (!isPlainObject(v)) return undefined;
  if (typeof v.ref === "string") return v.ref;
  if (typeof v.x === "number" && typeof v.y === "number") return `(${v.x}, ${v.y})`;
  const role = str(v.role);
  const name = str(v.name);
  return role || name ? `${role ?? "*"}${name ? ` "${name}"` : ""}` : undefined;
}

/** Maps one legacy record to a timeline event (or null for headers and footers). */
function toEvent(rec: Rec): TimelineEvent | null {
  const shot = screenshotUri(rec);
  const withShot = (e: TimelineEvent): TimelineEvent => (shot ? { ...e, screenshot: shot } : e);
  const at = num(rec.timestampMs) ?? num(rec.startedAtMs) ?? num(rec.atMs);
  const base = (kind: TimelineKind, label: string): TimelineEvent =>
    withShot({ kind, label, ...(at !== undefined ? { atMs: at } : {}) });

  switch (rec.kind) {
    case "header":
    case "signature":
      return null;
    case "navigate":
      return {
        ...base("navigate", "navigate"),
        url: str(rec.finalUrl) ?? str(rec.url) ?? "",
        ...(num(rec.status) !== undefined
          ? { status: String(rec.status), ok: (rec.status as number) < 400 }
          : {}),
      };
    case "snapshot":
      return {
        ...base("snapshot", `snapshot #${num(rec.snapshotId) ?? "?"}`),
        url: str(rec.url) ?? "",
        ...(num(rec.estimatedTokens) !== undefined ? { status: `~${rec.estimatedTokens} tokens` } : {}),
        ...(str(rec.tree) ? { detail: str(rec.tree) } : {}),
      };
    case "action": {
      const step = isPlainObject(rec.step) ? rec.step : {};
      const effect = str(rec.effect);
      const desc = isPlainObject(rec.targetDescriptor) ? targetText(rec.targetDescriptor) : undefined;
      const tgt = targetText(step.target);
      return {
        ...base("action", str(step.op) ?? "action"),
        ...(tgt || desc
          ? { target: [tgt, desc && desc !== tgt ? `(${desc})` : ""].filter(Boolean).join(" ") }
          : {}),
        ...(effect ? { status: effect, ok: effect !== "refused" && effect !== "failed" } : {}),
        url: str(rec.urlAfter) ?? "",
        ...(str(rec.refusalReason) ? { detail: `refused: ${rec.refusalReason}` } : {}),
      };
    }
    case "http":
      return httpEvent(rec, base);
  }
  // Network receipts (flight traces).
  if (typeof rec.requestId === "string" && typeof rec.method === "string") return httpEvent(rec, base);
  // Flight-trace action receipts, step receipts, and act receipts.
  const op = str(rec.op) ?? str(rec.verb);
  if (op) {
    const outcome = str(rec.effect) ?? str(rec.outcome);
    const ok = typeof rec.ok === "boolean" ? rec.ok : outcome === undefined ? undefined : outcome === "ok";
    const detail = [str(rec.error), str(rec.detail), str(rec.refusalReason)].filter(Boolean).join("\n");
    const tgt = targetText(rec.target);
    return {
      ...base(op === "goto" ? "navigate" : "action", op),
      ...(tgt ? { target: tgt } : {}),
      ...(outcome ? { status: outcome } : {}),
      ...(ok !== undefined ? { ok } : {}),
      ...(str(rec.url) ? { url: str(rec.url) } : {}),
      ...(num(rec.durationMs) !== undefined ? { durationMs: rec.durationMs as number } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  return null;
}

function httpEvent(rec: Rec, base: (kind: TimelineKind, label: string) => TimelineEvent): TimelineEvent {
  const status = num(rec.status);
  const blocked = rec.allowed === false;
  return {
    ...base("http", str(rec.method)?.toUpperCase() ?? "GET"),
    url: str(rec.url) ?? "",
    status: blocked
      ? `blocked${str(rec.blockedReason) ? `: ${rec.blockedReason}` : ""}`
      : String(status ?? "pending"),
    ok: !blocked && status !== undefined && status < 400,
    ...(num(rec.durationMs) !== undefined ? { durationMs: rec.durationMs as number } : {}),
    ...(num(rec.bytesReceived) !== undefined ? { bytes: rec.bytesReceived as number } : {}),
    ...(str(rec.contentType) ? { detail: `content-type: ${rec.contentType}` } : {}),
  };
}

function collect(value: unknown, timeline: Timeline): void {
  const { meta, events } = timeline;
  if (Array.isArray(value)) {
    for (const v of value) collect(v, timeline);
    return;
  }
  if (!isPlainObject(value)) return;
  if (collectArtifact(value, timeline)) return;
  if (value.kind === "header") {
    for (const k of ["traceId", "principalId", "startUrl", "format"]) {
      if (str(value[k])) meta.push([k, String(value[k])]);
    }
    return;
  }
  if (isPlainObject(value.trace)) {
    for (const k of ["leaseId", "reason", "outcome"]) if (str(value[k])) meta.push([k, String(value[k])]);
    collect(value.trace, timeline);
    return;
  }
  if (Array.isArray(value.actions) || Array.isArray(value.network)) {
    for (const k of ["leaseId", "principalId", "terminalOutcome"])
      if (str(value[k])) meta.push([k, String(value[k])]);
    collect(value.actions ?? [], timeline);
    collect(value.network ?? [], timeline);
    return;
  }
  if (Array.isArray(value.steps)) {
    for (const k of ["outcome", "url", "title"]) if (str(value[k])) meta.push([k, String(value[k])]);
    collect(value.steps, timeline);
    if (isPlainObject(value.snapshot) && str(value.snapshot.tree))
      collect({ ...value.snapshot, kind: "snapshot" }, timeline);
    return;
  }
  const event = toEvent(value);
  if (event) events.push(event);
}

/** Parses a whole JSON document, or NDJSON when that fails. */
export function parseTimeline(text: string, source: string): Timeline {
  const timeline: Timeline = { title: `Belljar session: ${basename(source)}`, source, meta: [], events: [] };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = text
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l, i) => {
        try {
          return JSON.parse(l) as unknown;
        } catch {
          throw new Error(`${source}: line ${i + 1} is not valid JSON`);
        }
      });
  }
  collect(doc, timeline);
  const { events } = timeline;
  // Records without timestamps keep file order; timed ones sort stably by time.
  if (events.every((e) => e.atMs !== undefined)) events.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
  if (events.length === 0) throw new Error(`${source}: no trace entries, receipts, or steps found`);
  return timeline;
}

const escapeHtml = (raw: string): string =>
  raw
    .replace(/\u2014/g, "-")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

export function networkSummary(events: readonly TimelineEvent[]): {
  total: number;
  failed: number;
  bytes: number;
  hosts: Array<[string, number]>;
} {
  const http = events.filter((e) => e.kind === "http");
  const hosts = new Map<string, number>();
  for (const e of http) {
    const host = URL.parse(e.url ?? "")?.host ?? "(unknown)";
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
  }
  return {
    total: http.length,
    failed: http.filter((e) => e.ok === false).length,
    bytes: http.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
    hosts: [...hosts].sort((a, b) => b[1] - a[1]).slice(0, 6),
  };
}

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

function frameStrip(frames: TimelineEvent["frames"]): string {
  if (!frames?.length) return "";
  return `<div class="strip">${frames
    .map(({ label, image }) => {
      const preview = image
        ? `<img loading="lazy" alt="" src="${escapeHtml(image)}">`
        : "Preview unavailable";
      return `<figure>${preview}<figcaption>${escapeHtml(label)}</figcaption></figure>`;
    })
    .join("")}</div>`;
}

function eventDetail(event: TimelineEvent): string {
  if (!event.detail) return "";
  const text = escapeHtml(event.detail.slice(0, MAX_DETAIL_CHARS));
  if (event.kind === "tab" || event.kind === "goal" || event.kind === "judge") {
    return `<div class="description">${text}</div>`;
  }
  const collapsed = event.kind === "snapshot" || (event.kind === "action" && event.ok);
  const label = event.kind === "snapshot" ? "accessibility tree" : "detail";
  return `<details${collapsed ? "" : " open"}><summary>${label}</summary><pre>${text}</pre></details>`;
}

export function renderTimelineHtml(timeline: Timeline): string {
  const { events } = timeline;
  const first = events.find((e) => e.atMs !== undefined)?.atMs;
  const last = [...events].reverse().find((e) => e.atMs !== undefined)?.atMs;
  const net = networkSummary(events);
  const actions = events.filter((e) => e.kind === "action" || e.kind === "navigate");
  const failed = actions.filter((e) => e.ok === false).length;
  const failedJudges = events.filter((e) => e.kind === "judge" && e.ok === false).length;
  const kinds = [...new Set(events.map((e) => e.kind))];
  const card = (value: string, label: string): string =>
    `<div class="card"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`;

  const rows = events
    .map((e) => {
      const cls = e.ok === undefined ? "" : e.ok ? " ok" : " bad";
      const rel =
        e.atMs !== undefined && first !== undefined ? `+${((e.atMs - first) / 1000).toFixed(3)}s` : "";
      const extras = [
        e.durationMs !== undefined ? `${Math.round(e.durationMs)} ms` : "",
        e.bytes !== undefined ? formatBytes(e.bytes) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return [
        `<li tabindex="-1" class="ev${cls}" data-kind="${escapeHtml(e.kind)}">`,
        `<div class="row"><span class="t">${rel}</span><span class="k">${escapeHtml(e.kind)}</span>`,
        `<span class="op">${escapeHtml(e.label)}</span>`,
        e.target ? `<span class="tg">${escapeHtml(e.target)}</span>` : "",
        e.status ? `<span class="st">${escapeHtml(e.status)}</span>` : "",
        extras ? `<span class="d">${escapeHtml(extras)}</span>` : "",
        "</div>",
        e.url ? `<div class="u">${escapeHtml(e.url)}</div>` : "",
        eventDetail(e),
        frameStrip(e.frames),
        e.screenshot
          ? `<details open><summary>screenshot</summary><img alt="screenshot" src="${escapeHtml(e.screenshot)}"></details>`
          : "",
        "</li>",
      ].join("");
    })
    .join("\n");

  const metaLine = [`source: ${timeline.source}`, ...timeline.meta.map(([k, v]) => `${k}: ${v}`)].join(
    "  ·  ",
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'sha256-${hash(CSS)}'; script-src 'sha256-${hash(SCRIPT)}'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(timeline.title)}</title><style>${CSS}</style></head>
<body><main>
<h1>${escapeHtml(timeline.title)}</h1>
<div class="sub">${escapeHtml(metaLine)}</div>
<div class="cards">
${timeline.cards?.map(([value, label]) => card(value, label)).join("") ?? ""}
${actions.length ? card(String(actions.length), `${actions.length === 1 ? "step" : "steps"} (${failed} failed or refused)`) : ""}
${failedJudges ? card(String(failedJudges), failedJudges === 1 ? "failed judge check" : "failed judge checks") : ""}
${first !== undefined && last !== undefined ? card(`${((last - first) / 1000).toFixed(2)} s`, "span") : ""}
${net.total ? card(String(net.total), `requests (${net.failed} failed)`) + card(formatBytes(net.bytes), "received") : ""}
</div>
${net.hosts.length > 0 ? `<div class="hosts">${escapeHtml(net.hosts.map(([h, n]) => `${h} (${n})`).join(", "))}</div>` : ""}
<div class="bar">${kinds.map((k) => `<button type="button" data-kind="${escapeHtml(k)}" aria-pressed="true">${escapeHtml(k)}</button>`).join("")}<button type="button" id="failures" aria-pressed="false">Failures only</button><input aria-label="Filter timeline" id="q" type="search" placeholder="Filter by text, URL, or target"><span class="hint">j next · k previous</span></div>
<p id="empty" hidden>No matching events</p>
<ol>
${rows}
</ol>
</main><script>${SCRIPT}</script></body></html>
`;
}

/**
 * Renders `text` (labeled `source`), writes the HTML to `outPath` (or into a fresh private temp directory),
 * and returns the written path.
 */
export function writeTimelineHtmlFromText(text: string, source: string, outPath?: string): string {
  const timeline = parseTimeline(text, source);
  const stem =
    basename(source)
      .replace(/[^\w.-]+/g, "_")
      .slice(-120) || "trace";
  const name = `${stem}.html`;
  const target = outPath ?? join(mkdtempSync(join(tmpdir(), "belljar-view-")), name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderTimelineHtml(timeline), { encoding: "utf8", mode: 0o600 });
  return target;
}

/**
 * Reads `inputPath`, writes the HTML to `outPath` (or into a fresh private temp directory, so a shared
 * `/tmp` can't pre-plant the path), and returns the written path.
 */
export function writeTimelineHtml(inputPath: string, outPath?: string): string {
  return writeTimelineHtmlFromText(readFileSync(inputPath, "utf8"), inputPath, outPath);
}
