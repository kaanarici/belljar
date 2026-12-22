#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Runs Python and Go SDK unit tests, gofmt, and go vet inside `bun run check:static`.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PY_SRC = join(REPO_ROOT, "sdks/python/src");
const PY_TESTS = join(REPO_ROOT, "sdks/python/tests");
const GO_DIR = join(REPO_ROOT, "sdks/go");
const SDK_INDEX_DTS = join(REPO_ROOT, "packages/sdk/dist/types/sdk/src/index.d.ts");
const REQUIRED_SDK_EXPORTS = [
  "ChallengeSolver",
  "ChallengeEvent",
  "HandleChallengeOptions",
  "HandleChallengeResult",
  "EngineSlotConfig",
  "EngineSlotInfo",
  "StickyProfileFingerprint",
  "BlindInjectionTarget",
  "SecretInjectionRule",
  "FillSecretOptions",
  "SecretManifestEntry",
  "resolveOnePasswordRef",
  "loadSecretManifest",
  "resolveSecretEntries",
] as const;

if (existsSync(SDK_INDEX_DTS)) {
  const dts = readFileSync(SDK_INDEX_DTS, "utf8");
  const missing = REQUIRED_SDK_EXPORTS.filter((name) => !new RegExp(`\\b${name}\\b`).test(dts));
  if (missing.length > 0) {
    console.error(`[check:sdks] FAIL: packages/sdk/dist missing public exports: ${missing.join(", ")}`);
    process.exit(1);
  }
}

function runStep(
  label: string,
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): string {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (res.status !== 0) {
    console.error(`[check:sdks] FAIL: ${label}`);
    if (res.stdout) console.error(res.stdout.trim());
    if (res.stderr) console.error(res.stderr.trim());
    process.exit(1);
  }
  return res.stdout ?? "";
}

const pyEnv: NodeJS.ProcessEnv = { ...process.env, PYTHONPATH: PY_SRC, PYTHONDONTWRITEBYTECODE: "1" };
runStep(
  "python unittest",
  "python3",
  ["-B", "-m", "unittest", "discover", "-s", PY_TESTS, "-p", "test_*.py", "-v"],
  { cwd: REPO_ROOT, env: pyEnv },
);

const unformatted = runStep("gofmt", "gofmt", ["-l", "."], { cwd: GO_DIR }).trim();
if (unformatted.length > 0) {
  console.error(`[check:sdks] FAIL: gofmt found unformatted Go files:\n${unformatted}`);
  process.exit(1);
}

runStep("go vet", "go", ["vet", "./..."], { cwd: GO_DIR });
runStep("go test -race", "go", ["test", "-race", "./..."], { cwd: GO_DIR });

console.log("check:sdks OK (python unittest + gofmt + go vet + go test -race)");
