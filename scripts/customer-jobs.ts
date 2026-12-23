#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// `bun run jobs [pattern]`: what the README and docs tell a customer they can do, done by scripts that have
// nothing but the packed tarballs. `CONC` sets how many run at once.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const app = mkdtempSync(join(tmpdir(), "belljar-customer-"));
const bun = (cwd: string, ...args: string[]) =>
  execFileSync(process.execPath, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
try {
  const tarballs = join(app, "tar");
  bun(root, join(root, "scripts/pack-release.ts"), "--out", tarballs);
  writeFileSync(join(app, "package.json"), '{ "private": true, "type": "module" }\n');
  const packages = readdirSync(tarballs).filter((name) => name.endsWith(".tgz"));
  bun(app, "add", ...packages.map((name) => `./tar/${name}`));
  cpSync(join(root, "tests/jobs"), join(app, "jobs"), { recursive: true });
  cpSync(join(root, "sdks"), join(app, "sdks"), { recursive: true });
  const jobs = Bun.spawn([process.execPath, "jobs/all.ts"], {
    cwd: app,
    env: { ...process.env, JOB: process.argv[2] ?? process.env.JOB ?? "" },
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await jobs.exited;
} finally {
  rmSync(app, { recursive: true, force: true });
}
