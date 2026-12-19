// SPDX-License-Identifier: Apache-2.0

export interface ExtractedHtmlDocument {
  readonly title?: string;
  readonly markdown: string;
  readonly text: string;
}

type ElNode = { kind: "el"; tag: string; attrs: Record<string, string>; children: HtmlNode[] };
type HtmlNode = { kind: "text"; value: string } | ElNode;

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.fromEntries(
  "amp=&|lt=<|gt=>|quot=\"|apos='|nbsp= |copy=\u00a9|reg=\u00ae|trade=\u2122|hellip=...|ndash=-|bull=*|middot=\u00b7|laquo=\u00ab|raquo=\u00bb"
    .split("|")
    .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as const),
);
const setOf = (s: string) => new Set(s.split(" "));
const VOID_TAGS = setOf("area base br col embed hr img input link meta param source track wbr");
const SKIP_TAGS = setOf("script style noscript template");
const BLOCK_TAGS = setOf(
  "address article aside div dl dt dd fieldset figcaption figure footer form header main nav p section",
);
const AUTO_CLOSE: Record<string, string> = { li: "li", p: "p", td: "td,th", th: "td,th", tr: "tr,td,th" };
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Single-pass HTML entity decoder (never double-decodes `&amp;lt;`). */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,12}));/g, (raw, hex, dec, named) => {
    if (hex || dec) {
      const cp = Number.parseInt(hex ?? dec, hex ? 16 : 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
        ? String.fromCodePoint(cp)
        : raw;
    }
    return NAMED_ENTITIES[String(named).toLowerCase()] ?? raw;
  });
}

const parseAttrs = (raw: string): Record<string, string> =>
  Object.fromEntries(
    [...raw.matchAll(ATTR_RE)].map((m) => [
      (m[1] ?? "").toLowerCase(),
      decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? ""),
    ]),
  );

function findTagClose(html: string, start: number): number {
  for (let i = start, q = ""; i < html.length; i++) {
    const ch = html[i] ?? "";
    if (q) q = ch === q ? "" : q;
    else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

function skipRawElement(html: string, from: number, tag: string): number {
  const re = tag === "template" ? /<(\/?)template(?:\s[^>]*)?>/gi : new RegExp(`<\\/${tag}\\s*>`, "gi");
  re.lastIndex = from;
  for (let depth = 1, m = re.exec(html); m; m = re.exec(html)) {
    depth += tag === "template" ? (m[1] === "/" ? -1 : 1) : -1;
    if (depth === 0) return m.index + m[0].length;
  }
  return html.length;
}

function parseHtmlTree(html: string): ElNode {
  const root: ElNode = { kind: "el", tag: "document", attrs: {}, children: [] };
  const stack: ElNode[] = [root];
  const top = () => stack[stack.length - 1] ?? root;
  const pushText = (value: string) => top().children.push({ kind: "text", value });
  for (let i = 0; i < html.length; ) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith("<!--", lt) || html[lt + 1] === "!" || html[lt + 1] === "?") {
      const marker = html.startsWith("<!--", lt) ? "-->" : ">";
      const end = html.indexOf(marker, lt + 2);
      i = end === -1 ? html.length : end + marker.length;
      continue;
    }
    const gt = findTagClose(html, lt + 1);
    if (gt === -1) {
      pushText(html.slice(lt));
      break;
    }
    const inner = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inner) continue;
    if (inner.startsWith("/")) {
      const closeTag = inner.slice(1).trim().toLowerCase().split(/\s/, 1)[0] ?? "";
      const hit = stack.findLastIndex((n, idx) => idx >= 1 && n.tag === closeTag);
      if (hit >= 1) stack.length = hit;
      continue;
    }
    const self = inner.endsWith("/");
    const m = /^([a-zA-Z][a-zA-Z0-9:-]*)(?:\s+([\s\S]*))?$/.exec(self ? inner.slice(0, -1).trim() : inner);
    if (!m) continue;
    const tag = (m[1] ?? "").toLowerCase();
    if (SKIP_TAGS.has(tag)) {
      if (!self) i = skipRawElement(html, i, tag);
      continue;
    }
    if (stack.length > 1 && AUTO_CLOSE[tag]?.split(",").includes(top().tag)) stack.pop();
    const el: ElNode = { kind: "el", tag, attrs: m[2] ? parseAttrs(m[2]) : {}, children: [] };
    top().children.push(el);
    if (!self && !VOID_TAGS.has(tag) && stack.length < 64) stack.push(el);
  }
  return root;
}

const rawText = (n: HtmlNode): string =>
  n.kind === "text" ? decodeHtmlEntities(n.value) : n.tag === "br" ? "\n" : n.children.map(rawText).join("");
const findTitle = (n: HtmlNode): string | undefined =>
  n.kind === "text"
    ? undefined
    : n.tag === "title"
      ? rawText(n).replace(/\s+/g, " ").trim() || undefined
      : n.children.reduce<string | undefined>((acc, c) => acc ?? findTitle(c), undefined);
