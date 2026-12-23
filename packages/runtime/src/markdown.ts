// SPDX-License-Identifier: Apache-2.0
// What an HTML page says, with and without Markdown. No browser, so nothing on the page runs.

interface Element {
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: Node[];
}
type Node = string | Element;

const ENTITIES = new Map(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    copy: "\u00a9",
    reg: "\u00ae",
    trade: "\u2122",
    hellip: "...",
    ndash: "-",
    bull: "*",
    middot: "\u00b7",
    laquo: "\u00ab",
    raquo: "\u00bb",
  }),
);
/** Each one once, so that `&amp;lt;` becomes `&lt;`. */
export const decodeHtmlEntities = (text: string): string =>
  text.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z]{2,12}));/g,
    (whole, hex, decimal, name = "") => {
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      const char = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      return ENTITIES.get(name.toLowerCase()) ?? (char.isWellFormed() && char ? char : whole);
    },
  );

const EMPTY = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const HIDDEN = /^(?:script|style|noscript|template)$/;
const BLOCK =
  /^(?:address|article|aside|div|d[ltd]|fieldset|figcaption|figure|footer|form|header|main|nav|p|section)$/;
/** An element that begins ends the one before it, if that is one of these. */
const ENDS = new Map([
  ["li", /^li$/],
  ["p", /^p$/],
  ["td", /^t[dh]$/],
  ["th", /^t[dh]$/],
  ["tr", /^t[rdh]$/],
]);
const MAX_DEPTH = 64;

// A comment, another declaration, a tag with whatever its quotes hold, text, or a tag that never ends.
const PART =
  /<!(?=--)[\s\S]*?(?:-->|$)|<[!?][^>]*>?|<([^"'>]*(?:(?:"[^"]*"|'[^']*')[^"'>]*)*)>|[^<]+|<[\s\S]*/g;
const TAG = /^([a-z][a-z0-9:-]*)(?:\s+([\s\S]*))?$/i;
const ATTRIBUTE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Where an element that nobody sees ends. A template can hold others. */
function endOf(html: string, from: number, tag: string): number {
  const edge = tag === "template" ? /<(\/?)template(?:\s[^>]*)?>/gi : new RegExp(`<(/)${tag}\\s*>`, "gi");
  edge.lastIndex = from;
  let depth = 1;
  for (let found = edge.exec(html); found; found = edge.exec(html)) {
    depth += found[1] ? -1 : 1;
    if (!depth) return edge.lastIndex;
  }
  return html.length;
}

