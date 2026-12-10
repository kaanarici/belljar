// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { resolve } from "node:path";

export type PrewarmMode = "madv_populate_read" | "madv_willneed_stride" | "js_chunked_read" | "empty";

export interface PrewarmFileStats {
  readonly path: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly mode: PrewarmMode;
}

export interface PrewarmAssetsOptions {
  /** Explicit path to a compiled `prewarm-cache` binary. */
  binaryPath?: string;
  /** Skip native binary resolution and always use the JS chunked-read fallback. */
  preferFallback?: boolean;
  /** Maximum concurrent files warmed at once (default: 2, clamped to 1..8). */
  concurrency?: number;
  /** Hard timeout in milliseconds for the full prewarm operation (default: 30_000). */
  timeoutMs?: number;
  /** Read chunk size in bytes for the JS fallback (default: 4 MiB, clamped to 64 KiB..16 MiB). */
  chunkSizeBytes?: number;
  /** Optional environment overrides for binary lookup (`BELLJAR_PREWARM_CACHE_BIN`). */
  env?: Record<string, string | undefined>;
}

export interface PrewarmAssetsResult {
  readonly files: readonly PrewarmFileStats[];
  readonly filesWarmed: number;
  readonly bytesRead: number;
  readonly durationMs: number;
  readonly mode: PrewarmMode | "mixed";
  readonly timedOut: boolean;
}

const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 25;
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
const MIN_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

/** Returns the first candidate path that exists and is executable by this process. */
export function firstExecutable(candidates: readonly (string | undefined)[]): string | null {
  for (const raw of candidates) {
    const candidate = raw?.trim();
    if (!candidate) continue;
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // not present or not executable; try the next candidate
    }
  }
  return null;
}

export function resolvePrewarmCacheBinary(
  explicitPath?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  return firstExecutable([
    explicitPath,
    env.BELLJAR_PREWARM_CACHE_BIN,
    resolve(import.meta.dir, "../host/prewarm-cache"),
  ]);
}

function runProcessWithTimeout(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

function parsePrewarmBinaryOutput(raw: string): PrewarmFileStats[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const stats: PrewarmFileStats[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.path !== "string" ||
        typeof rec.bytes !== "number" ||
        !Number.isFinite(rec.bytes) ||
        typeof rec.durationMs !== "number" ||
        !Number.isFinite(rec.durationMs) ||
        typeof rec.mode !== "string"
      ) {
        return null;
      }
      const mode = rec.mode as PrewarmMode;
      if (
        mode !== "madv_populate_read" &&
        mode !== "madv_willneed_stride" &&
        mode !== "js_chunked_read" &&
        mode !== "empty"
      ) {
        return null;
      }
      stats.push({
        path: rec.path,
        bytes: Math.max(0, Math.floor(rec.bytes)),
        durationMs: Math.max(0, Number(rec.durationMs.toFixed(3))),
        mode,
      });
    }
    return stats;
  } catch {
    return null;
  }
}

async function prewarmSingleFileJs(
  filePath: string,
  chunkSizeBytes: number,
  deadlineMs: number,
): Promise<{ stats: PrewarmFileStats; timedOut: boolean }> {
  const started = performance.now();
  const buf = Buffer.allocUnsafe(chunkSizeBytes);
  const handle = await openFile(filePath, "r");
  let bytes = 0;
  let timedOut = false;
  try {
    for (;;) {
      if (Date.now() >= deadlineMs) {
        timedOut = true;
        break;
      }
      const res = await handle.read(buf, 0, chunkSizeBytes, null);
      if (res.bytesRead <= 0) break;
      bytes += res.bytesRead;
    }
  } finally {
    await handle.close();
  }
  const durationMs = Math.max(0, Number((performance.now() - started).toFixed(3)));
  return {
    stats: {
      path: filePath,
      bytes,
      durationMs,
      mode: bytes === 0 && !timedOut ? "empty" : "js_chunked_read",
    },
    timedOut,
  };
}

function summarizeMode(files: readonly PrewarmFileStats[]): PrewarmMode | "mixed" {
  const first = files[0];
  if (!first) return "empty";
  const unique = new Set(files.map((f) => f.mode));
  if (unique.size === 1) return first.mode;
  return "mixed";
}

