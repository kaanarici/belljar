// SPDX-License-Identifier: Apache-2.0
// Reads images into the memory of the host, so that the first machine does not wait for the disk.
import { execFile } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ignored } from "@belljar/engine/internal";

const CHUNK_BYTES = 4 * 1024 * 1024;

export interface PrewarmedFile {
  readonly path: string;
  readonly bytes: number;
  readonly durationMs: number;
  /** How: `js_chunked_read` here, or as `prewarm-cache` calls it. */
  readonly mode: string;
}

/** Files that are not there are left out, and so is what `timeoutMs` did not suffice for. */
export async function prewarmSandboxAssets(
  paths: readonly string[],
  {
    binaryPath = process.env.BELLJAR_PREWARM_CACHE_BIN ?? join(import.meta.dir, "../host/prewarm-cache"),
    timeoutMs = 30_000,
  }: { binaryPath?: string; timeoutMs?: number } = {},
): Promise<PrewarmedFile[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const files = [...new Set(paths)].filter((path) => existsSync(path));
  if (!files.length) return [];
  if (existsSync(binaryPath))
    try {
      // It asks the kernel to do it, which is faster.
      const { stdout } = await promisify(execFile)(binaryPath, files, { signal, killSignal: "SIGKILL" });
      return [JSON.parse(stdout)].flat();
    } catch (error) {
      ignored("prewarm: helper")(error);
    }
  const read: PrewarmedFile[] = [];
  for (const path of files) {
    const startedAt = performance.now();
    let bytes = 0;
    try {
      for await (const chunk of createReadStream(path, { highWaterMark: CHUNK_BYTES, signal }))
        bytes += chunk.length;
      read.push({ path, bytes, durationMs: performance.now() - startedAt, mode: "js_chunked_read" });
    } catch (error) {
      ignored("prewarm: read")(error);
    }
  }
  return read;
}