const maxTicks = (s: string, floor: number): number =>
  Math.max(floor, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
const collectTrs = (cur: HtmlNode): ElNode[] =>
  cur.kind !== "el" ? [] : cur.tag === "tr" ? [cur] : cur.children.flatMap(collectTrs);

function renderTable(node: ElNode, plain: boolean): string {
  const rows = collectTrs(node)
    .map((tr) =>
      tr.children
        .filter((c): c is ElNode => c.kind === "el" && (c.tag === "th" || c.tag === "td"))
        .map((c) => {
          const t = renderKids(c, plain, 0).replace(/\s+/g, " ").trim();
          return plain ? t : t.replace(/\|/g, "\\|");
        }),
    )
    .filter((r) => r.length > 0);
  if (rows.length === 0) return "";
  if (plain) return `\n\n${rows.map((r) => r.join(" | ")).join("\n")}\n\n`;
  const cols = Math.max(...rows.map((r) => r.length));
  const row = (r: readonly string[]) =>
    `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`;
  const sep = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
  return `\n\n${[row(rows[0] ?? []), sep, ...rows.slice(1).map(row)].join("\n")}\n\n`;
}

function renderList(node: ElNode, plain: boolean, depth: number): string {
  const [ordered, startRaw] = [node.tag === "ol", Number.parseInt(node.attrs.start ?? "1", 10)];
  let idx = Number.isInteger(startRaw) && startRaw > 0 ? startRaw : 1;
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  for (const child of node.children) {
    if (child.kind !== "el" || child.tag !== "li") continue;
    const rendered = normalizeWs(renderKids(child, plain, depth + 1));
    if (!rendered) continue;
    const [first, ...rest] = rendered.split("\n");
    lines.push(`${indent}${ordered ? `${idx++}. ` : "- "}${first ?? ""}`);
    for (const line of rest) lines.push(line ? (line.startsWith(indent) ? line : `${indent}  ${line}`) : "");
  }
  return depth === 0 ? `\n\n${lines.join("\n")}\n\n` : `\n${lines.join("\n")}`;
}

function renderNode(node: HtmlNode, plain: boolean, depth: number): string {
  if (node.kind === "text") return decodeHtmlEntities(node.value).replace(/[ \t\r\n]+/g, " ");
  const { tag, attrs } = node;
  if (tag === "head" || tag === "title") return "";
  if (tag === "br" || tag === "hr") return tag === "br" ? "\n" : "\n\n---\n\n";
  if (tag === "table") return renderTable(node, plain);
  if (tag === "ul" || tag === "ol") return renderList(node, plain, depth);
  if (tag === "pre") {
    const code = node.children.find((c): c is ElNode => c.kind === "el" && c.tag === "code");
    const body = rawText(code ?? node)
      .replace(/\r\n/g, "\n")
      .replace(/^\n+|\n+$/g, "");
    const cls = code?.attrs.class ?? attrs.class ?? "";
    const lang = /(?:language|lang)-([a-zA-Z0-9_+-]+)/.exec(cls)?.[1] ?? "";
    const fence = "`".repeat(maxTicks(body, 2) + 1);
    return plain ? `\n\n${body}\n\n` : `\n\n${fence}${lang}\n${body}\n${fence}\n\n`;
  }
  if (/^h[1-6]$/.test(tag)) {
    const t = renderKids(node, plain, depth).replace(/\s+/g, " ").trim();
    return t ? `\n\n${plain ? t : `${"#".repeat(Number(tag[1]))} ${t}`}\n\n` : "";
  }
  if (tag === "blockquote") {
    const inner = normalizeWs(renderKids(node, plain, depth));
    if (!inner) return "";
    return `\n\n${plain ? inner : inner.replace(/^(.+)$/gm, "> $1").replace(/^$/gm, ">")}\n\n`;
  }
  if (tag === "a" || tag === "img") {
    const label =
      tag === "img" ? (attrs.alt ?? "").trim() : renderKids(node, plain, depth).replace(/\s+/g, " ").trim();
    const href = (attrs[tag === "img" ? "src" : "href"] ?? "").trim();
    if (plain) return tag === "img" ? label : label || href;
    return tag === "img"
      ? label && href
        ? `![${label}](${href})`
        : label
      : href
        ? `[${label || href}](${href})`
        : label;
  }
  if (tag === "code") {
    const c = rawText(node).replace(/\r?\n/g, " ").trim();
    if (!c || plain) return c;
    const [f, pad] = ["`".repeat(maxTicks(c, 0) + 1), c.startsWith("`") || c.endsWith("`") ? " " : ""];
    return `${f}${pad}${c}${pad}${f}`;
  }
  if (tag === "strong" || tag === "b" || tag === "em" || tag === "i") {
    const inner = renderKids(node, plain, depth).trim();
    const mark = tag === "strong" || tag === "b" ? "**" : "*";
    return inner ? (plain ? inner : `${mark}${inner}${mark}`) : "";
  }
  const inner = renderKids(node, plain, depth);
  return BLOCK_TAGS.has(tag) ? `\n\n${inner}\n\n` : inner;
}

const renderKids = (node: ElNode, plain: boolean, depth: number): string =>
  node.children.map((c) => renderNode(c, plain, depth)).join("");

function normalizeWs(raw: string): string {
  const out: string[] = [];
  let [inFence, blanks] = [false, 0];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (/^`{3,}/.test(line.trimStart())) {
      [inFence, blanks] = [!inFence, 0];
      out.push(line.trimEnd());
    } else if (inFence) out.push(line);
    else {
      const trimmed = /^\s*(?:[-*]|\d+\.|>|\|)/.test(line) ? line.replace(/[ \t]+$/g, "") : line.trim();
      if (!trimmed && ++blanks <= 1 && out.length > 0) out.push("");
      else if (trimmed) [blanks, out[out.length]] = [0, trimmed];
    }
  }
  while (out.at(-1) === "") out.pop();
  return out.join("\n");
}

export function extractHtmlDocument(html: string): ExtractedHtmlDocument {
  const tree = parseHtmlTree(html);
  const title = findTitle(tree);
  const [markdown, text] = [normalizeWs(renderNode(tree, false, 0)), normalizeWs(renderNode(tree, true, 0))];
  return { ...(title ? { title } : {}), markdown, text };
}
export const htmlToMarkdown = (html: string): string => extractHtmlDocument(html).markdown;
export const htmlToText = (html: string): string => extractHtmlDocument(html).text;
