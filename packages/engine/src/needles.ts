// SPDX-License-Identifier: Apache-2.0
// Finds a secret where a person still reads it: in capitals, in groups, with a character nobody sees, or cut off.

/** Shorter beginnings of a secret are too common, and so is a shorter secret without what a reader skips. */
export const MIN_READABLE = 6;
/**
 * What a reader skips: "482-913", "482 913" and "4 | 8 | 2 | 9 | 1 | 3" are one code. U+E000 and U+E001 stand for
 * line breaks and spaces of a `<pre>` in a snapshot.
 */
const UNREAD = /[\s\p{Pd}\u2212\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\ue000\ue001|]|\u0307/gu;
const ELLIPSES = /…|\.(?=\.\.)/g;

/** Capitals and back, so that "ß" and "SS" are one, and so are the four letters i of Turkish. */
export const dense = (text: string): string =>
  text.toUpperCase().toLowerCase().replaceAll("ς", "σ").replace(UNREAD, "");

/** Where in a text each character of its `dense` form stands. */
export function densePlaces(text: string): number[] {
  const places: number[] = [];
  let at = 0;
  for (const char of text) {
    for (let i = dense(char).length; i > 0; i--) places.push(at);
    at += char.length;
  }
  return places;
}

export interface Found {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

class Needle {
  #repeats?: Int32Array;
  constructor(
    readonly text: string,
    readonly name: string,
  ) {}

  /** For each place in it, how much of its beginning comes again there. */
  get repeats(): Int32Array {
    if (this.#repeats) return this.#repeats;
    const { text } = this;
    const repeats = new Int32Array(text.length);
    for (let i = 1, from = 0, to = 0; i < text.length; i++) {
      let length = i < to ? Math.min(to - i, repeats[i - from] ?? 0) : 0;
      while (i + length < text.length && text.charCodeAt(length) === text.charCodeAt(i + length)) length++;
      repeats[i] = length;
      if (i + length > to) [from, to] = [i, i + length];
    }
    this.#repeats = repeats;
    return repeats;
  }
}

export class Needles {
  /** By how they begin. */
  readonly #byHead = new Map<string, Needle[]>();
  readonly #short: Needle[] = [];

  /** What secrets look like, and whose looks they are. */
  constructor(looks: Iterable<readonly [text: string, name: string]>) {
    const names = new Map<string, string>();
    for (const [look, name] of looks) names.set(dense(look), names.get(dense(look)) ?? name);
    for (const [text, name] of names) {
      const head = text.slice(0, MIN_READABLE);
      const needle = new Needle(text, name);
      if (head.length < MIN_READABLE) this.#short.push(needle);
      else if (!this.#byHead.get(head)?.push(needle)) this.#byHead.set(head, [needle]);
    }
  }

  /**
   * Where they are in a text that is `dense`: whole, or cut off by an ellipsis. One pass finds all of them, and no
   * character is compared twice with the same one, so no page can make it slow.
   */
  find(text: string): Found[] {
    const found: Found[] = [];
    for (const { text: needle, name } of this.#short)
      for (let at = needle ? text.indexOf(needle) : -1; at !== -1; at = text.indexOf(needle, at + 1))
        found.push({ name, from: at, to: at + needle.length });
    if (!this.#byHead.size) return found;
    const ellipses = Array.from(text.matchAll(ELLIPSES), ({ index }) => index);
    /** The stretch of each that reaches furthest: what the text has there is known. */
    const known = new Map<Needle, { readonly from: number; readonly to: number }>();
    for (let from = 0; from + MIN_READABLE <= text.length; from++)
      for (const needle of this.#byHead.get(text.slice(from, from + MIN_READABLE)) ?? []) {
        const { name, text: wanted } = needle;
        const last = known.get(needle);
        let to = from + MIN_READABLE;
        const again = last && from < last.to ? (needle.repeats[from - last.from] ?? 0) : undefined;
        if (last && again !== undefined && again < last.to - from) to = from + again;
        else {
          to = Math.max(to, last?.to ?? 0);
          while (to - from < wanted.length && text.charCodeAt(to) === wanted.charCodeAt(to - from)) to++;
          known.set(needle, { from, to });
        }
        if (to - from < wanted.length) to = lastUpTo(to, ellipses);
        if (to - from >= MIN_READABLE) found.push({ name, from, to });
      }
    return found;
  }
  isIn(texts: readonly string[]): boolean {
    return this.find(dense(texts.join(""))).length > 0;
  }
}

/** The last of some places, in order, that is not after `limit`. */
function lastUpTo(limit: number, places: readonly number[]): number {
  let [low, high] = [0, places.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((places[middle] ?? 0) <= limit) low = middle + 1;
    else high = middle;
  }
  return places[low - 1] ?? -1;
}
