// SPDX-License-Identifier: Apache-2.0
// Chrome profile directories. Each name carries the host and process that own it, so a later process can
// remove the ones a crash left behind: they hold cookies and about 10 MB each.
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { debuglog } from "node:util";
import { isProcessAlive } from "./process-group.ts";

const PREFIX = "belljar-profile-";
/** Containers can share a temp directory but not process ids, so a pid only means something on its host. */
const HOST = createHash("sha256").update(hostname()).digest("hex").slice(0, 8);
const OWNED = new RegExp(`^${PREFIX}${HOST}-(\\d+)-[A-Za-z0-9]{6}$`);

export function createProfileDir(root = tmpdir()): string {
  return mkdtempSync(join(root, `${PREFIX}${HOST}-${process.pid}-`));
}

/** Removes profiles this user owns on this host whose process is gone. Returns how many. Never throws. */
export async function sweepOrphanedProfiles(root = tmpdir()): Promise<number> {
  let removed = 0;
  try {
    for (const name of await readdir(root)) {
      const pid = Number(name.match(OWNED)?.[1]);
      if (!pid || isProcessAlive(pid)) continue;
      const path = join(root, name);
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
      await rm(path, { recursive: true, force: true });
      removed++;
    }
  } catch (error) {
    debuglog("belljar")(`profiles: sweep stopped after ${removed}: ${String(error)}`);
  }
  return removed;
}

let swept = false;

/** Once per process, in the background: launching a browser never waits for it. */
export function sweepOrphanedProfilesOnce(): void {
  if (swept) return;
  swept = true;
  void sweepOrphanedProfiles();
}
