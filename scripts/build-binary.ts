#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

export type BinaryTarget = "darwin-arm64" | "linux-arm64" | "linux-x64";

const BUN_TARGETS: Readonly<Record<BinaryTarget, string>> = {
  "darwin-arm64": "bun-darwin-arm64",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64",
};

const ZIG_TARGETS: Readonly<Record<BinaryTarget, { triple: string; ext: string }>> = {
  "darwin-arm64": { triple: "aarch64-macos", ext: "dylib" },
  "linux-arm64": { triple: "aarch64-linux-gnu.2.17", ext: "so" },
  "linux-x64": { triple: "x86_64-linux-gnu.2.17", ext: "so" },
};

const ALL_TARGETS: readonly BinaryTarget[] = ["darwin-arm64", "linux-arm64", "linux-x64"];

export function hostBinaryTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BinaryTarget {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  throw new Error(`Unsupported binary target: ${platform}-${arch}`);
}

function isHostTarget(target: BinaryTarget): boolean {
  return `${process.platform}-${process.arch}` === target;
}

export interface BuiltBinaryArtifact {
  readonly target: BinaryTarget;
  readonly bunTarget: string;
  readonly path: string;
  readonly gzPath: string;
  readonly buildMs: number;
  readonly bytes: number;
  readonly gzBytes: number;
  readonly sha256: string;
  readonly gzSha256: string;
  readonly fileKind: string;
  readonly fdpass: {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly fileKind: string;
  };
}

/**
 * Builds the fd-passing helper for one target with zig cc (for cross-target glibc-2.17 ABI),
 * falling back to native `cc` when building for the current host without zig installed.
 */
export function buildFdPassLib(target: BinaryTarget, outDir: string, repoRoot: string): string {
  const { triple, ext } = ZIG_TARGETS[target];
  const out = join(outDir, `libfdpass-${target}.${ext}`);
  const src = join(repoRoot, "packages/daemon/native/fdpass.c");
  // -O0: an -O1/-O2 x86_64 build bus-errors on its first call under Rosetta (I08a); the helper is
  // only syscall wrappers, so optimization buys nothing.
  const zigFlags = ["-shared", "-fPIC", "-O0", "-fno-sanitize=all", "-s"];
  const zig = spawnSync("zig", ["cc", "-target", triple, ...zigFlags, "-o", out, src], {
    encoding: "utf8",
  });
  if (zig.status === 0) return out;
  if (isHostTarget(target)) {
    const cc = spawnSync("cc", ["-shared", "-fPIC", "-O0", "-o", out, src], { encoding: "utf8" });
    if (cc.status === 0) return out;
    throw new Error(
      `fdpass helper build failed for ${target}: zig (${(zig.stderr || String(zig.error)).trim()}); cc (${(cc.stderr || String(cc.error)).trim()})`,
    );
  }
  throw new Error(`fdpass helper build failed for ${target}: ${(zig.stderr || String(zig.error)).trim()}`);
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function parseArgs(argv: readonly string[]): { outDir: string; targets: BinaryTarget[]; gzip: boolean } {
  const root = resolve(import.meta.dir, "..");
  let outDir = join(root, "dist-bin");
  const requested: BinaryTarget[] = [];
  let gzip = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--out-dir requires a path");
      outDir = resolve(next);
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next || !(next in BUN_TARGETS)) {
        throw new Error(`Invalid --target "${next ?? ""}" (expected ${ALL_TARGETS.join("|")})`);
      }
      requested.push(next as BinaryTarget);
    } else if (arg === "--no-gzip") {
      gzip = false;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/build-binary.ts [--out-dir <dir>] [--target darwin-arm64|linux-arm64|linux-x64] [--no-gzip]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outDir, targets: requested.length > 0 ? requested : [...ALL_TARGETS], gzip };
}

export async function buildBelljarBinary(
  target: BinaryTarget,
  outDir: string,
  options: { gzip?: boolean; repoRoot?: string } = {},
): Promise<BuiltBinaryArtifact> {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "..");
  const bunTarget = BUN_TARGETS[target];
  mkdirSync(outDir, { recursive: true });
  const outfile = join(outDir, `belljar-${target}`);
  const t0 = performance.now();
  const fdpassPath = buildFdPassLib(target, outDir, repoRoot);
  const result = await Bun.build({
    entrypoints: [join(repoRoot, "packages/cli/src/cli.ts")],
    compile: { target: bunTarget as never, outfile },
    minify: true,
    plugins: [
      {
        name: "belljar-fdpass-lib",
        setup(build) {
          build.onResolve({ filter: /^belljar:fdpass-lib$/ }, () => ({ path: fdpassPath }));
        },
      },
    ],
  });
  if (!result.success) {
    throw new AggregateError(result.logs, `Belljar compile failed for ${target}`);
  }
  const buildMs = Math.round(performance.now() - t0);
  const raw = readFileSync(outfile);
  const bytes = statSync(outfile).size;
  const sha256 = sha256Hex(raw);
  const gzBuf = gzipSync(raw, { level: 9 });
  const gzPath = `${outfile}.gz`;
  if (options.gzip !== false) {
    writeFileSync(gzPath, gzBuf);
  }
  const gzSha256 = sha256Hex(gzBuf);
  const fileKind = (spawnSync("file", ["-b", outfile], { encoding: "utf8" }).stdout ?? "").trim();
  const fdpassRaw = readFileSync(fdpassPath);
  return {
    target,
    bunTarget,
    path: outfile,
    gzPath,
    buildMs,
    bytes,
    gzBytes: gzBuf.length,
    sha256,
    gzSha256,
    fileKind,
    fdpass: {
      path: fdpassPath,
      bytes: fdpassRaw.length,
      sha256: sha256Hex(fdpassRaw),
      fileKind: (spawnSync("file", ["-b", fdpassPath], { encoding: "utf8" }).stdout ?? "").trim(),
    },
  };
}

if (import.meta.main) {
  const { outDir, targets, gzip } = parseArgs(process.argv.slice(2));
  const artifacts: BuiltBinaryArtifact[] = [];
  for (const target of targets) {
    const artifact = await buildBelljarBinary(target, outDir, { gzip });
    artifacts.push(artifact);
    console.log(
      `${artifact.target}\t${artifact.buildMs}ms\t${(artifact.bytes / 2 ** 20).toFixed(1)}MiB\tgz ${(artifact.gzBytes / 2 ** 20).toFixed(1)}MiB\tsha256:${artifact.sha256.slice(0, 12)}\t${artifact.fileKind}`,
    );
  }
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify({ artifacts }, null, 2)}\n`);
}
