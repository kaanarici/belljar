// SPDX-License-Identifier: Apache-2.0
// What counts as a copy of a secret, both when blocking and when redacting. SECURITY.md says it in words.
//
// A text is read from its end to its start, so that what it says is known from every place in it, as if nothing
// stood in front. The work grows with its length alone, whatever it holds and however many secrets there are.
import type { ExfilEncoding } from "@belljar/contracts";

// Every way to write a secret

interface Written {
  readonly bytes: Buffer;
  readonly encoding: ExfilEncoding;
}

const MIN_TIDIED_LENGTH = 6;
/** U+0080 to U+009F in windows-1252, which is also what pages get when they ask for Latin-1. */
const WINDOWS_1252 = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";
/** What each writer of URLs leaves as it is. Every other byte gets a percent-escape. */
const FORM = /[\w*\-. ]/;
const PATH = /[!$-;=@-\]_a-z~]/;
const URL_WRITERS = [
  /[\w\-.!~*'()]/, // encodeURIComponent
  /[\w\-.!~*'();,/?:@&=+$#]/, // encodeURI
  /[!$-&(-;=?-~]/, // a query
  /[!#-;=?-_a-~]/, // a fragment
  FORM,
];

/** In each charset a browser writes by itself: UTF-8, a form's or page's windows-1252, `btoa`'s Latin-1. */
function charsets(text: string): Buffer[] {
  const all = [Buffer.from(text)];
  // A form writes a letter its charset lacks as a number.
  const windows = text.replace(/[^\0-\x7f\xa0-\xff]/gu, (char) => {
    const at = WINDOWS_1252.indexOf(char);
    return at < 0 ? `&#${char.codePointAt(0)};` : String.fromCharCode(0x80 + at);
  });
  if (/[^\0-\x7f]/.test(text)) all.push(Buffer.from(windows, "latin1"));
  if (/[\x80-\x9f]/.test(text) && !/[^\0-\xff]/.test(text)) all.push(Buffer.from(text, "latin1"));
  return all;
}

const percentEscape = (bytes: Buffer, kept: RegExp): string =>
  Array.from(bytes, (byte) => {
    const char = String.fromCharCode(byte);
    return kept.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");

/** `value`, and what is left of it once a form, an input, a header, a URL or a page's text has tidied it. */
function tidied(value: string): Set<string> {
  const spaced = value.replace(/[^\S\r\n]+/g, " ");
  const all = [value, spaced, spaced.replace(/ ?([\r\n]+) ?/g, "$1")]
    .flatMap((text) => [
      text,
      text.replace(/\r\n?|\n/g, "\r\n"),
      text.replace(/\r\n?|\n/g, "\n"),
      text.replace(/[\r\n]/g, ""),
      text.replace(/[\t\r\n]/g, ""),
    ])
    .flatMap((text) => [text, text.trim(), text.replace(/\s+/g, " ").trim()]);
  const shortest = Math.min(MIN_TIDIED_LENGTH, value.length);
  return new Set(all.filter((text) => text.length >= shortest));
}

/** Base64 at the three offsets it can have in a longer text: only the characters that depend on `bytes` alone. */
const base64 = (bytes: Buffer, encoding: "base64" | "base64url"): string[] =>
  [0, 1, 2].map((offset) =>
    Buffer.concat([Buffer.alloc(offset), bytes])
      .toString(encoding)
      .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6)),
  );

/** `values` as every writer leaves them, and each of those in base64 and hex. */
export function written(values: readonly string[]): Written[] {
  const all = new Map<string, Written>();
  const add = (encoding: ExfilEncoding, texts: readonly (string | Buffer)[]) => {
    for (const bytes of texts.map((text) => Buffer.from(text as string)))
      if (bytes.length && !all.has(bytes.toString("latin1")))
        all.set(bytes.toString("latin1"), { bytes, encoding });
  };
  for (const text of values.flatMap((value) => [...tidied(value)])) {
    const json = JSON.stringify(text).slice(1, -1);
    // A path turns backslashes around.
    const paths = [text, json].map((one) => one.replaceAll("\\", "/"));
    add("raw", charsets(text));
    add("json_escaped", charsets(json));
    add("url_encoded", [
      escape(text),
      ...charsets(text).flatMap((bytes) =>
        URL_WRITERS.map((kept) => percentEscape(bytes, kept).replaceAll(" ", "+")),
      ),
      ...paths.flatMap(charsets).map((bytes) => percentEscape(bytes, PATH)),
      ...paths,
      text.replaceAll(" ", "+"),
    ]);
  }
  for (const { bytes } of [...all.values()]) {
    add("base64", base64(bytes, "base64"));
    add("base64url", base64(bytes, "base64url"));
    add("hex", [bytes.toString("hex"), bytes.toString("hex").toUpperCase()]);
  }
  return [...all.values()];
}

// Reading a text

const PERCENT = 0x25;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
/** The value of each hex digit, 255 for other bytes. */
const HEX = new Uint8Array(256).fill(255);
for (const [value, digit] of [..."0123456789abcdef"].entries())
  HEX[digit.charCodeAt(0)] = HEX[digit.toUpperCase().charCodeAt(0)] = value;
/** JSON writes these as a backslash and a letter, and backslashes do not count: so they are the letter. */
const SAME = Uint8Array.from({ length: 256 }, (_, byte) => byte);
for (const [i, control] of [..."\b\t\n\f\r"].entries()) SAME[control.charCodeAt(0)] = "btnfr".charCodeAt(i);
/** Odd, and new in each process, so that nobody can prepare a text that only seems to be the same. */
const [A = 1, B = 1] = crypto.getRandomValues(new Uint32Array(2)).map((n) => n | 1);

function power(base: number, exponent: number): number {
  let out = 1;
  for (let square = base, left = exponent; left > 0; left >>= 1, square = Math.imul(square, square))
    if (left & 1) out = Math.imul(out, square);
  return out;
}

/**
 * What a text says from each place in it on, with every escape undone, however deep: `%HH`, `%uHHHH` and `\uHHHH`.
 * Other backslashes are left out, since a run of them does not tell how many the first text had.
 *
 * It is kept as nodes, one for each byte, which link to the one after them. Node 0 is the end of the text.
 */
class Reading {
  readonly byte: Uint8Array;
  /** Where in the text it begins, with the backslashes in front of it. */
  readonly start: Uint32Array;
  readonly next: Uint32Array;
  /** The same place with its last escape left as it is, whose end may belong to what comes after a copy. */
  readonly #plain: Uint32Array;
  /** How many bytes there are from it on. */
  readonly length: Uint32Array;
  /** By `length`, the nodes from the place that was read last on. */
  readonly #path: Uint32Array;
  /** Two sums over all bytes from it on, to compare any number of them in one step. */
  readonly #a: Int32Array;
  readonly #b: Int32Array;
  #count = 0;

  constructor(readonly size: number) {
    const nodes = 2 * size + 1;
    this.byte = new Uint8Array(nodes);
    this.#a = new Int32Array(nodes);
    this.#b = new Int32Array(nodes);
    this.start = new Uint32Array(nodes);
    this.next = new Uint32Array(nodes);
    this.#plain = new Uint32Array(nodes);
    this.length = new Uint32Array(nodes);
    this.#path = new Uint32Array(size + 1);
  }

  /** Starts a text of `length` bytes, which are then read one by one from the last to the first. */
  begin(length: number): void {
    this.#count = 0;
    this.start[0] = length;
    this.#plain[0] = 0;
  }

  #add(byte: number, start: number, next: number, plain = 0): number {
    const node = ++this.#count;
    const length = (this.length[next] as number) + 1;
    const same = (SAME[byte] as number) + 1;
    this.byte[node] = byte;
    this.start[node] = start;
    this.next[node] = next;
    this.#plain[node] = plain;
    this.length[node] = length;
    this.#path[length] = node;
    this.#a[node] = Math.imul(this.#a[next] as number, A) + same;
    this.#b[node] = Math.imul(this.#b[next] as number, B) + same;
    return node;
  }

  /** Reads the byte at `start`, or one that an escape there stands for, in front of `rest`. */
  read(byte: number, start: number, rest: number, plain = 0): number {
    if (byte !== PERCENT && byte !== BACKSLASH) return this.#add(byte, start, rest, plain);
    const isUnit = this.byte[rest] === LOWER_U;
    let missing = isUnit ? 4 : byte === PERCENT ? 2 : -1;
    let end = isUnit ? (this.next[rest] as number) : rest;
    let value = 0;
    for (; missing > 0; missing--) {
      const digit = HEX[this.byte[end] as number] as number;
      if (digit === 255) break;
      value = value * 16 + digit;
      end = this.next[end] as number;
    }
    const asIs = byte === PERCENT ? this.#add(byte, start, rest, plain) : this.#skip(start, rest, plain);
    if (missing !== 0) return asIs;
    return isUnit && value > 0x7f ? this.#unit(value, start, end, asIs) : this.read(value, start, end, asIs);
  }

  /** A backslash is left out: what follows it begins where it does, and can also be read as `plain`. */
  #skip(start: number, rest: number, plain: number): number {
    this.start[rest] = start;
    if (plain) {
      let last = plain;
      while (this.#plain[last]) last = this.#plain[last] as number;
      this.#plain[last] = this.#plain[rest] as number;
      this.#plain[rest] = plain;
    }
    return rest;
  }

  /** A UTF-16 unit as UTF-8. The second half of a character waits as three bytes for the first. */
  #unit(unit: number, start: number, after: number, plain: number): number {
    let [code, node] = [unit, after];
    const second = this.next[after] as number;
    const isPair = unit >> 10 === 0x36 && this.byte[after] === 0xed && (this.byte[second] as number) >= 0xb0;
    if (isPair) {
      const third = this.next[second] as number;
      const low = (((this.byte[second] as number) & 0xf) << 6) | ((this.byte[third] as number) & 0x3f);
      code = 0x10000 + ((unit & 0x3ff) << 10) + low;
      node = this.next[third] as number;
    }
    let room = 0x20;
    for (; ; room >>= 1) {
      node = this.#add(0x80 | (code & 0x3f), start, node);
      code >>= 6;
      if (code < room) return this.#add((0x100 - 2 * room) | code, start, node, plain);
    }
  }

  #sum(sums: Int32Array, node: number, after: number, shift: number): number {
    return ((sums[node] as number) - Math.imul(sums[after] as number, shift)) | 0;
  }
  /** The first of the sums over the `size` bytes from `node` on. It tells most places that no copy starts there. */
  key(node: number, size: number, powerA: number): number {
    return this.#sum(this.#a, node, this.#path[(this.length[node] as number) - size] as number, powerA);
  }

  /** Where in the text `needle` ends, if it is what stands from `node` on, or -1. */
  endOf(node: number, { size, a, b, powerA, powerB, tail }: Needle<unknown>): number {
    const left = (this.length[node] as number) - size;
    const after = this.#path[Math.max(0, left)] as number;
    if (
      left < 0 ||
      this.#sum(this.#a, node, after, powerA) !== a ||
      this.#sum(this.#b, node, after, powerB) !== b
    )
      return -1;
    return this.#endOfTail(after, tail, 0);
  }
  /** The farthest of the ends that `tail` can have. */
  #endOfTail(node: number, tail: string, at: number): number {
    if (at === tail.length) return this.start[node] as number;
    let [end, as] = [-1, node];
    do {
      if (this.byte[as] === tail.charCodeAt(at))
        end = Math.max(end, this.#endOfTail(this.next[as] as number, tail, at + 1));
      as = this.#plain[as] as number;
    } while (as);
    return end;
  }
}

// Finding copies

/** One way to write a secret, as what it says once its escapes are undone. */
interface Sought<Owner> {
  readonly owner: Owner;
  readonly encoding: ExfilEncoding;
  /** One character for each byte. */
  readonly said: string;
  /** The start of an escape it ends in, whose end may have been taken from what comes next. */
  readonly tail: string;
  /** A copy takes at least this many bytes. Less is only what the secret would say if it were an escape itself. */
  shortest: number;
}
/** The same, with the length and the sums of what it says. */
interface Needle<Owner> extends Sought<Owner> {
  readonly size: number;
  readonly a: number;
  readonly b: number;
  readonly powerA: number;
  readonly powerB: number;
}

export interface Copy<Owner> {
  readonly owner: Owner;
  encoding: ExfilEncoding;
  start: number;
  end: number;
}

/** The start of an escape, or of several in each other. */
const OPEN_END = /(?:%[\da-f]?|%?u[\da-f]{0,3})+$/i;

function read(bytes: Uint8Array): Pick<Sought<unknown>, "said" | "tail" | "shortest"> {
  const reading = new Reading(bytes.length);
  reading.begin(bytes.length);
  let node = 0;
  for (let at = bytes.length - 1; at >= 0; at--) node = reading.read(bytes[at] as number, at, node);
  let all = "";
  for (; node; node = reading.next[node] as number) all += String.fromCharCode(reading.byte[node] as number);
  const said = all.replace(OPEN_END, "");
  return { said, tail: all.slice(said.length), shortest: reading.start[0] as number };
}

/** What to look for to find the copies of a secret. */
export function* copiesOf<Owner>(owner: Owner, values: readonly string[]): Generator<Sought<Owner>> {
  for (const { bytes, encoding } of written(values)) yield { owner, encoding, ...read(bytes) };
}

/** Shorter ones are in too much ordinary text. */
const MIN_REMAINS = 4;
const MAX_REMAINS = 16;

/**
 * What Chrome leaves of `bytes` when it reports the headers of a paused request. It takes each byte that starts a
 * UTF-8 character together with as many as that character should have, and drops them all if they are not one. `lost`
 * bytes went to a character that began before these.
 */
function reported(bytes: Buffer, lost: number): Buffer {
  const left: Buffer[] = [];
  for (let i = lost, size = 1; i < bytes.length; i += size) {
    const lead = bytes[i] as number;
    size = lead < 0xc0 || lead > 0xf7 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    const taken = bytes.subarray(i, i + size);
    if (Buffer.from(taken.toString()).equals(taken)) left.push(taken);
  }
  return Buffer.concat(left);
}

/** What to look for to find the start of what Chrome would report of a copy that stands among bytes it drops. */
export function* remainsOf<Owner>(owner: Owner, values: readonly string[]): Generator<Sought<Owner>> {
  for (const { bytes, encoding } of written(values))
    for (let lost = 0; lost < 4; lost++) {
      const { said: closed, tail } = read(reported(bytes, lost));
      for (const said of [closed + tail, closed].map((all) => all.slice(0, MAX_REMAINS)))
        if (said.length >= MIN_REMAINS) yield { owner, encoding, said, tail: "", shortest: 0 };
    }
}

/** What is read at once: less than a millisecond of work. */
export const STEP = 16 * 1024;
/** A copy may be this long, or this many times as long as the secret. No more is ever held back. */
const MAX_COPY = 64 * 1024;
const MAX_STRETCH = 16;
const MAX_KEY = 16;
/** Half an escape may say this much more than all of it. */
const HALF_ESCAPE = 64;
const slotOf = (key: number) => (key ^ (key >>> 16)) & 0xffff;
/** Used for one text after the other. */
let shared = new Reading(0);

/** Finds copies of any number of secrets. `Owner` says whose a copy is. */
export class CopyFinder<Owner> {
  /** By the key of their first bytes. */
  readonly #needles = new Map<number, Needle<Owner>[]>();
  /** Which keys there may be: quicker to ask. */
  readonly #isKey = new Uint8Array(1 << 16);
  readonly #keySize: number;
  readonly #longest: number;

  constructor(sought: Iterable<Sought<Owner>>) {
    const known = new Map<Owner, Map<string, Sought<Owner>>>();
    for (const one of sought) {
      const mine = known.get(one.owner) ?? new Map<string, Sought<Owner>>();
      known.set(one.owner, mine);
      const same = mine.get(one.said + one.tail);
      if (same) same.shortest = Math.min(same.shortest, one.shortest);
      else mine.set(one.said + one.tail, one);
    }
    const all = [...known.values()].flatMap((mine) => [...mine.values()]);
    this.#keySize = all.reduce((least, { said }) => Math.min(least, said.length), MAX_KEY);
    this.#longest = all.reduce((most, { said, tail }) => Math.max(most, said.length + tail.length), 0);
    for (const one of all) {
      const { said } = one;
      const sum = (size: number, base: number) => {
        let out = 0;
        for (let i = size - 1; i >= 0; i--)
          out = (Math.imul(out, base) + (SAME[said.charCodeAt(i)] as number) + 1) | 0;
        return out;
      };
      const size = said.length;
      const key = sum(this.#keySize, A);
      const needles = this.#needles.get(key) ?? [];
      const powers = { powerA: power(A, size), powerB: power(B, size) };
      needles.push({ ...one, ...powers, size, a: sum(size, A), b: sum(size, B) });
      this.#needles.set(key, needles);
      this.#isKey[slotOf(key)] = 1;
    }
  }

  /** Every copy in `text` of a secret whose owner `counts`. Those of one secret that overlap are mostly one. */
  find(text: Uint8Array, counts: (owner: Owner) => boolean): Copy<Owner>[] {
    const search = this.search(counts);
    const copies: Copy<Owner>[] = [];
    for (let from = 0; from < text.length; from += STEP)
      copies.push(...search.push(text.subarray(from, from + STEP)).copies);
    return copies;
  }

  /** The same for a text that comes in pieces. What can no longer be the start of a copy is `clear` to go on. */
  search(counts: (owner: Owner) => boolean) {
    let held: Buffer = Buffer.alloc(0);
    let from = 0;
    return {
      push: (piece: Uint8Array): { copies: Copy<Owner>[]; clear: Buffer } => {
        const text = Buffer.concat([held, piece]);
        const { copies, open } = this.#findIn(text, counts);
        for (const copy of copies) [copy.start, copy.end] = [copy.start + from, copy.end + from];
        const most = Math.max(MAX_COPY, MAX_STRETCH * this.#longest);
        const clear = text.subarray(0, Math.max(open, text.length - most));
        held = text.subarray(clear.length);
        from += clear.length;
        return { copies, clear };
      },
      end: () => held,
    };
  }

  /** What comes after `text` may still finish a copy that starts at `open` or later. */
  #findIn(text: Uint8Array, counts: (owner: Owner) => boolean): { copies: Copy<Owner>[]; open: number } {
    if (shared.size < text.length) shared = new Reading(Math.max(text.length, 2 * shared.size));
    const reading = shared;
    const keySize = this.#keySize;
    const powerA = power(A, keySize);
    const copies: Copy<Owner>[] = [];
    const latest = new Map<Owner, Copy<Owner>>();
    let open = -1;
    let node = 0;
    reading.begin(text.length);
    for (let at = text.length - 1; at >= 0; at--) {
      node = reading.read(text[at] as number, at, node);
      const length = reading.length[node] as number;
      if (open < 0 && length >= this.#longest + HALF_ESCAPE) open = at;
      if (length < keySize) continue;
      const key = reading.key(node, keySize, powerA);
      if (!this.#isKey[slotOf(key)]) continue;
      for (const needle of this.#needles.get(key) ?? []) {
        const end = reading.endOf(node, needle);
        const { owner, encoding, shortest } = needle;
        if (end - at < shortest || !counts(owner)) continue;
        const last = latest.get(owner);
        if (last && last.start < end) {
          last.start = at;
          last.end = Math.max(last.end, end);
        } else {
          const copy = { owner, encoding, start: at, end };
          latest.set(owner, copy);
          copies.push(copy);
        }
      }
    }
    for (const copy of copies) copy.encoding = nameOf(copy.encoding, text.subarray(copy.start, copy.end));
    return { copies: copies.reverse(), open: Math.max(0, open) };
  }
}

const ESCAPE = /%[\da-f]{2}|%u[\da-f]{4}|\\(?:["\\/bfnrt]|u[\da-f]{4})/i;

/** What to call a copy that reads `text`, of a way to write the secret that is itself `encoding`. */
function nameOf(encoding: ExfilEncoding, text: Uint8Array): ExfilEncoding {
  if (/^(?:hex|base64)/.test(encoding)) return encoding;
  const copy = Buffer.from(text).toString("latin1");
  if (!ESCAPE.test(copy)) return encoding;
  if (!copy.includes("%")) return "json_escaped";
  const once = copy.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  return ESCAPE.test(once) ? "double_url_encoded" : "url_encoded";
}
