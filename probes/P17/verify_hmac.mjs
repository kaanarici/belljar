// Independent Node.js HMAC-SHA256 raw-body webhook verifier (R16).
// Usage: node verify_hmac.mjs <rawBodyFile> <timestamp> <signatureHeader> <secret>
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const [rawBodyFile, timestamp, signatureHeader, secret] = process.argv.slice(2);
if (!rawBodyFile || !timestamp || !signatureHeader || !secret) {
  console.error("usage: node verify_hmac.mjs <rawBodyFile> <timestamp> <signatureHeader> <secret>");
  process.exit(2);
}

const rawBody = readFileSync(rawBodyFile);
const prefix = Buffer.from(`${timestamp}.`, "utf8");
const signedBytes = Buffer.concat([prefix, rawBody]);
const expectedHex = createHmac("sha256", Buffer.from(secret, "utf8")).update(signedBytes).digest("hex");

const match = /^v1=([0-9a-f]{64})$/.exec(signatureHeader.trim());
if (!match) {
  console.log(JSON.stringify({ verifier: "node", ok: false, reason: "bad_header_format", rawBytes: rawBody.length }));
  process.exit(1);
}

const provided = Buffer.from(match[1], "hex");
const expected = Buffer.from(expectedHex, "hex");
const ok = provided.length === expected.length && timingSafeEqual(provided, expected);
console.log(JSON.stringify({ verifier: "node", ok, rawBytes: rawBody.length }));
process.exit(ok ? 0 : 1);
