// SPDX-License-Identifier: Apache-2.0
// The one definition of a copy of a secret, for blocking and for redaction. SECURITY.md states it in words:
// `buildNeedles` is how the text may be written, `readEscapes` how each character of that may be escaped.
import type * as Contracts from "@belljar/contracts";

interface Needle {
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
  const variants = [
    value.replace(/\r\n?|\n/g, "\r\n"),
    value.replace(/\r\n?|\n/g, "\n"),
    value.replace(/[\r\n]/g, ""),
    value.replace(/[\t\r\n]/g, ""),
    value.trim(),
    value.replace(/\s+/g, " ").trim(),
  ];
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

/** Every way to write `values` before escaping. */
function buildNeedles(...values: string[]): Needle[] {
  const needles = new Map<string, Needle>();
  const add = (written: Buffer | string, encoding: Contracts.ExfilEncoding): void => {
    const bytes = Buffer.from(written as string);
    const key = bytes.toString("latin1");
    if (bytes.length > 0 && !needles.has(key)) needles.set(key, { bytes, encoding });
  };
  for (const text of new Set(values.flatMap(tidied))) {
    for (const bytes of charsets(text)) add(bytes, "raw");
    for (const bytes of charsets(JSON.stringify(text).slice(1, -1))) add(bytes, "json_escaped");
    add(escape(text), "url_encoded");
    for (const bytes of charsets(text))
      for (const keep of URL_WRITERS) add(percentEscape(bytes, keep).replaceAll(" ", "+"), "url_encoded");
    const path = text.replaceAll("\\", "/");
    for (const bytes of charsets(path)) add(percentEscape(bytes, PATH_WRITER), "url_encoded");
    add(path, "url_encoded");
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

/** One way to read a character: `value` is a byte, or `CODE_POINT` plus a code point from a `\u` escape. */
interface Reading {
  readonly value: number;
  readonly length: number;
  /** How many escapes deep. */
  rounds: number;
}

/** Every reading of each `%` and `\` that has more than one. Any other place reads only as its own byte. */
export interface Escapes {
  /** Where they are, last first. */
  readonly places: readonly number[];
  /** By place, the index of its readings in `readings`; 0 for a place with none. */
  readonly index: Uint32Array;
  readonly readings: ReadonlyArray<readonly Reading[]>;
}

const CODE_POINT = 0x100;
const MAX_ROUNDS = 4;
/** The longest a character gets: a surrogate pair as `\uXXXX\uXXXX`, each character of that as `\uXXXX`, and so on. */
const MAX_CHARACTER = 12 * 6 ** (MAX_ROUNDS - 1);
const PERCENT = 0x25;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
const JSON_ESCAPES = new Map(
  [...'"\\/bfnrt'].map((ch, i) => [ch.charCodeAt(0), '"\\/\b\f\n\r\t'.charCodeAt(i)]),
);
const AS_IS = Array.from({ length: 256 }, (_, value): readonly Reading[] => [
  { value, length: 1, rounds: 0 },
]);
const NOTHING: readonly Reading[] = [];
const NO_ESCAPES: Escapes = { places: [], index: new Uint32Array(), readings: [] };

function hexDigit(value: number): number {
  if (value >= 0x30 && value <= 0x39) return value - 0x30;
  const lower = value | 0x20;
  return value < CODE_POINT && lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** Finds every escape in `bytes`, wherever it starts and whatever stands before it, up to `MAX_ROUNDS` deep. */
export function readEscapes(bytes: Buffer): Escapes {
  if (!bytes.includes(PERCENT) && !bytes.includes(BACKSLASH)) return NO_ESCAPES;
  const places: number[] = [];
  const index = new Uint32Array(bytes.length);
  const readings: Reading[][] = [[]];
  const readingsAt = (at: number): readonly Reading[] =>
    at >= bytes.length
      ? NOTHING
      : index[at]
        ? (readings[index[at] as number] as Reading[])
        : (AS_IS[bytes[at] as number] as readonly Reading[]);
  let found: Reading[] = [];
  let pending: Reading[] = [];
  const add = (value: number, length: number, rounds: number): void => {
    if (rounds > MAX_ROUNDS) return;
    const known = found.find((r) => r.value === value && r.length === length);
    if (known && known.rounds <= rounds) return;
    const reading = known ?? { value, length, rounds };
    reading.rounds = rounds;
    if (!known) found.push(reading);
    pending.push(reading);
  };
  /** Reads `count` hex digits from `at` on, then adds the byte (`%HH`) or code point (`\uHHHH`) they name. */
  const hex = (
    start: number,
    at: number,
    count: number,
    value: number,
    rounds: number,
    byte: boolean,
  ): void => {
    if (count === 0) {
      add(byte || value < 0x80 ? value : CODE_POINT + value, at - start, rounds + 1);
      return;
    }
    for (const digit of readingsAt(at)) {
      const n = hexDigit(digit.value);
      if (n >= 0)
        hex(start, at + digit.length, count - 1, value * 16 + n, Math.max(rounds, digit.rounds), byte);
    }
  };
  let backslashes = 0;
  for (let p = bytes.length - 1; p >= 0; p--) {
    const byte = bytes[p] as number;
    backslashes = byte === BACKSLASH ? backslashes + 1 : 0;
    if (byte !== PERCENT && byte !== BACKSLASH) continue;
    // One character uses at most 2 ** MAX_ROUNDS backslashes, so deep in a long run every place reads the same.
    if (backslashes > 2 ** MAX_ROUNDS + 1) {
      places.push(p);
      index[p] = index[p + 1] as number;
      continue;
    }
    const plain = { value: byte, length: 1, rounds: 0 };
    found = [plain];
    pending = [plain];
    for (let lead = pending.pop(); lead; lead = pending.pop()) {
      const at = p + lead.length;
      const { value, rounds } = lead;
      if (rounds < MAX_ROUNDS && (value === PERCENT || value === BACKSLASH)) {
        if (value === PERCENT) hex(p, at, 2, 0, rounds, true);
        for (const next of readingsAt(at)) {
          const deepest = Math.max(rounds, next.rounds);
          if (next.value === LOWER_U) hex(p, at + next.length, 4, 0, deepest, false);
          const named = value === BACKSLASH ? JSON_ESCAPES.get(next.value) : undefined;
          if (named !== undefined) add(named, lead.length + next.length, deepest + 1);
        }
      }
      // A character above U+FFFF is two `\u` escapes.
      const high = value - CODE_POINT - 0xd800;
      if (high < 0 || high > 0x3ff) continue;
      for (const half of readingsAt(at)) {
        const low = half.value - CODE_POINT - 0xdc00;
        if (low >= 0 && low <= 0x3ff)
          add(
            CODE_POINT + 0x10000 + high * 0x400 + low,
            lead.length + half.length,
            Math.max(rounds, half.rounds),
          );
      }
    }
    if (found.length === 1) continue;
    places.push(p);
    index[p] = readings.length;
    readings.push(found);
  }
  return { places, index, readings };
}

const ONE_BYTE = Array.from({ length: CODE_POINT }, (_, value) => [Uint8Array.of(value)]);

/** The bytes a reading may stand for: a code point is UTF-8, or one byte where it fits. */
function spelled(value: number): readonly Uint8Array[] {
  if (value < CODE_POINT) return ONE_BYTE[value] as readonly Uint8Array[];
  const point = value - CODE_POINT;
  const utf8 = Buffer.from(String.fromCodePoint(point));
  return point <= 0xff ? [utf8, Uint8Array.of(point)] : [utf8];
}

const NO_NEEDLES: readonly Needle[] = [];

/** Escapes to look into for one text before giving up on it. Only text made to be slow to read gets near this. */
const MIN_EFFORT = 250_000;

interface Search {
  /** By needle, places in the text and the needle that lead nowhere. */
  readonly dead: Map<Needle, Set<number>>;
  effort: number;
}

export interface Copy {
  readonly start: number;
  readonly end: number;
  readonly encoding: Contracts.ExfilEncoding;
}

function startsWith(bytes: Uint8Array, part: Uint8Array, at: number): boolean {
  for (let i = 0; i < part.length; i++) if (bytes[at + i] !== part[i]) return false;
  return true;
}

/** Finds copies of one secret. */
export class SecretMatcher {
  /** Bytes in the longest way to write the secret. */
  readonly longest: number;
  readonly #needles: readonly Needle[];
  /** Needles by first byte, and places inside needles by the byte there and the one before it. */
  readonly #first = new Map<number, Needle[]>();
  readonly #inside = new Map<number, Array<{ needle: Needle; index: number }>>();
  /** Which byte pairs occur at all, so that almost every escape in ordinary traffic is dismissed by one lookup. */
  readonly #pairs = new Uint8Array(2 ** 16);

  constructor(...values: string[]) {
    this.#needles = buildNeedles(...values);
    this.longest = Math.max(...this.#needles.map((n) => n.bytes.length));
    for (const needle of this.#needles) {
      const { bytes } = needle;
      const first = bytes[0] as number;
      this.#first.set(first, [...(this.#first.get(first) ?? []), needle]);
      for (let index = 1; index < bytes.length; index++) {
        const pair = (bytes[index - 1] as number) * 256 + (bytes[index] as number);
        this.#pairs[pair] = 1;
        const places = this.#inside.get(pair);
        if (places) places.push({ needle, index });
        else this.#inside.set(pair, [{ needle, index }]);
      }
    }
  }

  /** Every copy, or all of `bytes` as one `unscannable` copy when reading it takes too long. */
  *copies(bytes: Buffer, escapes: Escapes): Generator<Copy> {
    for (const { bytes: needle, encoding } of this.#needles)
      for (let i = bytes.indexOf(needle); i !== -1; i = bytes.indexOf(needle, i + 1))
        yield { start: i, end: i + needle.length, encoding };
    // Any other copy has a first escaped character, and what comes before that is written as it is.
    const search: Search = { dead: new Map(), effort: MIN_EFFORT + bytes.length / 8 };
    for (const p of escapes.places) {
      for (const reading of escapes.readings[escapes.index[p] as number] as readonly Reading[]) {
        if (reading.rounds === 0) continue;
        for (const part of spelled(reading.value)) {
          const byte = part[0] as number;
          for (const needle of this.#first.get(byte) ?? NO_NEEDLES) {
            const copy = finish(bytes, escapes, needle, 0, p, reading, part, search);
            if (copy) yield copy;
          }
          const pair = p === 0 ? 0 : (bytes[p - 1] as number) * 256 + byte;
          if (!this.#pairs[pair]) continue;
          for (const { needle, index } of this.#inside.get(pair) ?? []) {
            const copy = finish(bytes, escapes, needle, index, p, reading, part, search);
            if (copy) yield copy;
          }
        }
      }
      if (search.effort <= 0) {
        yield { start: 0, end: bytes.length, encoding: "unscannable" };
        return;
      }
    }
  }
}

/** The copy of `needle` whose character at `index` is `reading`, at `p`, if the rest is there too. */
function finish(
  bytes: Buffer,
  escapes: Escapes,
  needle: Needle,
  index: number,
  p: number,
  reading: Reading,
  part: Uint8Array,
  search: Search,
): Copy | null {
  const start = p - index;
  if (start < 0 || !startsWith(needle.bytes, part, index)) return null;
  for (let i = index - 1; i >= 0; i--) if (bytes[start + i] !== needle.bytes[i]) return null;
  const known = search.dead.get(needle) ?? new Set();
  search.dead.set(needle, known);
  const rest = follow(bytes, escapes, needle.bytes, p + reading.length, index + part.length, known, search);
  if (!rest) return null;
  const rounds = Math.max(reading.rounds, rest.rounds);
  return { start, end: rest.end, encoding: copyEncoding(needle, rounds, bytes.subarray(start, rest.end)) };
}

/** Reads the rest of `needle` from `index` on. */
function follow(
  bytes: Buffer,
  escapes: Escapes,
  needle: Buffer,
  from: number,
  index: number,
  dead: Set<number>,
  search: Search,
): { end: number; rounds: number } | null {
  const branches = [{ at: from, i: index, rounds: 0 }];
  const tried: number[] = [];
  for (let branch = branches.pop(); branch; branch = branches.pop()) {
    let { at, i } = branch;
    while (i < needle.length && !escapes.index[at] && bytes[at] === needle[i]) {
      at++;
      i++;
    }
    if (i === needle.length) {
      for (const place of tried) dead.delete(place);
      return { end: at, rounds: branch.rounds };
    }
    if (!escapes.index[at]) continue;
    const place = at * (needle.length + 1) + i;
    if (dead.has(place)) continue;
    dead.add(place);
    tried.push(place);
    if (search.effort-- <= 0) return null;
    for (const reading of escapes.readings[escapes.index[at] as number] as readonly Reading[])
      for (const part of spelled(reading.value))
        if (startsWith(needle, part, i))
          branches.push({
            at: at + reading.length,
            i: i + part.length,
            rounds: Math.max(branch.rounds, reading.rounds),
          });
  }
  return null;
}

/**
 * How much of a body's `bytes` can be forwarded before more arrives: everything before the first place a copy of
 * at most `longest` characters could start and still be unfinished.
 */
export function settledLength(bytes: Buffer, escapes: Escapes, longest: number): number {
  // The last character may itself be cut off, so anything this close to the end counts as the end.
  const edge = Math.max(0, bytes.length - MAX_CHARACTER);
  const steps = new Map<number, number>();
  let settled = edge;
  for (let p = edge - 1; p >= 0 && p >= settled - MAX_CHARACTER; p--) {
    let fewest = Number.POSITIVE_INFINITY;
    for (const { length } of escapes.index[p]
      ? (escapes.readings[escapes.index[p] as number] as readonly Reading[])
      : (AS_IS[bytes[p] as number] as readonly Reading[]))
      fewest = Math.min(fewest, 1 + (p + length >= edge ? 0 : (steps.get(p + length) as number)));
    steps.set(p, fewest);
    if (fewest <= longest) settled = p;
  }
  return settled;
}

function copyEncoding(needle: Needle, rounds: number, copy: Buffer): Contracts.ExfilEncoding {
  const { encoding } = needle;
  if (encoding === "hex" || encoding.startsWith("base64")) return encoding;
  if (!copy.includes(PERCENT)) return "json_escaped";
  return rounds > 1 || encoding !== "raw" ? "double_url_encoded" : "url_encoded";
}
