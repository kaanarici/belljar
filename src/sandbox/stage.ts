// SPDX-License-Identifier: Apache-2.0
// Copies files out of a room with the permissions of a program in it. A link in the folder may lead anywhere by now,
// but this way no file gets out that such a program could not read. Programs in the room cannot change the copy.
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { type SandboxOptions, sandboxed } from "./index.ts";

/** Runs a command in the sandbox and waits until it ends. Returns an error message if it failed. */
export async function runInside(options: SandboxOptions, command: string[]): Promise<string | undefined> {
  const { command: whole, env } = sandboxed(options, command);
  const child = Bun.spawn(whole, { env, cwd: options.folder, stdout: "ignore", stderr: "pipe" });
  const said = await new Response(child.stderr).text();
  return (await child.exited) ? said.trim() || "it failed" : undefined;
}

/** `place` is the folder for the copies. */
export function stager(options: SandboxOptions, place: string): (path: string) => Promise<string> {
  let count = 0;
  return async (path) => {
    count += 1;
    const folder = join(place, String(count));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const copy = join(folder, basename(path));
    const trouble = await runInside({ ...options, alsoWrites: folder }, ["/bin/cp", path, copy]);
    if (trouble) throw new Error(`${path} cannot be read in the room: ${trouble}`);
    return copy;
  };
}
