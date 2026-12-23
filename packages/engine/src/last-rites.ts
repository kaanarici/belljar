// SPDX-License-Identifier: Apache-2.0
// Ctrl-C ends a script before it can close its browsers. What they leave behind goes with it.
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ignored } from "@belljar/contracts";
import { signalProcessGroup } from "./process-group.ts";
import { isOwnSessionDir } from "./session-dirs.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const TRIES = 5;
const RETRY_MS = 20;

/** Browsers that run, by their process group. */
const running = new Set<number>();
let isReady = false;

function removeOwnDirs(): void {
  const root = tmpdir();
  for (const name of readdirSync(root).filter(isOwnSessionDir))
    rmSync(join(root, name), { recursive: true, force: true });
}

/** A process that ends waits for nothing, so all of this happens at once. */
function clean(): void {
  for (const group of running) signalProcessGroup(group);
  running.clear();
  for (let i = 0; i < TRIES; i++) {
    try {
      removeOwnDirs();
      return;
    } catch (error) {
      // Chrome was still writing.
      ignored("last rites")(error);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
    }
  }
}

/** Remembers a browser until the function this returns is called. */
export function mourn(group: number): () => void {
  if (!isReady) {
    isReady = true;
    process.once("exit", clean);
    for (const signal of SIGNALS) {
      const end = () => {
        // Whoever else listens closes its browsers in its own time.
        if (process.listenerCount(signal) > 1) return;
        clean();
        process.off(signal, end);
        process.kill(process.pid, signal);
      };
      process.prependListener(signal, end);
    }
  }
  running.add(group);
  return () => void running.delete(group);
}
