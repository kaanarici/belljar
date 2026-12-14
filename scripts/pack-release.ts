#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BunPlugin } from "bun";

const root = join(import.meta.dir, "..");
const outDir = join(root, "dist-release");
const stageDir = mkdtempSync(join(tmpdir(), "belljar-release-"));
process.on("exit", () => rmSync(stageDir, { recursive: true, force: true }));
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { version, license, homepage, repository, bugs } = rootPkg;
// Every build names the exact commit it came from; a dirty tree is marked so it never passes as that commit.
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim() !== "";
const belljarCommit = dirty ? `${head}-dirty` : head;
const common = { version, license, homepage, repository, bugs, type: "module", belljarCommit };

/** Bundled CLI paths that assume the monorepo layout, rewritten to the tarball layout. */
const CLI_PATH_REWRITES: Record<string, [string, string]> = {
  "cli.ts": ['"../../../skills/belljar/SKILL.md"', '"../skills/belljar/SKILL.md"'],
  "browse-state.ts": ['"./cli.ts"', '"../bin/belljar"'],
  "mcp.ts": ['"cli.ts"', '"../bin/belljar"'],
};

const releasePaths: BunPlugin = {
  name: "release-paths",
  setup(build) {
    build.onLoad({ filter: /packages\/cli\/src\/(cli|browse-state|mcp)\.ts$/ }, ({ path }) => {
      const [from, to] = CLI_PATH_REWRITES[path.split("/").pop() ?? ""] ?? [];
      const source = readFileSync(path, "utf8");
      if (!from || !to || !source.includes(from))
        throw new Error(`pack-release: ${from} not found in ${path}`);
      return { contents: source.replaceAll(from, to), loader: "ts" };
    });
  },
};

function writePackage(dir: string, fields: Record<string, unknown>): void {
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ ...fields, ...common }, null, 2)}\n`);
  for (const file of ["LICENSE", "NOTICE"]) cpSync(join(root, file), join(dir, file));
}

/** Fails when a bundle imports anything other than a runtime builtin. */
function assertSelfContained(file: string): void {
  const text = readFileSync(file, "utf8");
  const specs = text.matchAll(
    /^\s*(?:import|export)\b[^;"']*?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm,
  );
  const bare = [...specs]
    .map((m) => m[1] ?? m[2] ?? "")
    .filter((spec) => !spec.startsWith(".") && !isBuiltin(spec) && !spec.startsWith("bun"));
  if (bare.length > 0) throw new Error(`pack-release: ${file} imports ${[...new Set(bare)].join(", ")}`);
}

function pack(dir: string, filename: string): void {
  execFileSync(process.execPath, ["pm", "pack", "--quiet", "--filename", join(outDir, filename)], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
  });
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [join(root, "scripts/build-sdk.ts")], { cwd: root, stdio: "inherit" });
const sdkDir = join(stageDir, "sdk");
cpSync(join(root, "packages/sdk/dist"), join(sdkDir, "dist"), {
  recursive: true,
  filter: (src) => !src.endsWith(".map"),
});
assertSelfContained(join(sdkDir, "dist/index.js"));
writePackage(sdkDir, {
  name: "@belljar/sdk",
  description:
    "Belljar SDK: real Chrome sessions for agents with deny-by-default egress and signed receipts.",
  exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
  types: "./dist/index.d.ts",
  files: ["dist", "NOTICE"],
  engines: { node: ">=24", bun: ">=1.4.4" },
});

const cliDir = join(stageDir, "cli");
const cliBuild = await Bun.build({
  entrypoints: [join(root, "packages/cli/src/cli.ts")],
  outdir: join(cliDir, "dist"),
  naming: "cli.js",
  target: "bun",
  format: "esm",
  plugins: [releasePaths],
});
if (!cliBuild.success) {
  for (const log of cliBuild.logs) console.error(log);
  process.exit(1);
}
assertSelfContained(join(cliDir, "dist/cli.js"));
cpSync(join(root, "packages/bridge/src/handoff-ui.html"), join(cliDir, "dist/handoff-ui.html"));
cpSync(join(root, "skills/belljar/SKILL.md"), join(cliDir, "skills/belljar/SKILL.md"));
mkdirSync(join(cliDir, "bin"));
writeFileSync(
  join(cliDir, "bin/belljar"),
  '#!/usr/bin/env bun\nimport { runCli } from "../dist/cli.js";\n\nprocess.exit(await runCli(process.argv.slice(2)));\n',
);
chmodSync(join(cliDir, "bin/belljar"), 0o755);
writePackage(cliDir, {
  name: "belljar",
  description: rootPkg.description,
  bin: { belljar: "bin/belljar" },
  files: ["bin", "dist", "skills", "NOTICE"],
  engines: { bun: ">=1.4.4" },
});

pack(sdkDir, `belljar-sdk-${version}.tgz`);
pack(cliDir, `belljar-cli-${version}.tgz`);
const sums = readdirSync(outDir)
  .filter((f) => f.endsWith(".tgz"))
  .sort()
  .map((f) => {
    const bytes = readFileSync(join(outDir, f));
    console.log(`${f}  ${bytes.length} bytes`);
    return `${createHash("sha256").update(bytes).digest("hex")}  ${f}\n`;
  });
writeFileSync(
  join(outDir, "SHA256SUMS.txt"),
  `# belljar ${version} commit ${belljarCommit}\n${sums.join("")}`,
);
console.log(`Wrote dist-release/ (${sums.length} tarballs + SHA256SUMS.txt) for ${belljarCommit}`);
