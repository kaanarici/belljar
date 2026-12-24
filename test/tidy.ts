// SPDX-License-Identifier: Apache-2.0
// Loaded before all tests of a process: deletes their temporary folders at the end.
import { afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { bases } from "./help.ts";

afterAll(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});
