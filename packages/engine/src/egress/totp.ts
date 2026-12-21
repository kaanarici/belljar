// SPDX-License-Identifier: Apache-2.0
import { createHmac } from "node:crypto";
import { SecretVaultError } from "@belljar/contracts";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** RFC 6238 defaults that every mainstream authenticator uses. */
export const TOTP_PERIOD_MS = 30_000;
const TOTP_DIGITS = 6;

/** Decodes an RFC 4648 base32 string (case-insensitive; spaces, dashes, and `=` padding ignored). */
export function decodeBase32(input: string): Buffer {
  const clean = input.replace(/[\s=-]/g, "").toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of clean) {
    const v = BASE32_ALPHABET.indexOf(ch);
    if (v === -1) throw new SecretVaultError("invalid_secret", "TOTP seed is not valid base32");
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (HMAC-SHA1, 30s period, 6 digits) for `key` at `timeMs`. */
export function generateTotp(key: Uint8Array, timeMs: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / TOTP_PERIOD_MS)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}
