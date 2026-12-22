// SPDX-License-Identifier: Apache-2.0
// The one definition of a copy of a secret, for blocking and for redaction. SECURITY.md states it in words.
//
// The work grows with the text alone, whatever is in it and however many secrets there are. `undoEscapes` goes through
// the text once and undoes each escape where it ends. The secrets are written every way a copy may be, unescaped
// the same way, and all looked for in one pass.
import type * as Contracts from "@belljar/contracts";

interface Written {
  readonly bytes: Buffer;
  readonly encoding: Contracts.ExfilEncoding;
}

const MIN_VARIANT_LENGTH = 6;

/** U+0080 to U+009F in windows-1252, which is also what pages get when they ask for Latin-1. */
const WINDOWS_1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

function windows1252(text: string): Buffer<ArrayBuffer> {
  let out = "";
  for (const ch of text) {
    const high = WINDOWS_1252.indexOf(ch);
    // A form writes a character its charset lacks as a numeric reference.
    if (high >= 0) out += String.fromCharCode(0x80 + high);
    else out += ch <= "\u007f" || (ch >= "\u00a0" && ch <= "\u00ff") ? ch : `&#${ch.codePointAt(0)};`;
  }
  return Buffer.from(out, "latin1");
}

/** `text` in every charset a browser writes by itself: UTF-8, a form's or page's windows-1252, `btoa`'s Latin-1. */
function charsets(text: string): Buffer[] {
  const all = [Buffer.from(text)];
  if (/[^\0-\x7f]/.test(text)) all.push(windows1252(text));
  if (/[\x80-\x9f]/.test(text) && !/[^\0-\xff]/.test(text)) all.push(Buffer.from(text, "latin1"));
  return all;
}

