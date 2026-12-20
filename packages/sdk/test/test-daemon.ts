// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface SpawnedDaemon {
  origin: string;
  pid: number;
  proc: ChildProcess;
  stop(): Promise<void>;
}

/** Spawns `belljar daemon` (local backend, loopback egress allowed) and waits for `/v1/health`. */
export async function spawnTestDaemon(apiKey: string, workDir: string): Promise<SpawnedDaemon> {
  const keyFile = join(workDir, "api.key");
  const locatorFile = join(workDir, "locator.json");
  const dbPath = join(workDir, "journal.sqlite");
  writeFileSync(keyFile, `${apiKey}\n`, { mode: 0o600 });

  const daemonEntry = resolve(import.meta.dir, "../../daemon/src/main.ts");
  const proc = spawn(
    process.execPath,
    [
      daemonEntry,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--backend",
      "local",
      "--max-concurrent",
      "2",
      "--warm-pool",
      "0",
      "--allow-loopback-egress",
      "--api-key-file",
      keyFile,
      "--locator-file",
      locatorFile,
      "--journal-db",
      dbPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exited = new Promise<number | null>((resolveExit) => {
    proc.once("exit", (code) => resolveExit(code));
  });

  const deadline = Date.now() + 10_000;
  let origin = "";
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(locatorFile, "utf8");
      const parsed = JSON.parse(raw) as { url?: string };
      if (parsed.url) {
        const res = await fetch(`${parsed.url}/v1/health`).catch(() => null);
        if (res?.ok) {
          origin = parsed.url;
          break;
        }
      }
    } catch {
      // wait for daemon startup
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!origin) {
    proc.kill("SIGKILL");
    throw new Error(`Test daemon failed to start within 10s. stderr: ${stderr}`);
  }

  return {
    origin,
    pid: proc.pid!,
    proc,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exited;
        }
      }
    },
  };
}
