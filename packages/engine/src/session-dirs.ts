// SPDX-License-Identifier: Apache-2.0
// Temporary directories that hold a session's data: Chrome's profile with its cookies, uploads, downloads, video
// exports. Each name carries the host and process that own it, so a later process can remove what a crash left.
import { createHash } from "node:crypto";
import { mkdtempSync, readlinkSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { debuglog } from "node:util";
import { isProcessAlive } from "./process-group.ts";

const KINDS = ["profile", "files", "downloads", "export"] as const;
export type SessionDirKind = (typeof KINDS)[number];
/**
 * A pid only means something where it was issued. Containers can share a temp directory and even a hostname
 * (`--network host`) while numbering processes separately, so on Linux the pid namespace is part of the name.
 */
function processSpace(): string {
  return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "";
}
/** Names this host, and on Linux this container, among those that may share a directory. */
export const HOST_ID = createHash("sha256")
  .update(`${hostname()}\0${processSpace()}`)
  .digest("hex")
  .slice(0, 8);
const OWNED = new RegExp(`^belljar-(?:${KINDS.join("|")})-${HOST_ID}-(\\d+)-[A-Za-z0-9]{6}$`);

/** A new private (0700) directory owned by this process. */
export function createSessionDir(kind: SessionDirKind, root = tmpdir()): string {
  return mkdtempSync(join(root, `belljar-${kind}-${HOST_ID}-${process.pid}-`));
}

/**
 * Removes directories this user owns on this host whose process is gone. Returns how many it found. Never throws:
 * one that cannot be removed does not protect the rest.
 */
export async function sweepOrphanedSessionDirs(root = tmpdir()): Promise<number> {
  let found = 0;
  const names = await readdir(root).catch((): string[] => []);
  for (const name of names) {
    const pid = Number(name.match(OWNED)?.[1]);
    if (!pid || isProcessAlive(pid)) continue;
    const path = join(root, name);
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
      found++;
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      debuglog("belljar")(`session dirs: could not remove ${name}: ${String(error)}`);
    }
  }
  return found;
}

/** A killed process's Chrome can keep writing and bring its profile back, even after a sweep that found nothing. */
const RECHECK_PAUSES_MS = [1_000, 5_000, 30_000];
let swept = false;

/** Once per process, in the background: neither a start nor a launch waits for it. */
export function sweepOrphanedSessionDirsOnce(): void {
  if (swept) return;
  swept = true;
  void (async () => {
    await sweepOrphanedSessionDirs();
    for (const delayMs of RECHECK_PAUSES_MS) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs).unref();
      });
      await sweepOrphanedSessionDirs();
    }
  })();
}
