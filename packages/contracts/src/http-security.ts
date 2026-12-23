// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A secret from a file, without its trailing newline. */
export function readSecretFile(path: string, { label = "Secret" }: { label?: string } = {}): string {
  const value = readFileSync(path, "utf8").replace(/(?:\r?\n)+$/, "");
  if (!value.trim()) throw new Error(`${label} file "${path}" is empty`);
  return value;
}

/** Replaces a file in one step, readable by its owner only. */
export function writeAtomicPrivateFile(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(draft, content, { mode: 0o600, flag: "wx" });
    renameSync(draft, path);
  } finally {
    rmSync(draft, { force: true });
  }
}

export function extractBearerToken(
  source: string | null | undefined | { headers: Headers },
): string | undefined {
  const header = typeof source === "object" ? source?.headers.get("authorization") : source;
  return /^\s*Bearer\s+(.*\S)\s*$/i.exec(header ?? "")?.[1];
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export const constantTimeEqualUtf8 = (a: string, b: string): boolean => timingSafeEqual(sha256(a), sha256(b));

/** Compares with every item, so timing does not tell which one matched. */
export const findConstantTimeMatch = <T>(
  candidate: string,
  items: Iterable<T>,
  secretOf: (item: T) => string,
): T | undefined => [...items].filter((item) => constantTimeEqualUtf8(secretOf(item), candidate))[0];
