// SPDX-License-Identifier: Apache-2.0
// The process of a room: opens it, says so in a file, and ends it when it is told to, when its time is over, or when
// whoever it belongs to is gone.
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { openRoom, type RoomOptions } from "../room.ts";
import { isBeingOpened } from "../room-folder.ts";
import { isAlive, stop } from "../sandbox/programs.ts";
import { takeLock } from "../storage/file-lock.ts";
import { acknowledgedFile, idFile, lockOf, type RoomState, stateFile } from "./rooms.ts";

/** If this process is killed outright, somebody has to end the browser and the programs. The guard hears of it by its
 * input ending, and is a shell until then, as that is small. */
function startGuard(home: string, folder: string): void {
  const id = randomUUID();
  writeFileSync(idFile(home), id);
  const cleanup = [process.execPath, resolve(import.meta.dir, "cleanup-main.ts"), home, folder, id];
  const guard = Bun.spawn(["/bin/sh", "-c", 'cat > /dev/null; exec "$@"', "sh", ...cleanup], {
    ...{ stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true },
  });
  process.on("exit", () => stop(guard.pid));
}

async function main(): Promise<void> {
  const options: RoomOptions = await Bun.stdin.json();
  const { owner, home, note, folder } = options;
  // Somebody may be looking just now whether it is taken.
  if (!takeLock(lockOf(home), 1_000)) throw new Error("This room is open already");
  startGuard(home, folder);
  const room = await openRoom(options);
  // Also when this process fails: a browser without its room is not looked after by anyone.
  process.on("exit", () => room.drop("it failed"));
  let isEnding = false;
  const end = (why: string) => {
    if (!isEnding) void room.close(why).then(() => process.exit(0));
    isEnding = true;
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => end("it was told to"));
  // A browser that died has nothing to say any more, least of all for a saved login.
  void room.ended.then((why) => {
    if (isEnding) return;
    room.drop(why);
    process.exit(1);
  });
  setTimeout(end, room.until - Date.now(), "its minutes are over");
  setInterval(() => {
    // It may have been killed before it could pass on what it opened.
    const isAcknowledged =
      existsSync(acknowledgedFile(home)) || isBeingOpened(folder) || existsSync(acknowledgedFile(home));
    if (!isAcknowledged || (owner && !isAlive(owner))) end("whoever opened it is gone");
  }, 500);
  if (options.idle) {
    const [most, opened] = [options.idle * 60_000, Date.now()];
    setInterval(() => {
      if (Date.now() - Math.max(opened, room.lastUse()) > most)
        end(`nobody used it for ${options.idle} minutes`);
    }, 250);
  }
  const { until, page, refused, login, sandbox, chromePid, ownerAddress, personAddress } = room;
  const state: RoomState = {
    ...{ until, page, refused, login, sandbox, chromePid, ownerAddress, personAddress },
    ...{ pid: process.pid, home, note, hasExtension: options.extensionFolder !== undefined },
    hasRecording: options.recordingFolder !== undefined,
  };
  writeFileSync(`${stateFile(home)}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${stateFile(home)}.new`, stateFile(home));
}

await main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
