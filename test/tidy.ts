// SPDX-License-Identifier: Apache-2.0
// Runs around all tests of a process: what they put into the system's temporary folder goes with them.
import { afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { bases } from "./help.ts";

afterAll(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});
