// SPDX-License-Identifier: Apache-2.0
// This process and others.
import { debuglog } from "node:util";

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** For something whose failure changes nothing: it is written to the debug log. */
export const ignored =
  (what: string) =>
  (error: unknown): undefined =>
    void debuglog("belljar")("%s: %s", what, String(error));

/** A process we may not signal (`EPERM`) is still a process. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Starts this very program again. Inside a compiled one its script is part of the executable. */
export function selfCommand(): string[] {
  const [, script = ""] = process.argv;
  return script.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, script];
}