/** What each URL writer leaves alone; it percent-escapes every other byte. */
const URL_WRITERS = [
  /[A-Za-z0-9\-_.!~*'()]/, // encodeURIComponent
  /[A-Za-z0-9\-_.!~*'();,/?:@&=+$#]/, // encodeURI
  /[A-Za-z0-9*\-._ ]/, // a form
  /[!$-&(-;=?-~]/, // a URL's query
  /[!#-;=?-_a-~]/, // a URL's fragment
];

/** A URL's path also turns `\` into `/`. */
const PATH_WRITER = /[!$-;=@-\]_a-z~]/;

function percentEscape(bytes: Buffer, keep: RegExp): string {
  let out = "";
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    out += keep.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** `value`, and what is left of it once a form, an input, a header, a URL or a page's text has tidied it. */
function tidied(value: string): string[] {
  // Repeated spaces collapsed, with and without those beside a line break, while the line breaks stay.
  const spaced = [
    value,
    value.replace(/[^\S\r\n]+/g, " "),
    value.replace(/[^\S\r\n]+/g, " ").replace(/ ?([\r\n]+) ?/g, "$1"),
  ];
  const lines = spaced.flatMap((text) => [
    text,
    text.replace(/\r\n?|\n/g, "\r\n"),
    text.replace(/\r\n?|\n/g, "\n"),
    text.replace(/[\r\n]/g, ""),
    text.replace(/[\t\r\n]/g, ""),
  ]);
  const variants = lines.flatMap((text) => [text, text.trim(), text.replace(/\s+/g, " ").trim()]);
  const shortest = Math.min(MIN_VARIANT_LENGTH, value.length);
  return [value, ...variants.filter((variant) => variant.length >= shortest)];
}

/**
 * Base64 of `bytes` at each of the three byte alignments it can take inside a larger encoded blob
 * (e.g. `Basic base64(user:secret)`), keeping only the characters derived from these bytes alone.
 */
function base64Windows(bytes: Buffer, encoding: "base64" | "base64url"): string[] {
  const windows: string[] = [];
  for (let pad = 0; pad < 3; pad++) {
    const encoded = Buffer.concat([Buffer.alloc(pad), bytes]).toString(encoding);
    windows.push(encoded.slice(Math.ceil((pad * 8) / 6), Math.floor(((pad + bytes.length) * 8) / 6)));
  }
  return windows;
}

/** Every way to write `values`, escaped at most once. */
function written(values: readonly string[]): Written[] {
  const needles = new Map<string, Written>();
  const add = (text: Buffer | string, encoding: Contracts.ExfilEncoding): void => {
    const bytes = Buffer.from(text as string);
    const key = bytes.toString("latin1");
    if (bytes.length > 0 && !needles.has(key)) needles.set(key, { bytes, encoding });
  };
  for (const text of new Set(values.flatMap(tidied))) {
    for (const bytes of charsets(text)) add(bytes, "raw");
    for (const bytes of charsets(JSON.stringify(text).slice(1, -1))) add(bytes, "json_escaped");
    add(escape(text), "url_encoded");
    for (const bytes of charsets(text))
      for (const keep of URL_WRITERS) add(percentEscape(bytes, keep).replaceAll(" ", "+"), "url_encoded");
    for (const inPath of [text, JSON.stringify(text).slice(1, -1)]) {
      const path = inPath.replaceAll("\\", "/");
      for (const bytes of charsets(path)) add(percentEscape(bytes, PATH_WRITER), "url_encoded");
      add(path, "url_encoded");
    }
    // A form's `+` may stand among characters it did not escape.
    add(text.replaceAll(" ", "+"), "url_encoded");
  }
  for (const { bytes } of [...needles.values()]) {
    for (const encoding of ["base64", "base64url"] as const)
      for (const window of base64Windows(bytes, encoding)) add(window, encoding);
    const hex = bytes.toString("hex");
    add(hex, "hex");
    add(hex.toUpperCase(), "hex");
  }
  return [...needles.values()];
}

/**
 * The bytes a string from Chrome or Node may stand for. Node gives a header one character per byte; Chrome has
 * already decoded it as UTF-8. The string does not say which, so both count.
 */
export function stringCharsets(text: string): Array<"utf8" | "latin1"> {
  return /[\x80-\xff]/.test(text) && !/[^\0-\xff]/.test(text) ? ["utf8", "latin1"] : ["utf8"];
}

/** `text` with every escape in it undone, however deep, and without backslashes. */
interface Unescaped {
  readonly bytes: Uint8Array;
  readonly length: number;
  /** Where each byte began in the text, a backslash before it included; then where the text ends. Absent: unchanged. */
  readonly start?: Uint32Array;
  /** `BACKSLASH_BEFORE` (`BACKSLASHES_BEFORE` for more than one) and `WAS_ESCAPE`, by byte. */
  readonly marks?: Uint8Array;
}

const PERCENT = 0x25;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
const BACKSLASH_BEFORE = 1;
const WAS_ESCAPE = 2;
const BACKSLASHES_BEFORE = 4;

/** The value of each hex digit, 255 for any other byte. */
const HEX = new Uint8Array(256).fill(255);
for (const [value, digit] of [..."0123456789abcdef"].entries())
  HEX[digit.charCodeAt(0)] = HEX[digit.toUpperCase().charCodeAt(0)] = value;
const isHex = (byte = 0): boolean => (HEX[byte] ?? 255) !== 255;

/**
 * Undoes `%HH`, `%uHHHH` and `\uHHHH` as each ends; what it names may end another. Each one leaves the text shorter,
 * so all of them together take no more steps than the text has bytes. Other backslashes are dropped, since a
 * run of them says nothing about how many the first text had. `\n` leaves an `n`, which `SAME` treats as a line break.
 */
function undoEscapes(text: Uint8Array): Unescaped {
  if (!text.includes(PERCENT) && !text.includes(BACKSLASH)) return { bytes: text, length: text.length };
  const bytes = new Uint8Array(text.length);
  const start = new Uint32Array(text.length + 1);
  const marks = new Uint8Array(text.length);
  let n = 0;
  /** Where the backslashes not yet followed by anything began, or -1. */
  let slash = -1;
  let slashes = 0;
  const push = (byte: number, from: number, mark: number): void => {
    if (byte === BACKSLASH) {
      if (slash < 0) {
        slash = from;
        slashes = 0;
      }
      // One that was an escape itself may have had others before it.
      slashes += mark & BACKSLASH_BEFORE ? 2 : 1;
      return;
    }
    bytes[n] = byte;
    start[n] = slash < 0 ? from : slash;
    marks[n] =
      mark | (slash < 0 ? 0 : slashes > 1 ? BACKSLASH_BEFORE | BACKSLASHES_BEFORE : BACKSLASH_BEFORE);
    slash = -1;
    n++;
  };
  /** Takes the last bytes from `at` on back, for the character they name. `own`: one backslash before them was theirs. */
  const replace = (at: number, point: number, byte: boolean, own = false): void => {
    const from = start[at] as number;
    const before = marks[at] as number;
    const kept = own ? (before & BACKSLASHES_BEFORE ? BACKSLASH_BEFORE : 0) : before & ~WAS_ESCAPE;
    const mark = WAS_ESCAPE | kept;
    n = at;
    if (byte || point < 0x80) {
      push(point, from, mark);
      return;
    }
    let code = point;
    // The second half of a character above U+FFFF joins the first, which waits as three bytes.
    const half =
      n >= 3 && bytes[n - 3] === 0xed
        ? (((bytes[n - 2] as number) & 0x3f) << 6) | ((bytes[n - 1] as number) & 0x3f)
        : 0;
    let first = from;
    if (code >= 0xdc00 && code <= 0xdfff && half >= 0x800 && half < 0xc00) {
      n -= 3;
      first = start[n] as number;
      code = 0x10000 + (half - 0x800) * 0x400 + (code - 0xdc00);
    }
    const lead =
      code < 0x800 ? 0xc0 | (code >> 6) : code < 0x10000 ? 0xe0 | (code >> 12) : 0xf0 | (code >> 18);
    push(lead, first, mark);
    if (code >= 0x10000) push(0x80 | ((code >> 12) & 0x3f), first, WAS_ESCAPE);
    if (code >= 0x800) push(0x80 | ((code >> 6) & 0x3f), first, WAS_ESCAPE);
    push(0x80 | (code & 0x3f), first, WAS_ESCAPE);
  };
  for (let i = 0; i < text.length; i++) {
    const byte = text[i] as number;
    if (byte === BACKSLASH || slash >= 0) push(byte, i, 0);
    else {
      bytes[n] = byte;
      marks[n] = 0;
      start[n++] = i;
    }
    // Only a hex digit ends an escape, and the character it names may be the last digit of another.
    while (n >= 3 && slash < 0) {
      const last = HEX[bytes[n - 1] as number] as number;
      if (last === 255) break;
      const second = HEX[bytes[n - 2] as number] as number;
      if (second === 255) break;
      const low = (second << 4) | last;
      if (bytes[n - 3] === PERCENT) {
        replace(n - 3, low, true);
        continue;
      }
      if (n < 5 || bytes[n - 5] !== LOWER_U) break;
      const third = HEX[bytes[n - 3] as number] as number;
      const fourth = HEX[bytes[n - 4] as number] as number;
      if (third === 255 || fourth === 255) break;
      const own = ((marks[n - 5] as number) & BACKSLASH_BEFORE) !== 0;
      if (!own && bytes[n - 6] !== PERCENT) break;
      replace(own ? n - 5 : n - 6, (fourth << 12) | (third << 8) | low, false, own);
    }
  }
  start[n] = slash < 0 ? text.length : slash;
  return { bytes, length: n, start, marks };
}

/** Written `\b`, `\t`, `\n`, `\f`, `\r` in JSON, these are left as the letter, so they count as the letter. */
const CONTROL_LETTERS = new Map([..."\b\t\n\f\r"].map((ch, i) => [ch.charCodeAt(0), "btnfr".charCodeAt(i)]));
const SAME = Uint8Array.from({ length: 256 }, (_, byte) => CONTROL_LETTERS.get(byte) ?? byte);

/** Two odd multipliers, new in each process, so nobody can prepare text that only seems to be the same. */
const [A = 1, B = 1] = crypto.getRandomValues(new Uint32Array(2)).map((n) => n | 1);

/** A stretch of bytes as two numbers, to compare it in one step however long it is. */
interface Digest {
  readonly a: number;
  readonly b: number;
  /** The multipliers to the power of its length. */
  readonly shiftA: number;
  readonly shiftB: number;
}

function power(base: number, exponent: number): number {
  let out = 1;
  for (let square = base, left = exponent; left > 0; left >>= 1, square = Math.imul(square, square))
    if (left & 1) out = Math.imul(out, square);
  return out;
}

/** The digest of every start of a text, and from them of any stretch of it. */
class Digests {
  readonly #a: Int32Array;
  readonly #b: Int32Array;

  constructor(bytes: Uint8Array, length: number) {
    this.#a = new Int32Array(length + 1);
    this.#b = new Int32Array(length + 1);
    for (let i = 0; i < length; i++) {
      const byte = (SAME[bytes[i] as number] as number) + 1;
      this.#a[i + 1] = Math.imul(this.#a[i] as number, A) + byte;
      this.#b[i + 1] = Math.imul(this.#b[i] as number, B) + byte;
    }
  }

  #less(sums: Int32Array, from: number, to: number, shift: number): number {
    return ((sums[to] as number) - Math.imul(sums[from] as number, shift)) | 0;
  }

  of(from: number, to: number): Digest {
    const [shiftA, shiftB] = [power(A, to - from), power(B, to - from)];
    return {
      a: this.#less(this.#a, from, to, shiftA),
      b: this.#less(this.#b, from, to, shiftB),
      shiftA,
      shiftB,
    };
  }

  isAt(from: number, to: number, { a, b, shiftA, shiftB }: Digest): boolean {
    return this.#less(this.#a, from, to, shiftA) === a && this.#less(this.#b, from, to, shiftB) === b;
  }
}

/** One unescaped way to write a secret. */
interface Needle<Owner> {
  readonly owner: Owner;
  readonly bytes: Uint8Array;
  readonly encoding: Contracts.ExfilEncoding;
  /** A copy takes at least this many bytes of text. Less is only what the secret would read as if it were an escape. */
  readonly shortest: number;
  /** Of what follows the first `PREFIX` bytes. */
  readonly rest?: Digest;
  /**
   * Hex digits this way to write it starts with, left out of `bytes`: with a `%` or `\u` in front they were taken for
   * that escape's last digits, and are found in the character it named.
   */
  readonly before?: { readonly digits: number; readonly value: number };
  /** It ends in the start of an escape, left out of `bytes`: what comes next was taken for the rest. */
  readonly after?: {
    /** The first digit, when the way to write it has that much of the escape. */
    readonly digit: number | undefined;
    /** How many digits it lacks. */
    readonly missing: number;
  };
}

const LAST_DIGITS = [0, 0xf, 0xff, 0xfff, 0xffff];

/** The ways to write a secret, unescaped as the text they are looked for in. */
export function* copiesOf<Owner>(owner: Owner, values: readonly string[]): Generator<Needle<Owner>> {
  for (const { bytes: text, encoding } of written(values)) {
    const undone = undoEscapes(text);
    const { length } = undone;
    const bytes = undone.bytes.slice(0, length);
    const plain = Buffer.from(bytes).toString("latin1");
    // Backslashes at the very end leave nothing behind to find.
    const shortest = undone.start?.[length] ?? text.length;
    const digests = new Digests(bytes, length);
    const needle = (
      from: number,
      to: number,
      extra: Pick<Needle<Owner>, "before" | "after">,
    ): Needle<Owner> => ({
      owner,
      encoding,
      shortest,
      bytes: bytes.subarray(from, to),
      ...(to - from > PREFIX ? { rest: digests.of(from + PREFIX, to) } : {}),
      ...extra,
    });
    const starts: Array<{ from: number; before?: Needle<Owner>["before"] }> = [{ from: 0 }];
    // The `5` of a `%25`, or all of it, may have become a `%` that took the next digits too.
    for (const [, taken = ""] of [/^()/, /^(5)/, /^((?:25)+)/, /^(5(?:25)+)/].map(
      (re) => re.exec(plain) ?? [],
    ))
      for (let digits = 1; digits <= 4 && isHex(bytes[taken.length + digits - 1]); digits++) {
        const end = taken.length + digits;
        starts.push({
          from: end,
          before: { digits, value: Number.parseInt(plain.slice(taken.length, end), 16) },
        });
      }
    const unit = /^u([0-9a-f]{4})/i.exec(plain)?.[1];
    if (unit) starts.push({ from: 5, before: { digits: 4, value: Number.parseInt(unit, 16) } });
    // What comes next may finish an escape the secret ends in the start of.
    const cuts = [...openEnds(undone)].map((at) => {
      const digit = bytes[at] === PERCENT && isHex(bytes[at + 1]) ? HEX[bytes[at + 1] as number] : undefined;
      const wanted = bytes[at] === PERCENT && bytes[at + 1] !== LOWER_U ? 2 : 4;
      const digits = plain.slice(at).replace(/^%?u?/, "").length;
      return { left: length - at, after: { digit, missing: Math.max(1, wanted - digits) } };
    });
    for (const { from, ...start } of starts) {
      yield needle(from, length, start);
      for (const { left, after } of cuts)
        if (length - left > from) yield needle(from, length - left, { ...start, after });
    }
  }
}

/** Shorter ones are in too much ordinary text. */
const MIN_REMAINS = 4;

/**
 * What Chrome leaves of `bytes` when it reports the headers of a paused request. It takes each byte that starts a
 * UTF-8 character together with as many as that character should have, and drops them all if they are not one. `lost`
 * bytes went to a character that began before these.
 */
function reported(bytes: Buffer, lost: number): Buffer {
  const left: Buffer[] = [];
  for (let i = lost; i < bytes.length; ) {
    const lead = bytes[i] as number;
    const size = lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 1;
    const taken = bytes.subarray(i, i + size);
    if (Buffer.from(taken.toString()).equals(taken)) left.push(taken);
    i += size;
  }
  return Buffer.concat(left);
}

/** The beginnings of what Chrome would report of each copy of a secret that stands among bytes it drops. */
export function* remainsOf<Owner>(owner: Owner, values: readonly string[]): Generator<Needle<Owner>> {
  for (const { bytes, encoding } of written(values))
    for (let lost = 0; lost < 4; lost++) {
      const undone = undoEscapes(reported(bytes, lost));
      let end = undone.length;
      for (const at of openEnds(undone)) end = at;
      // An escape begun before the dropped bytes may have taken the first digits.
      for (let from = 0; end - from >= MIN_REMAINS && from <= 4; from++) {
        const needle = undone.bytes.subarray(from, Math.min(end, from + PREFIX));
        yield { owner, encoding, shortest: 0, bytes: needle };
        if (!isHex(undone.bytes[from])) break;
      }
    }
}

/** Needles are looked for by their first bytes; the digest of the rest is compared where those are found. */
const PREFIX = 16;

/** One text being searched. */
interface Search extends Unescaped {
  /** From here on, what comes next may still change what is there. */
  readonly open: number;
  /** Made when a needle longer than `PREFIX` first needs them. */
  digests?: Digests;
  /** Bytes that may still be compared one by one, where the text ends inside what may be a copy. */
  patience: number;
}

/** The number of the character that ends just before `at`. */
function valueBefore({ bytes }: Unescaped, at: number): number {
  let from = at - 1;
  while (from > 0 && ((bytes[from] as number) & 0xc0) === 0x80 && at - from < 4) from--;
  const lead = bytes[from] as number;
  if (at - from === 1 || lead < 0xc0) return bytes[at - 1] as number;
  let value = lead & (at - from === 2 ? 0x1f : 0x0f);
  for (let i = from + 1; i < at; i++) value = (value << 6) | ((bytes[i] as number) & 0x3f);
  return value;
}

export interface Copy<Owner> {
  readonly owner: Owner;
  readonly start: number;
  end: number;
  readonly encoding: Contracts.ExfilEncoding;
}

export interface Found<Owner> {
  readonly copies: ReadonlyArray<Copy<Owner>>;
  /** Everything before this can be forwarded: no copy that is still unfinished starts there. */
  readonly settled: number;
}

/** Finds copies of any number of secrets. `Owner` says whose a copy is. */
export class SecretMatcher<Owner> {
  readonly #needles: Array<Needle<Owner>> = [];
  /** Maps each byte to a column of `#next`; bytes no needle has share one. */
  readonly #column = new Uint16Array(256);
  readonly #columns: number;
  /** By state and column, the state after that byte: the longest start of a needle the text now ends in. */
  readonly #next: Int32Array;
  readonly #depth: number[] = [0];
  /** By state, the needles whose first bytes end here. */
  readonly #ends: Array<ReadonlyArray<Needle<Owner>>> = [[]];

  constructor(needles: Iterable<Needle<Owner>>) {
    const known = new Map<Owner, Map<string, Needle<Owner>>>();
    for (const needle of needles) {
      if (needle.bytes.length === 0) continue;
      const { owner, before, after, rest } = needle;
      const mine = known.get(owner) ?? new Map<string, Needle<Owner>>();
      known.set(owner, mine);
      const key = `${before?.digits}:${before?.value}:${after && String(after.digit)}:${needle.bytes.length}:${rest?.a}:${rest?.b}:${needle.bytes.subarray(0, PREFIX)}`;
      const same = mine.get(key);
      if (!same || needle.shortest < same.shortest)
        mine.set(key, same ? { ...same, shortest: needle.shortest } : needle);
    }
    for (const mine of known.values()) this.#needles.push(...mine.values());
    const prefix = (needle: Needle<Owner>) =>
      needle.bytes.subarray(0, PREFIX).map((byte) => SAME[byte] as number);
    let columns = 1;
    for (const needle of this.#needles)
      for (const byte of prefix(needle)) if (this.#column[byte] === 0) this.#column[byte] = columns++;
    for (const [byte, letter] of CONTROL_LETTERS) this.#column[byte] = this.#column[letter] as number;
    this.#columns = columns;
    const size = this.#needles.reduce((sum, needle) => sum + Math.min(PREFIX, needle.bytes.length), 1);
    let next = new Int32Array(size * columns);
    const ends: Array<Array<Needle<Owner>>> = [[]];
    for (const needle of this.#needles) {
      let state = 0;
      for (const byte of prefix(needle)) {
        const cell = state * columns + (this.#column[byte] as number);
        if (next[cell] === 0) {
          next[cell] = ends.length;
          this.#depth[ends.length] = (this.#depth[state] as number) + 1;
          ends.push([]);
        }
        state = next[cell] as number;
      }
      ends[state]?.push(needle);
    }
    next = next.slice(0, ends.length * columns);
    // Aho and Corasick: where a state has no next byte, go on from the longest start that is still a match.
    const back = new Int32Array(ends.length);
    const queue = [0];
    for (let at = 0; at < queue.length; at++) {
      const state = queue[at] as number;
      const behind = back[state] as number;
      if (state !== 0) ends[state]?.push(...(ends[behind] ?? []));
      for (let column = 0; column < columns; column++) {
        const cell = state * columns + column;
        const fallback = state === 0 ? 0 : (next[behind * columns + column] as number);
        const child = next[cell] as number;
        if (child === 0) next[cell] = fallback;
        else {
          back[child] = fallback;
          queue.push(child);
        }
      }
    }
    this.#next = next;
    this.#ends = ends;
  }

  /** Every copy in `text` of a secret whose owner `counts`. Those of one secret that overlap count as one. */
  find(text: Uint8Array, counts: (owner: Owner) => boolean, onlyFirst = false): Found<Owner> {
    const undone = undoEscapes(text);
    const { bytes, length } = undone;
    const copies: Array<Copy<Owner>> = [];
    const latest = new Map<Owner, Copy<Owner>>();
    let open = length;
    for (const at of openEnds(undone)) open = at;
    const plain: Search = { ...undone, open, patience: length };
    const next = this.#next;
    const column = this.#column;
    const columns = this.#columns;
    const allEnds = this.#ends;
    let unfinished = Number.POSITIVE_INFINITY;
    let state = 0;
    let settledState = 0;
    for (let at = 0; at < length; at++) {
      if (at === open) settledState = state;
      state = next[state * columns + (column[bytes[at] as number] as number)] as number;
      if (state === 0) continue;
      const ends = allEnds[state] as ReadonlyArray<Needle<Owner>>;
      if (ends.length === 0) continue;
      for (const needle of ends) {
        const first = at + 1 - Math.min(PREFIX, needle.bytes.length);
        const { owner } = needle;
        if (!counts(owner)) continue;
        const found = check(plain, needle, first);
        if (found === "unfinished") unfinished = Math.min(unfinished, Math.max(0, first - 1));
        else if (found) {
          const last = latest.get(owner);
          if (last && found.start >= last.start && found.start < last.end) {
            last.end = Math.max(last.end, found.end);
            continue;
          }
          const encoding = copyEncoding(needle.encoding, text.subarray(found.start, found.end));
          const copy = { owner, ...found, encoding };
          copies.push(copy);
          latest.set(owner, copy);
          if (onlyFirst) return { copies, settled: 0 };
        }
      }
    }
    if (open >= length) settledState = state;
    // One more, in case it named the first digits of a copy.
    const held = Math.min(unfinished, Math.max(0, open - (this.#depth[settledState] as number) - 1));
    return { copies, settled: undone.start?.[held] ?? held };
  }
}

/** Where `needle` stands in the text, if it is all there from `first` on. */
function check<Owner>(
  plain: Search,
  needle: Needle<Owner>,
  first: number,
): { start: number; end: number } | "unfinished" | null {
  const { bytes, length, start, marks, open } = plain;
  const { before, after, rest } = needle;
  const end = first + needle.bytes.length;
  if (rest) {
    plain.digests ??= new Digests(bytes, length);
    if (end > length || !plain.digests.isAt(first + PREFIX, end, rest)) {
      if (end <= open) return null;
      for (let i = first + PREFIX; i < open && plain.patience > 0; i++, plain.patience--)
        if (SAME[bytes[i] as number] !== SAME[needle.bytes[i - first] as number]) return null;
      return "unfinished";
    }
  }
  const from = (at: number): number => start?.[at] ?? at;
  let begin = first;
  if (before) {
    // The character the digits named, unless that was a backslash, which is only a mark on what follows it.
    const names = (value: number) => (value & (LAST_DIGITS[before.digits] as number)) === before.value;
    const escaped = first > 0 && ((marks?.[first - 1] ?? 0) & WAS_ESCAPE) !== 0;
    if (escaped && names(valueBefore(plain, first))) {
      for (begin--; begin > 0 && from(begin - 1) === from(begin); ) begin--;
    } else if (((marks?.[first] ?? 0) & BACKSLASH_BEFORE) === 0 || !names(BACKSLASH)) return null;
  }
  let stop = from(end);
  // What the escapes at either end took in from outside the copy makes it that much longer.
  let extra = before ? 1 : 0;
  if (after !== undefined) {
    if (end >= length) return end >= open ? "unfinished" : null;
    const mark = marks?.[end] ?? 0;
    const { digit } = after;
    if ((mark & WAS_ESCAPE) !== 0 && (digit === undefined || (bytes[end] as number) >> 4 === digit)) {
      let next = end + 1;
      extra += after.missing;
      while (next < length && from(next) === stop) next++;
      stop = from(next);
    }
    // Named a backslash, which is only a mark on what follows it.
    else if ((mark & BACKSLASH_BEFORE) !== 0 && (digit === undefined || digit === 5)) stop += digit ? 2 : 1;
    else return null;
  }
  const span = { start: from(begin), end: stop };
  return span.end - span.start >= needle.shortest + extra ? span : null;
}

/** Where the starts of escapes begin that more text could finish, at the end of `plain`, last first. One may finish another. */
function* openEnds({ bytes, length, marks }: Unescaped): Generator<number> {
  let open = length;
  while (open > 0) {
    let digits = 0;
    while (digits < 3 && digits < open && isHex(bytes[open - 1 - digits])) digits++;
    let at = -1;
    for (let used = 0; used <= digits && at < 0; used++) {
      const lead = open - 1 - used;
      const byte = bytes[lead];
      if (byte === PERCENT && used < 2) at = lead;
      else if (byte === LOWER_U && ((marks?.[lead] ?? 0) & BACKSLASH_BEFORE) !== 0) at = lead;
      else if (byte === LOWER_U && bytes[lead - 1] === PERCENT) at = lead - 1;
    }
    // Half of a character above U+FFFF waits for the other half.
    if (at < 0 && open >= 3 && bytes[open - 3] === 0xed && (bytes[open - 2] as number) >= 0xa0) at = open - 3;
    if (at < 0) return;
    yield at;
    open = at;
  }
}

const ESCAPE = /%[0-9a-f]{2}|%u[0-9a-f]{4}|\\(?:["\\/bfnrt]|u[0-9a-f]{4})/i;

/** What to call a copy that reads `text`, of a way to write the secret that is itself `encoding`. */
function copyEncoding(encoding: Contracts.ExfilEncoding, text: Uint8Array): Contracts.ExfilEncoding {
  if (encoding === "hex" || encoding.startsWith("base64")) return encoding;
  const copy = Buffer.from(text).toString("latin1");
  if (!ESCAPE.test(copy)) return encoding;
  if (!copy.includes("%")) return "json_escaped";
  const once = copy.replace(/%([0-9a-f]{2})/gi, (_, digits: string) =>
    String.fromCharCode(Number.parseInt(digits, 16)),
  );
  return ESCAPE.test(once) ? "double_url_encoded" : "url_encoded";
}
