// SPDX-License-Identifier: Apache-2.0
// Finds a secret where a person still reads it: in capitals, in groups, with a character nobody sees, or cut off.

/** Shorter beginnings of a secret are too common. */
const MIN_CUT_LENGTH = 6;
/** What a reader skips: "482-913", "482 913" and "482913" are one code. */
const UNREAD = /[\s\u00ad\u200b-\u200f\u2060-\u2064\ufeff\p{Pd}]/gu;

const ELLIPSIS = /…|\.{3}/;

export const dense = (text: string): string => text.replace(UNREAD, "").toLowerCase();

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

export class Needles {
  readonly #texts: readonly string[];

  constructor(texts: Iterable<string>) {
    this.#texts = [...new Set([...texts].map(dense))].filter(Boolean);
  }

  /** Where they are in a text that is `dense`: whole, or cut off by an ellipsis. */
  find(text: string): [from: number, to: number][] {
    const found: [number, number][] = [];
    for (const needle of this.#texts)
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1))
        found.push([at, at + needle.length]);
    let before = 0;
    for (const { index } of text.matchAll(new RegExp(ELLIPSIS, "g"))) {
      const end = text.slice(Math.max(0, index - MIN_CUT_LENGTH), index);
      for (const needle of end.length < MIN_CUT_LENGTH ? [] : this.#texts) {
        // One without an ellipsis does not reach back over the last one, however long it is.
        const room = index - (ELLIPSIS.test(needle) ? 0 : before);
        // The longest beginning of it that the text has there. One that is not cut was found above.
        let at = Math.min(needle.length - 1, room) - MIN_CUT_LENGTH;
        while (at >= 0) {
          at = needle.lastIndexOf(end, at);
          if (at < 0 || text.endsWith(needle.slice(0, at), index - MIN_CUT_LENGTH)) break;
          at--;
        }
        if (at >= 0) found.push([index - MIN_CUT_LENGTH - at, index]);
      }
      before = index + 1;
    }
    return found;
  }
  isIn(texts: readonly string[]): boolean {
    return this.find(dense(texts.join(""))).length > 0;
  }
}
