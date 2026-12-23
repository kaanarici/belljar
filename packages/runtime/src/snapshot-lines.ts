// SPDX-License-Identifier: Apache-2.0
// Writes the lines of a snapshot. A ref, the kind of a line and the address of a page are only ever written here:
// page text that looks like one is changed until it does not.
import { MAX_SNAPSHOT_NODES, type PageSnapshot } from "@belljar/contracts";
import type { PageControl, PageLine } from "@belljar/engine/internal";

/** `@eN`, or `@fKeN` in frame `K`. In page text it has a backslash before it. */
export const REF = /(?<= )@(?:f\d+)?e\d+(?=[ \]]|$)/g;
/** A line that is a control. */
const REF_SLOT = /^\s*[\w-]+ @(?:f\d+)?e\d+(?: |$)/;
/** `@wN` is what watches call theirs. */
const REF_LIKE = /(?<![\w.%+-])@(?=(?:f\d+)?[enw]\d)/gi;
/** Nobody sees these, and they could keep a word from being found or a ref from being recognized. */
const INVISIBLE = /[\u00ad\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu;
const BREAKS = /[\s\p{Cc}]+/gu;

/** Most text goes through as it is. */
const IS_ODD =
  /[@\p{Cc}\ue000\ue001\u00a0\u00ad\u1680\u2000-\u200b\u2028-\u202f\u205f-\u2069\u3000\ufeff\u{e0000}-\u{e007f}]| {2}/u;
function shown(text: string): string {
  if (!IS_ODD.test(text)) return text;
  const line = text.replace(INVISIBLE, "").replace(BREAKS, " ").replace(REF_LIKE, "\\@");
  return line.replaceAll("\ue000", "\\n").replaceAll("\ue001", " ");
}
/** For text with something of ours after it. */
const quoted = (text: string): string => `"${shown(text).trim().replaceAll('"', '\\"')}"`;
/** In brackets of ours, those of the page come in pairs. */
function paired(text: string): string {
  let open = 0;
  for (const char of text) {
    if (char === "[") open++;
    if (char === "]" && --open < 0) break;
  }
  return open ? text.replaceAll("[", "(").replaceAll("]", ")") : text;
}
const shownAddress = (address: string): string =>
  address.replace(REF_LIKE, "%40").replaceAll("[", "%5B").replaceAll("]", "%5D").replace(/\s/g, "%20");
const nameOf = (name?: string): string => (name ? `[${paired(shown(name))}]` : "");

type Nodes = PageSnapshot["nodes"];
function told({ ref, words, address }: PageControl, nodes: Nodes) {
  const { role = "", name = "", label, href = "", value, checked, disabled } = nodes[ref] ?? {};
  const states = [checked !== undefined && `checked=${checked}`, disabled && "disabled"];
  return {
    role,
    ref,
    words: words ?? name,
    label: words === undefined && label,
    value,
    states,
    address: address ?? href,
  };
}

function inLine(control: PageControl, nodes: Nodes): string {
  const { role, ref, words, label, value, states, address } = told(control, nodes);
  const read = [
    role !== "link" && role,
    shown(words).trim(),
    label && quoted(label),
    value && `val=${quoted(value)}`,
  ];
  const written = [ref, ...states, shownAddress(address)];
  return `[${paired(read.filter(Boolean).join(" "))} ${written.filter(Boolean).join(" ")}]`;
}

function onItsOwn(control: PageControl, nodes: Nodes): string {
  const { role, ref, words, label, value, states, address } = told(control, nodes);
  const more = [value && `val=${quoted(value)}`, ...states].filter(Boolean).join(" ");
  const parts = [role, ref, words && quoted(words), label && `(${quoted(label)})`, more && `[${more}]`];
  return [...parts, shownAddress(address)].filter(Boolean).join(" ");
}

const CUT = "... (cut";
/** Where the page was cut is no text of it, but always worth saying. */
export const isCut = (line: string): boolean => line.trimStart().startsWith(CUT);

function cutHere({ headings, hasMore, words }: NonNullable<PageLine["cut"]>, maxNodes: number): string {
  const named = headings.map(quoted).join(", ");
  const what = named
    ? `Not shown: ${named}${hasMore ? " and more" : ""}`
    : `Not shown: ${words ? `from ${quoted(words)} on` : "more controls"}`;
  const more = maxNodes < MAX_SNAPSHOT_NODES ? `, or raise maxNodes, up to ${MAX_SNAPSHOT_NODES}` : "";
  return `${CUT} at ${maxNodes} nodes. ${what}. To read it, search for text in it${more})`;
}

export function writeLine(line: PageLine, nodes: Nodes, maxNodes: number): string {
  const { depth, head = "text", name, url, parts, control, unread, cut } = line;
  const pad = "  ".repeat(Math.min(depth, 10));
  if (cut) return pad + cutHere(cut, maxNodes);
  if (control) return pad + onItsOwn(control, nodes);
  if (url !== undefined) return `${pad}${head} ${quoted(name ?? "")} (${shownAddress(url)})`;
  if (!parts) return pad + head + nameOf(name);
  const text = parts.map((part) => (typeof part === "string" ? shown(part) : inLine(part, nodes))).join("");
  return `${pad}${head}${nameOf(name)} "${text}"${unread ? ` [+${unread} characters]` : ""}`;
}

/** A line in pieces: what is around the text, the text, and the controls in it. */
function pieces(line: string) {
  const [, head = line, body = "", tail = ""] = /^([^"]*")(.*)("[^"]*)$/s.exec(line) ?? [];
  const parts: { readonly text: string; readonly isControl: boolean }[] = [];
  let from = 0;
  for (const { index, 0: ref } of body.matchAll(REF)) {
    let start = index;
    for (let open = 1; open && start > from; ) {
      start--;
      if (body[start] === "]") open++;
      if (body[start] === "[") open--;
    }
    const end = body.indexOf("]", index + ref.length) + 1;
    if (!end) break;
    if (start > from) parts.push({ text: body.slice(from, start), isControl: false });
    parts.push({ text: body.slice(start, end), isControl: true });
    from = end;
  }
  if (from < body.length) parts.push({ text: body.slice(from), isControl: false });
  return { head, parts, tail };
}

const wordsOf = (control: string): string => control.slice(1).replace(/ @(?:f\d+)?e\d+(?: [^\]]*)?\]$/, "");

