// SPDX-License-Identifier: Apache-2.0
// The disk that the rooms share. A room opens only if there is space for it, and on a server one that fills the disk
// ends before it is full for all.
import { existsSync, statfsSync } from "node:fs";
import { HOME } from "../storage/home.ts";

/** What a new Chrome and the first pages write. */
const NEEDED_BYTES = 200e6;
/** While more than this is left, no room is measured. */
const PLENTY_BYTES = 2e9;
const CHECK_MS = 1_000;

const megabytes = (bytes: number) => `${Math.floor(bytes / 1e6)} MB`;
function freeBytes(): number {
  const { bavail, bsize } = statfsSync(HOME);
  return bavail * bsize;
}

export function checkDisk(): void {
  const free = freeBytes();
  if (free < NEEDED_BYTES) throw new Error(`The disk is full: ${megabytes(free)} are left where ${HOME} is`);
}

async function sizeOf(places: readonly string[]): Promise<number> {
  const env = { PATH: "/bin:/usr/bin" };
  const child = Bun.spawn(["du", "-sk", ...places.filter(existsSync)], { env, stderr: "ignore" });
  const lines = (await new Response(child.stdout).text()).trim().split("\n");
  return lines.reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0) * 1024, 0);
}

/** Resolves once these folders take more than what is left of the disk, with that as the reason to end their room. */
export async function untilTooLarge(places: readonly string[]): Promise<string> {
  for (let lowest = PLENTY_BYTES; ; await Bun.sleep(CHECK_MS)) {
    const free = freeBytes();
    if (free > PLENTY_BYTES) lowest = PLENTY_BYTES;
    // Measuring takes a while if there are many files, so do it only when noticeably less is left than last time.
    if (free > lowest * 0.95) continue;
    lowest = free;
    const taken = await sizeOf(places);
    if (taken > free) return `it took ${megabytes(taken)} of the disk when ${megabytes(free)} were left`;
  }
}
