#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// `bun run add-to ../my-project`: the SDK of this clone, as a package in another project. Nothing is published.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const [folder] = process.argv.slice(2);
if (!folder) {
  console.error("Usage: bun run add-to <folder of your project>");
  process.exit(2);
}
const project = resolve(folder);
const [bun, out] = [process.execPath, join(root, "dist-release")];
execFileSync(bun, [join(import.meta.dir, "pack-release.ts"), "--out", out], {
  stdio: ["ignore", "ignore", "inherit"],
});
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tarball = join(out, `belljar-sdk-${version}.tgz`);
mkdirSync(project, { recursive: true });
// Without one, Bun would add it to a project further up.
const manifest = join(project, "package.json");
if (!existsSync(manifest)) writeFileSync(manifest, `${JSON.stringify({ private: true }, null, 2)}\n`);
execFileSync(bun, ["add", tarball], { cwd: project, stdio: ["ignore", "ignore", "inherit"] });
console.log(`Added @belljar/sdk ${version} to ${manifest}`);
console.log(`Run it again after an update. With npm instead: npm install ${tarball}`);
