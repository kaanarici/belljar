// SPDX-License-Identifier: Apache-2.0
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debuglog } from "node:util";

/** Marks a directory as a recorder's own frame store. The sweep never touches a directory without it. */
export const RECORDING_TEMP_FORMAT = "belljar-recording-temp-v1";

export interface RecordingTempStamp {
  readonly format: typeof RECORDING_TEMP_FORMAT;
  readonly pid: number;
  readonly startedAtMs: number;
  readonly recordingId: string;
}

const PREFIX = "belljar-rec-";
const STAMP = ".owner";
const MAX_STAMP_BYTES = 1024;
const log = debuglog("belljar");

/** A new private frame directory, stamped with its owner before any frame lands in it. */
export function createRecordingTempDir(recordingId: string, startedAtMs: number, baseDir = tmpdir()): string {
  const dir = mkdtempSync(join(baseDir, PREFIX));
  const stamp: RecordingTempStamp = {
    format: RECORDING_TEMP_FORMAT,
    pid: process.pid,
    startedAtMs,
    recordingId,
  };
  try {
    writeFileSync(join(dir, STAMP), JSON.stringify(stamp), { mode: 0o600, flag: "wx" });
  } catch (error) {
    removeRecordingTempDir(dir);
    throw error;
  }
  return dir;
}

export function removeRecordingTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    log("Recording temp cleanup failed for %s: %s", dir, String(error));
  }
}

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Lack of permission or an uncertain result is never evidence of death.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Boot-time reclaim of frame directories whose recorder process is gone. Only a same-user directory holding a
 * valid v1 stamp is a candidate: unstamped, legacy and unrecognized directories are kept, whatever their age.
 */
export function sweepStaleRecordingDirs(baseDir = tmpdir(), isAlive = ownerAlive): number {
  let names: string[];
  try {
    if (!lstatSync(baseDir).isDirectory()) return 0;
    names = readdirSync(baseDir);
  } catch (error) {
    log("Recording sweep cannot read %s: %s", baseDir, String(error));
    return 0;
  }
  const uid = process.getuid?.();
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    try {
      if (reclaim(join(baseDir, name), uid, isAlive)) removed++;
    } catch (error) {
      log("Recording sweep skipped %s: %s", name, String(error));
    }
  }
  return removed;
}

function reclaim(dir: string, uid: number | undefined, isAlive: (pid: number) => boolean): boolean {
  const before = ownDir(dir, uid);
  const stamp = before && readStamp(dir, uid);
  if (!before || !stamp || isAlive(stamp.pid)) return false;
  // Right before removal: still the same directory, still holding the same stamp.
  const now = ownDir(dir, uid);
  if (!now || now.dev !== before.dev || now.ino !== before.ino) return false;
  if (readStamp(dir, uid)?.text !== stamp.text) return false;
  rmSync(dir, { recursive: true });
  return true;
}

function ownDir(dir: string, uid: number | undefined): Stats | undefined {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return stat?.isDirectory() && (uid === undefined || stat.uid === uid) ? stat : undefined;
}

/** The stamp's exact text and pid, read without following links. Undefined unless it is a valid v1 stamp. */
function readStamp(dir: string, uid: number | undefined): { text: string; pid: number } | undefined {
  let fd: number;
  try {
    fd = openSync(join(dir, STAMP), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    log("Recording sweep found no usable stamp in %s: %s", dir, String(error));
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STAMP_BYTES || (uid !== undefined && stat.uid !== uid)) return;
    const buf = Buffer.alloc(stat.size);
    const text = buf.subarray(0, readSync(fd, buf, 0, stat.size, 0)).toString("utf8");
    const pid = stampPid(text);
    return pid === undefined ? undefined : { text, pid };
  } finally {
    closeSync(fd);
  }
}

function stampPid(text: string): number | undefined {
  let stamp: unknown;
  try {
    stamp = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof stamp !== "object" || stamp === null) return undefined;
  const { format, pid, startedAtMs, recordingId } = stamp as Partial<
    Record<keyof RecordingTempStamp, unknown>
  >;
  const valid =
    format === RECORDING_TEMP_FORMAT &&
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof startedAtMs === "number" &&
    typeof recordingId === "string";
  return valid ? pid : undefined;
}
