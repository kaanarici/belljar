#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { withPageCode } from "./page-code.ts";

const rootDir = join(import.meta.dir, "..");
const distDir = join(rootDir, "packages/sdk/dist");
const typesDir = join(distDir, "types");

const WORKSPACE_SPECIFIER_TARGETS: Record<string, string> = {
  "@belljar/contracts": "contracts/src/index.js",
  "@belljar/engine": "engine/src/index.js",
  "@belljar/engine/internal": "engine/src/internal.js",
  "@belljar/engine/page": "engine/src/page/dom.js",
  "@belljar/bridge": "bridge/src/index.js",
  "@belljar/runtime": "runtime/src/index.js",
  "@belljar/sdk": "sdk/src/index.js",
  "@belljar/sdk/internal": "sdk/src/internal.js",
};

function collectDtsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      out.push(...collectDtsFiles(fullPath));
    } else if (fullPath.endsWith(".d.ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  const rel = relative(fromDir, targetPath).split(sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function rewriteModuleSpecifier(filePath: string, specifier: string): string {
  if (specifier.startsWith("@belljar/")) {
    const mapped = WORKSPACE_SPECIFIER_TARGETS[specifier];
    let targetRel = mapped;
    if (!targetRel) {
      const match = /^@belljar\/([^/]+)(?:\/(.+))?$/.exec(specifier);
      const pkg = match?.[1];
      if (!pkg) {
        throw new Error(`Unsupported workspace specifier "${specifier}" in ${filePath}`);
      }
      const subpath = match[2] ?? "index";
      targetRel = `${pkg}/src/${subpath}.js`;
    }
    const targetJsPath = join(typesDir, targetRel);
    const targetDtsPath = targetJsPath.replace(/\.js$/, ".d.ts");
    if (!existsSync(targetDtsPath)) {
      throw new Error(
        `Missing declaration target "${targetDtsPath}" while rewriting "${specifier}" in ${filePath}`,
      );
    }
    return toPosixRelative(dirname(filePath), targetJsPath);
  }

  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    if (specifier.endsWith(".d.ts")) return `${specifier.slice(0, -5)}.js`;
    if (specifier.endsWith(".d.mts")) return `${specifier.slice(0, -6)}.mjs`;
    if (specifier.endsWith(".d.cts")) return `${specifier.slice(0, -6)}.cjs`;
    if (specifier.endsWith(".ts")) return `${specifier.slice(0, -3)}.js`;
    if (specifier.endsWith(".mts")) return `${specifier.slice(0, -4)}.mjs`;
    if (specifier.endsWith(".cts")) return `${specifier.slice(0, -4)}.cjs`;
  }

  return specifier;
}

function rewriteDtsFile(filePath: string): void {
  const original = readFileSync(filePath, "utf8");
  const rewritten = original
    .replace(
      /(\b(?:from|import)\s*)(["'])([^"']+)\2/g,
      (_match, prefix: string, quote: string, spec: string) =>
        `${prefix}${quote}${rewriteModuleSpecifier(filePath, spec)}${quote}`,
    )
    .replace(
      /(\bimport\s*\(\s*)(["'])([^"']+)\2(\s*\))/g,
      (_match, prefix: string, quote: string, spec: string, suffix: string) =>
        `${prefix}${quote}${rewriteModuleSpecifier(filePath, spec)}${quote}${suffix}`,
    );

  if (rewritten !== original) {
    writeFileSync(filePath, rewritten, "utf8");
  }
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const buildResult = await Bun.build({
  entrypoints: [join(rootDir, "packages/sdk/src/index.ts")],
  outdir: distDir,
  target: "node",
  format: "esm",
  sourcemap: "external",
  splitting: false,
  plugins: [withPageCode],
});

if (!buildResult.success) {
  for (const log of buildResult.logs) {
    console.error(log);
  }
  process.exit(1);
}

execFileSync(process.execPath, ["x", "tsc", "-p", join(rootDir, "tsconfig.build.json")], {
  cwd: rootDir,
  stdio: "inherit",
});

writeFileSync(join(distDir, "index.d.ts"), 'export * from "./types/sdk/src/index.js";\n', "utf8");

const dtsFiles = collectDtsFiles(distDir);
for (const dtsFile of dtsFiles) {
  rewriteDtsFile(dtsFile);
}

const leftoverWorkspaceRefs: string[] = [];
for (const dtsFile of dtsFiles) {
  const text = readFileSync(dtsFile, "utf8");
  if (/(?:from\s+|import\s*\(?)\s*["']@belljar\//.test(text)) {
    leftoverWorkspaceRefs.push(relative(distDir, dtsFile));
  }
}
if (leftoverWorkspaceRefs.length > 0) {
  console.error(
    `Build verification failed: unresolved @belljar/* specifiers remain in: ${leftoverWorkspaceRefs.join(", ")}`,
  );
  process.exit(1);
}

if (!existsSync(join(distDir, "index.js")) || !existsSync(join(distDir, "index.d.ts"))) {
  console.error("Build verification failed: missing dist/index.js or dist/index.d.ts");
  process.exit(1);
}

console.log(`Built packages/sdk/dist (ESM + ${dtsFiles.length} self-contained .d.ts)`);