function parse(html: string): Element {
  const root: Element = { tag: "", attrs: new Map(), children: [] };
  const open = [root];
  const part = new RegExp(PART);
  for (let found = part.exec(html); found; found = part.exec(html)) {
    const [whole, inside] = found;
    const parent = open.at(-1) ?? root;
    if (inside === undefined) {
      if (!/^<[!?]/.test(whole)) parent.children.push(decodeHtmlEntities(whole));
      continue;
    }
    const written = inside.trim();
    if (written.startsWith("/")) {
      const [name] = written.slice(1).trim().toLowerCase().split(/\s/);
      const at = open.findLastIndex(({ tag }) => tag === name);
      if (at > 0) open.length = at;
      continue;
    }
    const isClosed = written.endsWith("/");
    const [, name, rest = ""] = TAG.exec(isClosed ? written.slice(0, -1).trim() : written) ?? [];
    if (!name) continue;
    const tag = name.toLowerCase();
    if (HIDDEN.test(tag)) {
      if (!isClosed) part.lastIndex = endOf(html, part.lastIndex, tag);
      continue;
    }
    if (ENDS.get(tag)?.test(parent.tag)) open.pop();
    const attrs = Array.from(
      rest.matchAll(ATTRIBUTE),
      ([, key = "", ...values]) =>
        [key.toLowerCase(), decodeHtmlEntities(values.find(Boolean) ?? "")] as const,
    );
    const element: Element = { tag, attrs: new Map(attrs), children: [] };
    open.at(-1)?.children.push(element);
    if (!isClosed && !EMPTY.test(tag) && open.length < MAX_DEPTH) open.push(element);
  }
  return root;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const block = (text: string) => `\n\n${text}\n\n`;
const isElement = (node: Node) => typeof node !== "string";

const all = (node: Node, tag: string): Element[] =>
  isElement(node) ? (node.tag === tag ? [node] : node.children.flatMap((child) => all(child, tag))) : [];
/** As it is written, for code. */
const textOf = (node: Node): string =>
  isElement(node) ? (node.tag === "br" ? "\n" : node.children.map(textOf).join("")) : node;
/** So many backticks that none in the code end it. */
const fence = (code: string, least: number) =>
  "`".repeat(Math.max(least, ...Array.from(code.matchAll(/`+/g), ([run]) => run.length + 1)));

/** One empty line at most in a row and no spaces at the ends, but code as it is. */
function tidy(text: string): string {
  const lines: string[] = [];
  let isCode = false;
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    const isFence = /^\s*`{3,}/.test(line);
    if (isFence) isCode = !isCode;
    const isIndented = isFence || /^\s*(?:[-*]|\d+\.|>|\|)/.test(line);
    const shown = isCode && !isFence ? line : isIndented ? line.trimEnd() : line.trim();
    if (isCode || shown || lines.at(-1)) lines.push(shown);
  }
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}

function show(node: Node, isPlain: boolean, depth = 0): string {
  if (!isElement(node)) return node.replace(/[ \t\r\n]+/g, " ");
  const { tag, attrs, children } = node;
  const attr = (name: string) => attrs.get(name)?.trim() ?? "";
  const inside = (one = node, level = depth) =>
    one.children.map((child) => show(child, isPlain, level)).join("");
  const wrapped = (text: string, mark: string) => (text && !isPlain ? `${mark}${text}${mark}` : text);
  if (/^h[1-6]$/.test(tag)) {
    const text = oneLine(inside());
    return text && block(isPlain ? text : `${"#".repeat(Number(tag[1]))} ${text}`);
  }
  switch (tag) {
    case "head":
    case "title":
      return "";
    case "br":
      return "\n";
    case "hr":
      return block("---");
    case "strong":
    case "b":
      return wrapped(inside().trim(), "**");
    case "em":
    case "i":
      return wrapped(inside().trim(), "*");
    case "code": {
      const code = textOf(node).replace(/\r?\n/g, " ").trim();
      return wrapped(/^`|`$/.test(code) && !isPlain ? ` ${code} ` : code, fence(code, 1));
    }
    case "a": {
      const [label, href] = [oneLine(inside()), attr("href")];
      return isPlain || !href ? label || href : `[${label || href}](${href})`;
    }
    case "img": {
      const [label, src] = [attr("alt"), attr("src")];
      return isPlain || !label || !src ? label : `![${label}](${src})`;
    }
    case "pre": {
      const code = children.filter(isElement).find((child) => child.tag === "code");
      const body = textOf(code ?? node)
        .replaceAll("\r\n", "\n")
        .replace(/^\n+|\n+$/g, "");
      const [, language = ""] =
        /(?:language|lang)-([a-zA-Z0-9_+-]+)/.exec(code?.attrs.get("class") ?? attr("class")) ?? [];
      const marks = fence(body, 3);
      return block(isPlain ? body : `${marks}${language}\n${body}\n${marks}`);
    }
    case "blockquote": {
      const text = tidy(inside());
      return text && block(isPlain ? text : text.replace(/^/gm, "> "));
    }
    case "ul":
    case "ol": {
      const first = Number.parseInt(attr("start"), 10);
      let number = first > 0 ? first : 1;
      const indent = "  ".repeat(depth);
      const lines: string[] = [];
      for (const item of children) {
        const text = isElement(item) && item.tag === "li" ? tidy(inside(item, depth + 1)) : "";
        if (!text) continue;
        const [title, ...rest] = text.split("\n");
        lines.push(`${indent}${tag === "ol" ? `${number++}.` : "-"} ${title}`);
        for (const line of rest) lines.push(!line || line.startsWith(indent) ? line : `${indent}  ${line}`);
      }
      const list = lines.join("\n");
      return depth ? `\n${list}` : block(list);
    }
    case "table": {
      const rows = all(node, "tr").map((row) => {
        const cells = row.children.filter(isElement).filter((cell) => /^t[hd]$/.test(cell.tag));
        return cells.map((cell) => oneLine(inside(cell, 0)));
      });
      const [head, ...body] = rows.filter((row) => row.length);
      if (!head) return "";
      if (isPlain) return block([head, ...body].map((row) => row.join(" | ")).join("\n"));
      const width = Math.max(head.length, ...body.map((row) => row.length));
      const line = (cells: readonly string[]) =>
        `| ${Array.from({ length: width }, (_, i) => cells[i]?.replaceAll("|", "\\|") ?? "").join(" | ")} |`;
      return block([line(head), line(Array(width).fill("---")), ...body.map(line)].join("\n"));
    }
    default:
      return BLOCK.test(tag) ? block(inside()) : inside();
  }
}

export function extractHtmlDocument(html: string) {
  const page = parse(html);
  const titles = all(page, "title").map((title) => oneLine(textOf(title)));
  return { title: titles.find(Boolean), markdown: tidy(show(page, false)), text: tidy(show(page, true)) };
}
