// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type ReadBoundedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "payload_too_large" | "invalid_json" };

export type BearerHeaderSource =
  | string
  | null
  | undefined
  | { headers: Headers | Record<string, string | string[] | undefined> };

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const val = Number.parseInt(part, 10);
    if (val < 0 || val > 255) return null;
    octets.push(val);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function parseIpv6Side(side: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (side === "") return [];
  const parts = side.split(":");
  const hextets: number[] = [];
  for (const [i, part] of parts.entries()) {
    if (part.includes(".")) {
      if (!allowEmbeddedIpv4 || i !== parts.length - 1) return null;
      const v4 = parseIpv4Octets(part);
      if (!v4) return null;
      hextets.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  const zoneIdx = rawIp.indexOf("%");
  const ip = zoneIdx === -1 ? rawIp : rawIp.slice(0, zoneIdx);
  if (!ip.includes(":")) return null;

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  let hextets: number[];
  if (halves.length === 2) {
    const left = parseIpv6Side(halves[0] ?? "", false);
    const right = parseIpv6Side(halves[1] ?? "", true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseIpv6Side(halves[0] ?? "", true);
    if (parsed?.length !== 8) return null;
    hextets = parsed;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const h = hextets[i] ?? 0;
    bytes[i * 2] = (h >> 8) & 0xff;
    bytes[i * 2 + 1] = h & 0xff;
  }
  return bytes;
}

function bytesAllZero(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/**
 * Returns true for loopback hostnames/addresses: `localhost`, `::1`, `[::1]`,
 * `::ffff:127.0.0.0/104` (both dotted and hex forms), `::127.0.0.0/104`, and all of `127.0.0.0/8`.
 */
export function isLoopbackHost(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  if (trimmed.length === 0) return false;

  const startsBracket = trimmed.startsWith("[");
  const endsBracket = trimmed.endsWith("]");
  if (startsBracket || endsBracket) {
    if (!startsBracket || !endsBracket) return false;
    const inner = trimmed.slice(1, -1);
    const v6 = parseIpv6Bytes(inner);
    return v6 !== null && isLoopbackIpv6Bytes(v6);
  }

  const bare = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (bare === "localhost") return true;

  const v4 = parseIpv4Octets(bare);
  if (v4) return v4[0] === 127;

  const v6 = parseIpv6Bytes(trimmed);
  return v6 !== null && isLoopbackIpv6Bytes(v6);
}

function isLoopbackIpv6Bytes(bytes: Uint8Array): boolean {
  if (bytesAllZero(bytes, 0, 15) && bytes[15] === 1) return true;
  if (bytesAllZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return bytes[12] === 127;
  }
  if (bytesAllZero(bytes, 0, 12)) {
    return bytes[12] === 127;
  }
  return false;
}

/** Reads a secret file as UTF-8, strips trailing newlines, and throws when empty unless `allowEmpty` is true. */
export function readSecretFile(filePath: string, options?: { label?: string; allowEmpty?: boolean }): string {
  const raw = readFileSync(filePath, "utf8");
  const value = raw.replace(/(?:\r?\n)+$/, "");
  if (!options?.allowEmpty && value.trim().length === 0) {
    const label = options?.label?.trim() || "Secret";
    throw new Error(`${label} file "${filePath}" is empty`);
  }
  return value;
}

/** Writes `content` to a sibling temp file with `mode` (default `0o600`) and atomically renames it into place. */
export function writeAtomicPrivateFile(filePath: string, content: string | Uint8Array, mode = 0o600): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, content, { mode, flag: "wx" });
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw error;
  }
}

function resolveAuthorizationHeader(source: BearerHeaderSource): string | undefined {
  if (source === null || source === undefined) return undefined;
  if (typeof source === "string") return source;
  const { headers } = source;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get("authorization") ?? undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  let raw = record.authorization;
  if (raw === undefined) {
    for (const [key, val] of Object.entries(record)) {
      if (key.toLowerCase() === "authorization") {
        raw = val;
        break;
      }
    }
  }
  if (Array.isArray(raw)) {
    return raw.length === 1 ? raw[0] : undefined;
  }
  return typeof raw === "string" ? raw : undefined;
}

/** Extracts a trimmed Bearer token from a raw Authorization header, Fetch Request, or Node IncomingMessage. */
export function extractBearerToken(headerOrReq: BearerHeaderSource): string | undefined {
  const header = resolveAuthorizationHeader(headerOrReq);
  if (!header) return undefined;
  const match = header.trim().match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : undefined;
}

function sha256Utf8(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Length-safe constant-time UTF-8 string comparison backed by SHA-256 + `timingSafeEqual`. */
export function constantTimeEqualUtf8(a: string, b: string): boolean {
  return timingSafeEqual(sha256Utf8(a), sha256Utf8(b));
}

/** Scans every item without early-return timing leak and returns the first constant-time match. */
export function findConstantTimeMatch<T>(
  candidate: string,
  items: Iterable<T>,
  getSecret: (item: T) => string,
): T | undefined {
  const candidateDigest = sha256Utf8(candidate);
  let matched: T | undefined;
  for (const item of items) {
    const eq = timingSafeEqual(sha256Utf8(getSecret(item)), candidateDigest);
    if (eq && matched === undefined) {
      matched = item;
    }
  }
  return matched;
}

/** Streams a Fetch Request body up to `maxBytes` (ignoring missing/forged Content-Length) and parses JSON. */
export async function readBoundedJson(req: Request, maxBytes: number): Promise<ReadBoundedJsonResult> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    await req.body?.cancel("payload_too_large").catch(() => {});
    return { ok: false, reason: "payload_too_large" };
  }
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await req.body?.cancel("payload_too_large").catch(() => {});
      return { ok: false, reason: "payload_too_large" };
    }
  }
  if (!req.body) {
    return { ok: false, reason: "invalid_json" };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        return { ok: false, reason: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "invalid_json" };
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}
