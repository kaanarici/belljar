// SPDX-License-Identifier: Apache-2.0
// Finds copies of a secret in outbound bytes and in text to redact. SECURITY.md states which copies count.
import type * as Contracts from "@belljar/contracts";

export interface Needle {
  readonly bytes: Buffer;
  readonly encoding: Contracts.ExfilEncoding;
}

/** Percent-encodes non-printable/non-ASCII bytes and `reserved`, as a browser serializes a URL part. */
function percentEncode(value: string, reserved: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    out +=
      byte < 0x21 || byte > 0x7e || reserved.includes(ch)
        ? `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
        : ch;
  }
  return out;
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

/** Every form of `values` to look for in each layer of `unescapeLayers`, which undoes any further escaping. */
export function buildNeedles(...values: string[]): Needle[] {
  const needles: Needle[] = [];
  const add = (bytes: Buffer, encoding: Contracts.ExfilEncoding): void => {
    if (bytes.length > 0 && !needles.some((n) => n.bytes.equals(bytes))) needles.push({ bytes, encoding });
  };
  for (const value of values) {
    add(Buffer.from(value), "raw");
    // `btoa` and `escape` write U+0080 to U+00FF as single bytes.
    if ([...value].every((ch) => ch <= "\u00ff")) add(Buffer.from(value, "latin1"), "raw");
    add(Buffer.from(encodeURIComponent(value)), "url_encoded");
    add(Buffer.from(new URLSearchParams({ v: value }).toString().slice(2)), "url_encoded");
    add(Buffer.from(value.replaceAll(" ", "+")), "url_encoded");
    // WHATWG URL path and special-scheme query serializations: what Chrome actually puts on the wire.
    add(Buffer.from(percentEncode(value, '"#<>?`{}')), "url_encoded");
    add(Buffer.from(percentEncode(value, `"#<>'`)), "url_encoded");
    add(Buffer.from(JSON.stringify(value).slice(1, -1)), "json_escaped");
  }
  const texts = [...needles];
  for (const { bytes } of texts) {
    for (const encoding of ["base64", "base64url"] as const)
      for (const window of base64Windows(bytes, encoding)) add(Buffer.from(window), encoding);
    const hex = bytes.toString("hex");
    add(Buffer.from(hex), "hex");
    add(Buffer.from(hex.toUpperCase()), "hex");
  }
  // Undoing the escapes around a secret that itself holds `%25` or `\n` undoes those too.
  for (const { bytes } of texts) for (const layer of unescapeLayers(bytes)) add(layer.bytes, "raw");
  return needles;
}

/** The scanned bytes after some rounds of unescaping. */
export interface Layer {
  readonly bytes: Buffer;
  /** Where each byte (and the end) began in the original bytes; absent on the original itself. */
  readonly at?: Uint32Array;
}

const MAX_ESCAPE_ROUNDS = 4;
const PERCENT = 0x25;
const BACKSLASH = 0x5c;
const JSON_ESCAPES = new Map(
  [...'"\\/bfnrt'].map((ch, i) => [ch.charCodeAt(0), '"\\/\b\f\n\r\t'.charCodeAt(i)]),
);

/** Value of `count` hex digits at `from`, or -1. */
function hexAt(bytes: Buffer, from: number, count: number): number {
  let value = 0;
  for (let i = from; i < from + count; i++) {
    const c = bytes[i] ?? 0;
    const lower = c | 0x20;
    const digit = c >= 0x30 && c <= 0x39 ? c - 0x30 : lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

/** Undoes one round of percent and JSON string escapes, or returns `null` when there are none. */
function unescapeOnce({ bytes: src, at: from }: Layer): Layer | null {
  if (!src.includes(PERCENT) && !src.includes(BACKSLASH)) return null;
  const bytes = Buffer.allocUnsafe(src.length);
  const at = new Uint32Array(src.length + 1);
  let n = 0;
  let i = 0;
  while (i < src.length) {
    const byte = src[i] as number;
    at[n] = from?.[i] ?? i;
    if (byte === PERCENT || byte === BACKSLASH) {
      const next = src[i + 1] ?? 0;
      const unit = next === 0x75 ? hexAt(src, i + 2, 4) : -1;
      if (unit >= 0) {
        const low =
          unit >= 0xd800 && unit < 0xdc00 && src[i + 6] === byte && src[i + 7] === 0x75
            ? hexAt(src, i + 8, 4)
            : -1;
        const pair = low >= 0xdc00 && low < 0xe000;
        const start = at[n] as number;
        const end = n + bytes.write(pair ? String.fromCharCode(unit, low) : String.fromCharCode(unit), n);
        at.fill(start, n, end);
        n = end;
        i += pair ? 12 : 6;
        continue;
      }
      const plain = byte === PERCENT ? hexAt(src, i + 1, 2) : (JSON_ESCAPES.get(next) ?? -1);
      if (plain >= 0) {
        bytes[n++] = plain;
        i += byte === PERCENT ? 3 : 2;
        continue;
      }
    }
    bytes[n++] = byte;
    i++;
  }
  if (n === src.length) return null;
  at[n] = from?.[i] ?? i;
  return { bytes: bytes.subarray(0, n), at: at.subarray(0, n + 1) };
}

/** `raw`, then what each round of unescaping leaves, until nothing changes or the round limit. */
export function unescapeLayers(raw: Buffer): Layer[] {
  const layers: Layer[] = [{ bytes: raw }];
  for (let layer: Layer | null = { bytes: raw }; layer && layers.length <= MAX_ESCAPE_ROUNDS; ) {
    layer = unescapeOnce(layer);
    if (layer) layers.push(layer);
  }
  return layers;
}

/** Original offset of `index` in `layer`. */
export function originalOffset(layer: Layer, index: number): number {
  return layer.at ? (layer.at[index] as number) : index;
}

/** What to call `needle` found `rounds` escapes deep, where `original` is the copy as it was sent. */
export function copyEncoding(needle: Needle, rounds: number, original: Buffer): Contracts.ExfilEncoding {
  const { encoding } = needle;
  if (rounds === 0 || encoding === "hex" || encoding.startsWith("base64")) return encoding;
  if (!original.includes(PERCENT)) return "json_escaped";
  return rounds > 1 || encoding !== "raw" ? "double_url_encoded" : "url_encoded";
}