/** The line as a person reads it, and where in the line each piece of that is. */
export function plainText(line: string) {
  const { head, parts, tail } = pieces(line);
  let [at, text] = [head.length, head];
  const places: [inText: number, inLine: number][] = [[0, 0]];
  for (const part of parts) {
    places.push([text.length, at + Number(part.isControl)]);
    text += part.isControl ? wordsOf(part.text) : part.text;
    at += part.text.length;
  }
  places.push([text.length, at]);
  return {
    text: text + tail,
    placeOf(index: number): number {
      const [inText, inLine] = places.findLast(([start]) => start <= index) ?? [0, 0];
      return inLine + index - inText;
    },
  };
}

/** Text of at most `max` characters, those at `around` among them. */
function clip(text: string, max: number, around = 0) {
  if (text.length <= max) return { text, left: 0 };
  let from = Math.max(0, Math.min(around - Math.floor(max / 3), text.length - max));
  // A ref of the page keeps its backslash.
  if (text[from - 1] === "\\") from--;
  const to = from + max;
  return {
    text: `${from ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
    left: text.length - max,
  };
}

export interface Lengths {
  readonly text: number;
  readonly address: number;
}
/** Nothing shorter can be an address that has to be cut. */
const LONG_WORD = /\S{200}/;
const left = (count: number) => ` [+${count} characters]`;
const ADDRESS = /(?<= )(?:[a-z][\w+.-]*:|[/#])\S*?(?=\]?$)/;
const shortenAddress = (control: string, max: number): string =>
  control.replace(ADDRESS, (address) =>
    address.length > max ? `${address.slice(0, max)}…(+${address.length - max} characters)` : address,
  );

/**
 * A line with at most about so much page text. What was cut is counted after it, and no control is lost. With
 * `around`, a place in the line, it is the text there that stays.
 */
export function shorten(line: string, { text: max, address }: Lengths, around?: number): string {
  if (line.length <= address || (line.length <= max && !LONG_WORD.test(line))) return line;
  const { head, parts, tail } = pieces(line);
  if (!parts.some(({ isControl }) => isControl)) {
    const { text = "" } = parts[0] ?? {};
    const cut = clip(text, max, around === undefined ? 0 : around - head.length);
    const end = REF_SLOT.test(line) ? shortenAddress(tail, address) : tail;
    return parts.length
      ? head + cut.text + end + (cut.left ? left(cut.left) : "")
      : shortenAddress(line, address);
  }
  let [at, room, count] = [head.length, max, 0];
  const first = around === undefined ? 0 : around - Math.floor(max / 3);
  const kept = parts.map(({ text, isControl }) => {
    const start = at;
    at += text.length;
    if (isControl) return shortenAddress(text, address);
    let from = Math.min(text.length, Math.max(0, first - start));
    if (text[from - 1] === "\\") from--;
    const part = text.slice(from, from + room);
    room -= part.length;
    count += text.length - part.length;
    return `${from ? "…" : ""}${part}${from + part.length < text.length ? "…" : ""}`;
  });
  return head + kept.join("").replace(/…[ …]*…/g, "…") + tail + (count ? left(count) : "");
}

/** The controls of a line of text without the text. Undefined when there is nothing to leave out. */
export function onlyControls(line: string): string | undefined {
  const { head, parts, tail } = pieces(line);
  const controls = parts.filter(({ isControl }) => isControl).map(({ text }) => text);
  const slim = `${head}${controls.join(" ")}${tail}`;
  return controls.length && slim.length < line.length ? slim : undefined;
}
