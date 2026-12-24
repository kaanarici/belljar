// SPDX-License-Identifier: Apache-2.0
// Every way in which a site may write a text that it was given: as JSON, HTML, an address or base64, by whatever
// library, one inside another, in capitals or not. Bodies are looked through one character a byte.
// A site may also send what takes long to look through. So nothing here repeats without end, and no two ways of a
// character match the same text.

const NAMES: Record<string, string> = { "<": "lt", ">": "gt", '"': "quot", "'": "apos" };
/** In front of what is written as \u0026, itself in JSON or not. */
const SLASHES = String.raw`\\{1,8}`;
/** In front of a byte in an address, itself in an address or not. */
const PERCENT = "%(?:25){0,3}";
/** An & of HTML, itself in HTML or not, written in any way. */
const AMP = `(?:&|${SLASHES}(?:u00|x)26|${PERCENT}26)(?:amp;|#38;|#x26;){0,3}`;

const quoted = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
const hex = (code: number, length = 0) => code.toString(16).padStart(length, "0");

/** By its number: \u0026, \u{26}, \x26, %26, &#38;. */
function inNumbers(char: string): string[] {
  const code = char.codePointAt(0) ?? 0;
  const units = char.split("").map((unit) => `${SLASHES}u${hex(unit.charCodeAt(0), 4)}`);
  const name = NAMES[char];
  return [
    units.join(""),
    String.raw`${SLASHES}u\{0{0,6}${hex(code)}\}`,
    ...(code < 256 ? [`${SLASHES}x${hex(code, 2)}`] : []),
    [...Buffer.from(char)].map((byte) => PERCENT + hex(byte, 2)).join(""),
    `${AMP}(?:#0{0,6}${code}|#x0{0,6}${hex(code)}${name ? `|${name}` : ""});?`,
  ];
}
/** A character, or some \ in a row. */
function waysOf(char: string): string {
  if (char === "&") return AMP;
  if (char.startsWith("\\"))
    return `(?:${String.raw`\\{${char.length},${char.length * 8}}`}|(?:${inNumbers("\\").join("|")}){${char.length}})`;
  const cases = [...new Set([char.toLowerCase(), char.toUpperCase()])];
  // The search makes no difference between a letter and its capital, but it does between their bytes and numbers.
  const itself = [char, ...cases.map((one) => Buffer.from(one).toString("latin1"))];
  const ways = [...itself.map((one) => quoted(one.toLowerCase())), ...cases.flatMap(inNumbers)];
  if (char === " ") ways.push(String.raw`\+`);
  if (/["'/]/.test(char)) ways.push(SLASHES + quoted(char));
  return `(?:${[...new Set(ways)].join("|")})`;
}

/** Whatever is before it: three ways, as three bytes make four letters. A letter that is only in part its own is left. */
function inBase64(bytes: Buffer): string[] {
  return [0, 1, 2].map((before) => {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64");
    return text
      .slice(before && before + 1, Math.floor(((before + bytes.length) * 8) / 6))
      .replace(/[+/]/g, (one) =>
        one === "+" ? `(?:[+-]|${SLASHES}u002b|${PERCENT}2b)` : String.raw`(?:\\{0,8}\/|_|${PERCENT}2f)`,
      );
  });
}

export function spellingsOf(value: string): readonly RegExp[] {
  const bytes = Buffer.from(value);
  const text = (value.match(/\\+|[^\\]/gu) ?? []).map(waysOf).join("");
  return [new RegExp(`${text}|${bytes.toString("hex")}`, "gi"), new RegExp(inBase64(bytes).join("|"), "g")];
}
