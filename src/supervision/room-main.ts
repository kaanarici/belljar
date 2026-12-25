// SPDX-License-Identifier: Apache-2.0
// The process of a room. It opens the room, publishes its state in a file, and closes it on a signal, when its time is
// over, or when the process that it belongs to is gone.
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { openRoom, type Room, type RoomOptions } from "../room.ts";
import { isBeingOpened } from "../room-folder.ts";
import { compileOnce } from "../sandbox/playwright.ts";
import { isAlive, stop } from "../sandbox/programs.ts";
import { takeLock } from "../storage/file-lock.ts";
import { untilTooLarge } from "./disk.ts";
import { acknowledgedFile, idFile, lockOf, type RoomState, stateFile } from "./rooms.ts";

/** If this process is killed, another one has to end the browser and the programs. The guard notices because its stdin
 * closes. Until then it is only a shell, which needs little memory. */
function startGuard(home: string, folder: string): void {
  const id = randomUUID();
  writeFileSync(idFile(home), id);
  const cleanup = [process.execPath, resolve(import.meta.dir, "cleanup-main.ts"), home, folder, id];
  const guard = Bun.spawn(["/bin/sh", "-c", 'cat > /dev/null; exec "$@"', "sh", ...cleanup], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  process.on("exit", () => stop(guard.pid));
}

const OPENER_EXITED = "the process that opened it has exited";

/** Closes the room when it is no longer needed. */
function watch(room: Room, options: RoomOptions, end: (why: string) => void): void {
  const { owner, home, folder, idle, recordingFolder = [], sharesDisk } = options;
  setTimeout(end, room.until - Date.now(), "its minutes are over");
  let isAcknowledged = false;
  setInterval(() => {
    if (!isAcknowledged) {
      // The opener acknowledges the room before it releases the lock. Check in the reverse order to avoid a race.
      const isOpening = isBeingOpened(folder);
      isAcknowledged = existsSync(acknowledgedFile(home));
      if (!isAcknowledged && !isOpening) end(OPENER_EXITED);
    }
    if (owner && !isAlive(owner)) end(OPENER_EXITED);
  }, 500);
  if (sharesDisk) void untilTooLarge([home, folder].concat(recordingFolder)).then(end);
  if (!idle) return;
  const opened = Date.now();
  setInterval(() => {
    const unused = Date.now() - Math.max(opened, room.lastUse());
    if (unused > idle * 60_000) end(`nobody used it for ${idle} minutes`);
  }, 250);
}

/** Publishes the state of the room atomically. */
function publish(state: RoomState): void {
  const file = stateFile(state.home);
  writeFileSync(`${file}.new`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

async function main(): Promise<void> {
  const options: RoomOptions = await Bun.stdin.json();
  const { home, folder, note } = options;
  // Another process may be testing the lock at this moment, so wait for a second.
  if (!takeLock(lockOf(home), 1_000)) throw new Error("This room is open already");
  startGuard(home, folder);
  const room = await openRoom(options);
  // Also when this process fails, because nothing else would end the browser.
  process.on("exit", () => room.terminate("it failed"));
  let isEnding = false;
  const end = (why: string) => {
    if (!isEnding) void room.close(why).then(() => process.exit(0));
    isEnding = true;
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => end("it was asked to close"));
  // Without closing it properly: a browser that has ended cannot provide the cookies for a saved login.
  void room.ended.then((why) => {
    if (isEnding) return;
    room.terminate(why);
    process.exit(1);
  });
  watch(room, options, end);
  const { until, page, refused, login, sandbox, chromePid, ownerAddress, personAddress } = room;
  publish({
    pid: process.pid,
    home,
    note,
    until,
    page,
    refused,
    login,
    sandbox,
    chromePid,
    ownerAddress,
    personAddress,
    hasExtension: options.extensionFolder !== undefined,
    hasRecording: options.recordingFolder !== undefined,
  });
  compileOnce();
}

await main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