async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  deadlineMs: number,
  worker: (item: T) => Promise<R>,
): Promise<{ results: R[]; timedOut: boolean }> {
  const results: Array<R | undefined> = new Array(items.length);
  const completed: boolean[] = new Array(items.length).fill(false);
  let nextIdx = 0;
  let timedOut = false;

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: workerCount }, async () => {
    for (;;) {
      if (Date.now() >= deadlineMs) {
        timedOut = true;
        return;
      }
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item);
      completed[idx] = true;
    }
  });

  await Promise.all(runners);
  const compacted: R[] = [];
  for (let i = 0; i < items.length; i++) {
    if (completed[i]) {
      const value = results[i];
      if (value !== undefined) compacted.push(value);
    }
  }
  return { results: compacted, timedOut };
}

/**
 * Synchronously prewarms sandbox artifact files (`vmlinux`, `rootfs.ext4`, etc.)
 * into the host OS page cache. Prefers the compiled C `prewarm-cache` helper
 * (`MADV_POPULATE_READ` on Linux 5.14+ with `MADV_WILLNEED` + page-stride fallback),
 * falling back cleanly to bounded chunked JS reads when the native binary is unavailable.
 */
export async function prewarmSandboxAssets(
  paths: readonly string[],
  options: PrewarmAssetsOptions = {},
): Promise<PrewarmAssetsResult> {
  const started = performance.now();
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const deadlineMs = Date.now() + timeoutMs;
  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENCY, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)),
  );
  const chunkSizeBytes = Math.max(
    MIN_CHUNK_BYTES,
    Math.min(MAX_CHUNK_BYTES, Math.floor(options.chunkSizeBytes ?? DEFAULT_CHUNK_BYTES)),
  );

  const uniqueExisting: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    if (!rawPath) continue;
    const normalized = rawPath.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (existsSync(normalized)) {
      uniqueExisting.push(normalized);
    }
  }

  if (uniqueExisting.length === 0) {
    return {
      files: [],
      filesWarmed: 0,
      bytesRead: 0,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      mode: "empty",
      timedOut: false,
    };
  }

  const nativeBin = options.preferFallback
    ? null
    : resolvePrewarmCacheBinary(options.binaryPath, options.env);

  const statsByPath = new Map<string, PrewarmFileStats>();
  let fallbackTargets: string[] = uniqueExisting;
  let nativeTimedOut = false;

  if (nativeBin) {
    const bin = nativeBin;
    const { results, timedOut: poolTimedOut } = await runBoundedPool(
      uniqueExisting,
      concurrency,
      deadlineMs,
      async (filePath) => {
        const remaining = Math.max(MIN_TIMEOUT_MS, deadlineMs - Date.now());
        const proc = await runProcessWithTimeout(bin, [filePath], remaining);
        if (proc.timedOut) {
          return {
            filePath,
            stats: null as PrewarmFileStats | null,
            timedOut: true,
            fallbackNeeded: false,
          };
        }
        if (proc.exitCode === 0) {
          const parsed = parsePrewarmBinaryOutput(proc.stdout);
          const first = parsed?.length === 1 ? parsed[0] : undefined;
          if (first) {
            return { filePath, stats: first, timedOut: false, fallbackNeeded: false };
          }
        }
        return {
          filePath,
          stats: null as PrewarmFileStats | null,
          timedOut: false,
          fallbackNeeded: true,
        };
      },
    );

    const failedPaths: string[] = [];
    for (const r of results) {
      if (r.stats) {
        statsByPath.set(r.filePath, r.stats);
      } else if (r.fallbackNeeded) {
        failedPaths.push(r.filePath);
      }
    }

    nativeTimedOut = poolTimedOut || results.some((r) => r.timedOut);

    if (failedPaths.length === 0) {
      const files = uniqueExisting.flatMap((p) => {
        const s = statsByPath.get(p);
        return s ? [s] : [];
      });
      const bytesRead = files.reduce((acc, f) => acc + f.bytes, 0);
      return {
        files,
        filesWarmed: files.length,
        bytesRead,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        mode: summarizeMode(files),
        timedOut: nativeTimedOut,
      };
    }

    fallbackTargets = failedPaths;
  }

  const { results: jsResults, timedOut: jsPoolTimedOut } = await runBoundedPool(
    fallbackTargets,
    concurrency,
    deadlineMs,
    async (filePath) => prewarmSingleFileJs(filePath, chunkSizeBytes, deadlineMs),
  );

  for (const r of jsResults) {
    statsByPath.set(r.stats.path, r.stats);
  }
  const files = uniqueExisting.flatMap((p) => {
    const s = statsByPath.get(p);
    return s ? [s] : [];
  });
  const bytesRead = files.reduce((acc, f) => acc + f.bytes, 0);
  const timedOut = nativeTimedOut || jsPoolTimedOut || jsResults.some((r) => r.timedOut);

  return {
    files,
    filesWarmed: files.length,
    bytesRead,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    mode: summarizeMode(files),
    timedOut,
  };
}
