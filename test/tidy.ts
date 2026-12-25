// SPDX-License-Identifier: Apache-2.0
// Loaded before all tests of a process: at the end it ends the rooms that a failed test left open, and deletes the
// temporary folders.
import { afterAll } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { bases, isAlive } from "./help.ts";

afterAll(() => {
  for (const base of bases) {
    for (const file of new Bun.Glob("**/rooms/*/room.json").scanSync({ cwd: base, absolute: true })) {
      const { pid } = JSON.parse(readFileSync(file, "utf8"));
      if (isAlive(pid)) process.kill(pid);
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 10 });
  }
});
