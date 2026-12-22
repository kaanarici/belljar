// SPDX-License-Identifier: Apache-2.0
// Encoded-secret needle generation for outbound tripwire scanning and snapshot/body redaction.
import type * as Contracts from "@belljar/contracts";

export interface Needle {
  readonly text: string;
  readonly bytes: Buffer;
  readonly encoding: Contracts.ExfilEncoding;
}

export function lowerHex(text: string): string {
  return text.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
}

/** Percent-encodes non-printable/non-ASCII bytes and `reserved`, as a browser serializes a URL part. */
export function percentEncode(value: string, reserved: string): string {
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
 * Base64 of the secret at each of the three byte alignments it can take inside a larger encoded blob
 * (e.g. `Basic base64(user:secret)`), keeping only the characters derived from secret bytes alone.
 */
export function base64Windows(bytes: Buffer, encoding: "base64" | "base64url"): string[] {
  const windows: string[] = [];
  for (let pad = 0; pad < 3; pad++) {
    const encoded = Buffer.concat([Buffer.alloc(pad), bytes]).toString(encoding);
    windows.push(encoded.slice(Math.ceil((pad * 8) / 6), Math.floor(((pad + bytes.length) * 8) / 6)));
  }
  return windows;
}

export function buildNeedles(value: string): Needle[] {
  const needles: Needle[] = [];
  const add = (text: string, encoding: Contracts.ExfilEncoding): void => {
    if (text.length > 0 && !needles.some((n) => n.text === text))
      needles.push({ text, bytes: Buffer.from(text, "utf8"), encoding });
  };
  add(value, "raw");
  const once = encodeURIComponent(value);
  add(once, "url_encoded");
  add(lowerHex(once), "url_encoded");
  add(new URLSearchParams({ v: value }).toString().slice(2), "url_encoded");
  // WHATWG URL path and special-scheme query serializations: what Chrome actually puts on the wire.
  add(percentEncode(value, '"#<>?`{}'), "url_encoded");
  add(percentEncode(value, `"#<>'`), "url_encoded");
  const twice = encodeURIComponent(once);
  add(twice, "double_url_encoded");
  add(lowerHex(twice), "double_url_encoded");
  const bytes = Buffer.from(value, "utf8");
  for (const window of base64Windows(bytes, "base64")) add(window, "base64");
  for (const window of base64Windows(bytes, "base64url")) add(window, "base64url");
  return needles;
}
