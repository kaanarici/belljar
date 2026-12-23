// SPDX-License-Identifier: Apache-2.0
// One-time codes, as an authenticator app makes them (RFC 6238) from the otpauth:// address in a site's QR code.
import { createHmac } from "node:crypto";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function fromBase32(text: string): Buffer {
  const bits = [...text.toUpperCase().replace(/[\s=-]/g, "")]
    .map((letter) => {
      const at = LETTERS.indexOf(letter);
      if (at < 0) throw new Error(`Not a letter of a one-time code's key: ${letter}`);
      return at.toString(2).padStart(5, "0");
    })
    .join("");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}

export interface Codes {
  readonly digits: number;
  now(): string;
}

/** Nothing if the text is not the address of an authenticator. */
export function codesOf(text: string): Codes | undefined {
  if (!text.startsWith("otpauth://")) return undefined;
  const { host, searchParams } = new URL(text);
  if (host !== "totp")
    throw new Error("Only one-time codes that go by the clock are known: otpauth://totp/…");
  const key = fromBase32(searchParams.get("secret") ?? "");
  if (!key.length) throw new Error("The otpauth:// address has no secret in it");
  const digits = Number(searchParams.get("digits") ?? 6);
  const seconds = Number(searchParams.get("period") ?? 30);
  const algorithm = searchParams.get("algorithm") ?? "SHA1";
  return {
    digits,
    now() {
      const count = Buffer.alloc(8);
      count.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / seconds)));
      const mac = createHmac(algorithm, key).update(count).digest();
      const from = (mac.at(-1) ?? 0) & 15;
      return String((mac.readUInt32BE(from) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
    },
  };
}
