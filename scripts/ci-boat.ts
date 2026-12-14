#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REMOTE_WORKDIR = "/tmp/belljar-ci";
const REMOTE_ARCHIVE_PATH = "/tmp/belljar-ci.tar.gz";
const REMOTE_SCRIPT_PATH = "/tmp/belljar-ci-verify.sh";
const CHUNK_RAW_BYTES = 48 * 1024; // Exact multiple of 3 bytes for padding-free base64 concatenation
const UPLOAD_CONCURRENCY = 6;
const DEFAULT_MACHINE_TYPE = "large";
const DEFAULT_TTL_SECONDS = 3600;
const DELETE_VERIFY_ATTEMPTS = 5;
const DELETE_VERIFY_DELAY_MS = 1000;

interface CliOptions {
  help: boolean;
  dirty: boolean;
  keepOnFail: boolean;
  machineType: string;
  ttlSeconds: number;
  name: string;
  fromSnapshot: string | null;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface JsonObject {
  [key: string]: unknown;
}

function printHelp(): void {
  console.log(`Usage: bun run ci:boat [options]

Run the full Ubuntu 24.04 x86_64 Belljar CI suite in an ephemeral Boat.dev sandbox.

Steps executed remotely:
  1. Ensure Bun (version from package.json), Node.js v24+, GCC, and Google Chrome Stable
  2. bun install --frozen-lockfile
  3. bun run check:ci (type-check, lint, check:boundaries, check:docs, build, test, doctor, oracle --strict, eval)
  4. Node.js ESM import verification of packages/sdk/dist/index.js
  5. bash -n deploy/install.sh and packages/sandbox/rootfs/build-rootfs.sh
  6. Strict GCC (-O2 -Wall -Wextra -Werror) builds of guest/init.c (dynamic + static if libc.a present)
     and host/prewarm-cache.c
  7. Verify 0 leftover Chrome/belljar PIDs

Options:
  --dirty             Archive the working tree's tracked + untracked non-ignored files instead of git HEAD
                      (.gitignore'd files such as .env are never uploaded)
  --keep-on-fail      Keep the Boat sandbox on failure for debugging (default: always delete & verify 404)
  --type <size>       Boat machine type: small, default, large, xlarge (default: ${DEFAULT_MACHINE_TYPE})
  --ttl <seconds>     Sandbox TTL in seconds (default: ${DEFAULT_TTL_SECONDS})
  --from <snapshot>   Optional saved Boat snapshot name or share code
  --name <name>       Optional sandbox name (default: belljar-ci-<timestamp>)
  -h, --help          Show this help message and exit

Environment:
  BOAT_BIN            Override path to the boat CLI binary (defaults to ~/.ascii/bin/boat or boat on PATH)
`);
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    help: false,
    dirty: false,
    keepOnFail: false,
    machineType: DEFAULT_MACHINE_TYPE,
    ttlSeconds: DEFAULT_TTL_SECONDS,
    name: `belljar-ci-${Date.now()}`,
    fromSnapshot: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--dirty") {
      options.dirty = true;
      continue;
    }
    if (arg === "--keep-on-fail") {
      options.keepOnFail = true;
      continue;
    }
    if (arg === "--type") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--type requires a value (small, default, large, xlarge)");
      }
      options.machineType = value;
      i += 1;
      continue;
    }
    if (arg === "--ttl") {
      const value = argv[i + 1];
      const parsed = value ? Number(value) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--ttl requires a positive integer number of seconds");
      }
      options.ttlSeconds = parsed;
      i += 1;
      continue;
    }
    if (arg === "--from") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--from requires a snapshot name or share code");
      }
      options.fromSnapshot = value;
      i += 1;
      continue;
    }
    if (arg === "--name") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--name requires a non-empty sandbox name");
      }
      options.name = value;
      i += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg} (run with --help for usage)`);
  }

  return options;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function readExpectedBunVersion(): string {
  const pkgPath = join(REPO_ROOT, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { packageManager?: string };
  const match = /^bun@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? "");
  return match?.[1] ?? "1.4.4";
}

function resolveBoatBin(): string | null {
  const envBin = process.env.BOAT_BIN?.trim();
  if (envBin) {
    if (existsSync(envBin)) return envBin;
    return Bun.which(envBin);
  }
  const defaultPath = join(homedir(), ".ascii", "bin", "boat");
  if (existsSync(defaultPath) && statSync(defaultPath).isFile()) {
    return defaultPath;
  }
  return Bun.which("boat");
}

function parseJsonLines(text: string): JsonObject[] {
  const frames: JsonObject[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        frames.push(parsed as JsonObject);
      }
    } catch {
      // Ignore non-JSON lines emitted by CLI progress output
    }
  }
  return frames;
}

function unwrapExecStdout(stdout: string): string {
  const frames = parseJsonLines(stdout);
  if (frames.length === 0) return stdout;
  const parts: string[] = [];
  let matched = false;
  for (const frame of frames) {
    if (frame.type === "stdout" && typeof frame.data === "string") {
      parts.push(frame.data);
      matched = true;
    } else if (typeof frame.stdout === "string") {
      parts.push(frame.stdout);
      matched = true;
    }
  }
  return matched ? parts.join("") : stdout;
}

async function runCaptured(
  cmd: readonly string[],
  options?: { cwd?: string; env?: Record<string, string | undefined> },
): Promise<CommandResult> {
  const proc = Bun.spawn([...cmd], {
    cwd: options?.cwd,
    env: options?.env ? { ...process.env, ...options.env } : process.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function ensureBoatReady(boatBin: string): Promise<void> {
  const status = await runCaptured([boatBin, "status", "--check", "--no-update"]);
  if (status.exitCode !== 0) {
    const detail = (status.stderr || status.stdout).trim();
    throw new Error(
      `Boat CLI is not authenticated (${detail || "status check failed"}).\n` +
        `Run \`${boatBin} login\` or \`${boatBin} onboard\` to sign in, then retry \`bun run ci:boat\`.`,
    );
  }

  const billing = await runCaptured([boatBin, "billing", "--json", "--no-update"]);
  if (billing.exitCode !== 0) {
    const detail = (billing.stderr || billing.stdout).trim();
    throw new Error(`Boat billing preflight failed (${billing.exitCode}): ${detail}`);
  }

  const frames = parseJsonLines(billing.stdout);
  const payload =
    frames.find((frame) => typeof frame.limits === "object" && frame.limits !== null) ?? frames[0];
  const limits =
    payload && typeof payload.limits === "object" && payload.limits !== null
      ? (payload.limits as JsonObject)
      : null;

  if (!limits) {
    throw new Error(`Could not parse Boat billing limits from: ${billing.stdout.slice(0, 300)}`);
  }

  if (limits.canStart !== true) {
    const reason =
      (typeof limits.blockedReason === "string" && limits.blockedReason) ||
      (typeof limits.startBlockedReason === "string" && limits.startBlockedReason) ||
      "account cannot start a new sandbox";
    throw new Error(`Boat refuses sandbox start: ${reason}`);
  }

  const nextStartDollars =
    typeof limits.nextStartDollars === "number"
      ? limits.nextStartDollars
      : Number(limits.nextStartDollars ?? 0);
  if (Number.isFinite(nextStartDollars) && nextStartDollars > 0) {
    throw new Error(
      `Boat nextStartDollars is $${nextStartDollars} (refusing non-zero spend automatically; check \`boat billing\`).`,
    );
  }

  const planIncluded =
    typeof limits.planIncluded === "object" && limits.planIncluded !== null
      ? (limits.planIncluded as JsonObject)
      : null;
  if (planIncluded && "vmHoursRemaining" in planIncluded) {
    const remaining = Number(planIncluded.vmHoursRemaining ?? 0);
    const wallet =
      typeof limits.wallet === "object" && limits.wallet !== null ? (limits.wallet as JsonObject) : null;
    const paid = [limits.creditBalanceHours, limits.packBalanceHours, wallet?.balanceDollars].some(
      (balance) => {
        const value = Number(balance ?? 0);
        return Number.isFinite(value) && value > 0;
      },
    );
    if ((!Number.isFinite(remaining) || remaining <= 0) && !paid) {
      throw new Error(
        "Boat planIncluded.vmHoursRemaining is 0 and no credit, pack or wallet balance remains; check `boat billing`.",
      );
    }
  }
}

async function createRepoArchive(
  dirty: boolean,
): Promise<{ tempDir: string; archivePath: string; bytes: Uint8Array }> {
  const tempDir = mkdtempSync(join(tmpdir(), "belljar-ci-boat-"));
  const archivePath = join(tempDir, "repo.tar.gz");

  if (dirty) {
    // Only git-visible files: tracked plus untracked-but-not-ignored, so .gitignore'd secrets never leave the laptop.
    const listed = await runCaptured([
      "git",
      "-C",
      REPO_ROOT,
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ]);
    if (listed.exitCode !== 0) {
      rmSync(tempDir, { recursive: true, force: true });
      throw new Error(`git ls-files failed: ${listed.stderr.trim() || listed.stdout.trim()}`);
    }
    const files = [...new Set(listed.stdout.split("\0"))].filter((file) => {
      if (file === "") return false;
      try {
        return !lstatSync(join(REPO_ROOT, file)).isDirectory(); // drops deleted files and submodule dirs
      } catch {
        return false;
      }
    });
    const listPath = join(tempDir, "files.list");
    writeFileSync(listPath, `${files.join("\0")}\0`);
    const tar = await runCaptured(["tar", "-czf", archivePath, "-C", REPO_ROOT, "--null", "-T", listPath], {
      env: { COPYFILE_DISABLE: "1" },
    });
    if (tar.exitCode !== 0) {
      rmSync(tempDir, { recursive: true, force: true });
      throw new Error(`Failed to archive working tree: ${tar.stderr.trim() || tar.stdout.trim()}`);
    }
  } else {
    // Archive the resolved commit, not the moving HEAD ref, so the logged SHA is exactly what runs.
    const head = await runCaptured(["git", "-C", REPO_ROOT, "rev-parse", "--verify", "HEAD^{commit}"]);
    const sha = head.stdout.trim();
    if (head.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
      rmSync(tempDir, { recursive: true, force: true });
      throw new Error(`git rev-parse HEAD failed: ${head.stderr.trim() || sha}`);
    }
    console.log(`[ci:boat] Commit: ${sha}`);
    const archive = await runCaptured([
      "git",
      "-C",
      REPO_ROOT,
      "archive",
      "--format=tar.gz",
      "-o",
      archivePath,
      sha,
    ]);
    if (archive.exitCode !== 0) {
      rmSync(tempDir, { recursive: true, force: true });
      throw new Error(`git archive ${sha} failed: ${archive.stderr.trim() || archive.stdout.trim()}`);
    }
  }

  const bytes = new Uint8Array(readFileSync(archivePath));
  return { tempDir, archivePath, bytes };
}

function parseSandboxId(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`;
  const frames = parseJsonLines(combined);
  for (const frame of frames) {
    if (frame.event === "created" && typeof frame.id === "string" && frame.id.length > 0) {
      return frame.id;
    }
  }
  for (const frame of frames) {
    if (typeof frame.id === "string" && frame.id.length > 0) {
      return frame.id;
    }
  }
  const match = /sandbox id:\s*(\S+)/i.exec(combined);
  return match?.[1] ?? null;
}

async function createSandbox(boatBin: string, options: CliOptions): Promise<string> {
  const args = [
    boatBin,
    "new",
    "--json",
    "--no-update",
    "--no-snapshots",
    "--name",
    options.name,
    "--type",
    options.machineType,
    "--ttl",
    String(options.ttlSeconds),
  ];
  if (options.fromSnapshot) {
    args.push("--from", options.fromSnapshot);
  }

  const res = await runCaptured(args);
  if (res.exitCode !== 0) {
    throw new Error(`boat new failed (${res.exitCode}): ${(res.stderr || res.stdout).trim()}`);
  }
  const sandboxId = parseSandboxId(res.stdout, res.stderr);
  if (!sandboxId) {
    throw new Error(`Could not parse sandbox id from boat new output: ${res.stdout.slice(0, 300)}`);
  }
  return sandboxId;
}

async function boatExec(
  boatBin: string,
  sandboxId: string,
  script: string,
  timeoutSecs = 90,
): Promise<CommandResult> {
  return runCaptured([
    boatBin,
    "exec",
    "--json",
    "--no-update",
    "--timeout",
    String(timeoutSecs),
    sandboxId,
    "--",
    "bash",
    "-lc",
    script,
  ]);
}

async function uploadBytes(
  boatBin: string,
  sandboxId: string,
  bytes: Uint8Array,
  remotePath: string,
  signal: AbortSignal,
): Promise<void> {
  const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
  const stagingDir = "/tmp/belljar-ci-up";

  const init = await boatExec(boatBin, sandboxId, `rm -rf ${stagingDir} && mkdir -p ${stagingDir}`);
  if (init.exitCode !== 0) {
    throw new Error(`Remote staging mkdir failed: ${(init.stderr || init.stdout).trim()}`);
  }

  const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_RAW_BYTES));
  let nextChunk = 0;

  async function worker(): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const index = nextChunk;
      nextChunk += 1;
      if (index >= totalChunks) return;
      const start = index * CHUNK_RAW_BYTES;
      const slice = bytes.subarray(start, Math.min(start + CHUNK_RAW_BYTES, bytes.byteLength));
      const b64 = Buffer.from(slice).toString("base64");
      const chunkFile = `${stagingDir}/${String(index).padStart(6, "0")}`;
      const res = await boatExec(
        boatBin,
        sandboxId,
        `printf %s ${shellQuote(b64)} > ${shellQuote(chunkFile)}`,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `Chunk ${index + 1}/${totalChunks} upload failed: ${(res.stderr || res.stdout).trim()}`,
        );
      }
    }
  }

  const workerCount = Math.min(UPLOAD_CONCURRENCY, totalChunks);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  signal.throwIfAborted();

  const assemble = await boatExec(
    boatBin,
    sandboxId,
    `LC_ALL=C cat ${stagingDir}/* | base64 -d > ${shellQuote(remotePath)} && sha256sum ${shellQuote(remotePath)} && rm -rf ${stagingDir}`,
  );
  const stdout = unwrapExecStdout(assemble.stdout);
  if (assemble.exitCode !== 0 || !stdout.includes(expectedSha256)) {
    throw new Error(
      `SHA-256 verification failed for ${remotePath}: expected ${expectedSha256}, got ${stdout.slice(0, 200)}`,
    );
  }
}

function buildRemoteVerifyScript(expectedBunVersion: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:$PATH"
EXPECTED_BUN_VERSION=${shellQuote(expectedBunVersion)}
WORKDIR=${shellQuote(REMOTE_WORKDIR)}
ARCHIVE=${shellQuote(REMOTE_ARCHIVE_PATH)}

echo "=== [1/7] Unpacking repository and preparing environment ==="
uname -srm
if [ -f /etc/os-release ]; then
  . /etc/os-release
  echo "OS: \${PRETTY_NAME:-unknown}"
fi

rm -rf "\${WORKDIR}"
mkdir -p "\${WORKDIR}"
tar -xzf "\${ARCHIVE}" -C "\${WORKDIR}"
rm -f "\${ARCHIVE}"
cd "\${WORKDIR}"

# Initialize a minimal git index so check:docs (git ls-files) and Biome VCS ignore work identically to a checkout
git init -q
git add -A

# Ensure base packages (curl, unzip, xz-utils, gcc)
NEED_APT=()
command -v curl >/dev/null 2>&1 || NEED_APT+=(curl ca-certificates)
command -v unzip >/dev/null 2>&1 || NEED_APT+=(unzip)
command -v xz >/dev/null 2>&1 || NEED_APT+=(xz-utils)
command -v gcc >/dev/null 2>&1 || NEED_APT+=(build-essential)
if [ "\${#NEED_APT[@]}" -gt 0 ]; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends "\${NEED_APT[@]}"
fi

# Ensure Bun \${EXPECTED_BUN_VERSION}
CURRENT_BUN=""
if command -v bun >/dev/null 2>&1; then
  CURRENT_BUN="$(bun --version 2>/dev/null || true)"
fi
if [ "\${CURRENT_BUN}" != "\${EXPECTED_BUN_VERSION}" ]; then
  echo "Installing Bun \${EXPECTED_BUN_VERSION} (found: \${CURRENT_BUN:-none})..."
  curl -fsSL https://bun.sh/install | bash -s "bun-v\${EXPECTED_BUN_VERSION}"
  export PATH="$HOME/.bun/bin:$PATH"
fi
ACTUAL_BUN="$(bun --version)"
if [ "\${ACTUAL_BUN}" != "\${EXPECTED_BUN_VERSION}" ]; then
  echo "ERROR: expected Bun \${EXPECTED_BUN_VERSION}, got \${ACTUAL_BUN}" >&2
  exit 1
fi

# Ensure Node.js v24+
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
fi
if [ "\${NODE_MAJOR}" -lt 24 ]; then
  echo "Installing Node.js v24+ (found major: \${NODE_MAJOR})..."
  NODE_SHASUMS="$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)"
  NODE_TARBALL="$(printf '%s\n' "\${NODE_SHASUMS}" | awk '/linux-x64\\.tar\\.xz$/ { print $2; exit }')"
  NODE_SHA="$(printf '%s\n' "\${NODE_SHASUMS}" | awk '/linux-x64\\.tar\\.xz$/ { print $1; exit }')"
  if [ -z "\${NODE_TARBALL}" ] || [ -z "\${NODE_SHA}" ]; then
    echo "ERROR: could not resolve Node.js v24 linux-x64 tarball" >&2
    exit 1
  fi
  curl -fsSL "https://nodejs.org/dist/latest-v24.x/\${NODE_TARBALL}" -o "/tmp/\${NODE_TARBALL}"
  echo "\${NODE_SHA}  /tmp/\${NODE_TARBALL}" | sha256sum -c -
  sudo tar -xJf "/tmp/\${NODE_TARBALL}" -C /usr/local --strip-components=1
  rm -f "/tmp/\${NODE_TARBALL}"
fi

# Ensure Google Chrome Stable
if ! command -v google-chrome-stable >/dev/null 2>&1; then
  echo "Installing Google Chrome Stable..."
  curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o /tmp/google-chrome-stable.deb
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends /tmp/google-chrome-stable.deb
  rm -f /tmp/google-chrome-stable.deb
fi

CHROME_BIN="$(command -v google-chrome-stable)"
CHROME_VER="$("\${CHROME_BIN}" --version)"
CHROME_SHA="$(sha256sum "\${CHROME_BIN}" | awk '{print $1}')"
echo "Bun:    \${ACTUAL_BUN}"
echo "Node:   $(node --version)"
echo "GCC:    $(gcc --version | head -n 1)"
echo "Chrome: \${CHROME_VER} (sha256:\${CHROME_SHA})"

echo ""
echo "=== [2/7] bun install --frozen-lockfile ==="
bun install --frozen-lockfile

echo ""
echo "=== [3/7] bun run check:ci ==="
bun run check:ci

echo ""
echo "=== [4/7] Verify Node.js ESM import of packages/sdk/dist/index.js ==="
node -e "import('./packages/sdk/dist/index.js').then((m) => { if (typeof m.createBrowser !== 'function') process.exit(1); console.log('SDK ESM exports:', Object.keys(m).length); })"

echo ""
echo "=== [5/7] Validate deploy and rootfs shell scripts ==="
bash -n deploy/install.sh
bash -n packages/sandbox/rootfs/build-rootfs.sh
echo "Shell syntax checks: PASS"

echo ""
echo "=== [6/7] Strict GCC builds of Linux sandbox C sources ==="
gcc -O2 -Wall -Wextra -Werror packages/sandbox/guest/init.c -o /tmp/belljar-init
LIBC_A="$(gcc -print-file-name=libc.a)"
if [ -n "\${LIBC_A}" ] && [ "\${LIBC_A}" != "libc.a" ] && [ -f "\${LIBC_A}" ]; then
  gcc -O2 -static -Wall -Wextra -Werror packages/sandbox/guest/init.c -o /tmp/belljar-init-static
  echo "Static guest init build: PASS (\${LIBC_A})"
else
  echo "Static guest init build: SKIP (libc.a not installed)"
fi
gcc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o /tmp/belljar-prewarm-cache
rm -f /tmp/belljar-init /tmp/belljar-init-static /tmp/belljar-prewarm-cache
echo "Linux sandbox C builds: PASS"

echo ""
echo "=== [7/7] Verify 0 leftover Chrome/belljar PIDs ==="
LEFTOVER_PIDS="$(ps -eo pid=,comm=,args= | awk -v self="$$" '
  $1 == self { next }
  $2 ~ /^(awk|mawk|gawk|ps)$/ { next }
  /belljar-ci-verify\\.sh/ { next }
  $2 ~ /^((google-)?chrome|chromium|belljar-daemon|belljar-router|firecracker)/ || /packages\\/(cli|daemon|fleet)\\/src\\// {
    print
  }
')"
if [ -n "\${LEFTOVER_PIDS}" ]; then
  echo "FAIL: leftover Chrome/belljar processes detected:" >&2
  echo "\${LEFTOVER_PIDS}" >&2
  exit 1
fi
echo "Process hygiene: PASS (0 leftover Chrome/belljar PIDs)"
echo ""
echo "Boat Ubuntu 24.04 x86_64 CI: ALL GATES PASSED"
`;
}

function isNotFoundInfoResult(res: CommandResult): boolean {
  if (res.exitCode === 0) return false;
  const combined = `${res.stdout}\n${res.stderr}`;
  for (const frame of parseJsonLines(combined)) {
    if (frame.status === 404 || frame.code === "not_found") {
      return true;
    }
  }
  return /\b404\b|not_found|not found/i.test(combined);
}

async function deleteAndVerifySandbox(boatBin: string, sandboxId: string): Promise<boolean> {
  console.log(`\n[ci:boat] Deleting sandbox ${sandboxId}...`);
  const del = await runCaptured([boatBin, "delete", "--yes", "--no-update", sandboxId]);
  if (del.exitCode !== 0) {
    const info = await runCaptured([boatBin, "info", "--json", "--no-update", sandboxId]);
    if (isNotFoundInfoResult(info)) {
      console.log(`[ci:boat] Verified sandbox ${sandboxId} deleted (boat info -> 404 not_found).`);
      return true;
    }
    console.error(
      `[ci:boat] WARNING: boat delete failed (${del.exitCode}): ${(del.stderr || del.stdout).trim()}`,
    );
    return false;
  }

  for (let attempt = 1; attempt <= DELETE_VERIFY_ATTEMPTS; attempt += 1) {
    const info = await runCaptured([boatBin, "info", "--json", "--no-update", sandboxId]);
    if (isNotFoundInfoResult(info)) {
      console.log(`[ci:boat] Verified sandbox ${sandboxId} deleted (boat info -> 404 not_found).`);
      return true;
    }
    if (attempt < DELETE_VERIFY_ATTEMPTS) {
      await Bun.sleep(DELETE_VERIFY_DELAY_MS);
    }
  }

  console.error(
    `[ci:boat] ERROR: sandbox ${sandboxId} still reported by \`boat info\` after deletion. ` +
      `Delete manually with: ${boatBin} delete --yes ${sandboxId}`,
  );
  return false;
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ci:boat] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const boatBin = resolveBoatBin();
  if (!boatBin) {
    console.error(
      "[ci:boat] Boat CLI not found.\n" +
        "Install the Boat CLI from https://boat.dev, sign in with `boat login` (or set BOAT_BIN), " +
        "and re-run `bun run ci:boat`.",
    );
    return 1;
  }

  const expectedBunVersion = readExpectedBunVersion();
  console.log(`[ci:boat] Checking Boat CLI auth and billing (${boatBin})...`);
  await ensureBoatReady(boatBin);

  console.log(`[ci:boat] Archiving repository (${options.dirty ? "working tree" : "git HEAD"})...`);
  const { tempDir, bytes } = await createRepoArchive(options.dirty);

  let sandboxId: string | null = null;
  let activeExecProc: Bun.Subprocess | null = null;
  let signalExitCode: number | null = null;
  let remoteExitCode = 1;
  let deletionFailed = false;
  const abort = new AbortController();

  const handleSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    signalExitCode = signal === "SIGINT" ? 130 : 143;
    abort.abort();
    console.error(`\n[ci:boat] Received ${signal}; terminating remote run and cleaning up sandbox...`);
    if (activeExecProc) {
      try {
        activeExecProc.kill(signal);
      } catch {
        // Process already exited
      }
    }
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    console.log(
      `[ci:boat] Booting Ubuntu 24.04 x86_64 sandbox (${options.name}, type=${options.machineType}, ttl=${options.ttlSeconds}s)...`,
    );
    sandboxId = await createSandbox(boatBin, options);
    console.log(`[ci:boat] Sandbox ready: ${sandboxId}`);
    abort.signal.throwIfAborted();

    const archiveKib = Math.ceil(bytes.byteLength / 1024);
    console.log(`[ci:boat] Uploading repository archive (${archiveKib} KiB) over HTTPS...`);
    await uploadBytes(boatBin, sandboxId, bytes, REMOTE_ARCHIVE_PATH, abort.signal);

    const verifyScript = buildRemoteVerifyScript(expectedBunVersion);
    const scriptB64 = Buffer.from(verifyScript, "utf8").toString("base64");
    const uploadScript = await boatExec(
      boatBin,
      sandboxId,
      `printf %s ${shellQuote(scriptB64)} | base64 -d > ${shellQuote(REMOTE_SCRIPT_PATH)} && chmod +x ${shellQuote(REMOTE_SCRIPT_PATH)}`,
    );
    if (uploadScript.exitCode !== 0) {
      throw new Error(
        `Failed to install verification script: ${(uploadScript.stderr || uploadScript.stdout).trim()}`,
      );
    }

    abort.signal.throwIfAborted();
    console.log("[ci:boat] Running full Linux x86_64 verification inside sandbox...\n");
    activeExecProc = Bun.spawn(
      [
        boatBin,
        "exec",
        "--no-update",
        "--stream",
        "--timeout",
        "0",
        sandboxId,
        "--",
        "bash",
        REMOTE_SCRIPT_PATH,
      ],
      {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    remoteExitCode = await activeExecProc.exited;
    activeExecProc = null;
  } catch (err) {
    if (signalExitCode === null) throw err; // a signal-triggered abort is reported via its exit code
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    rmSync(tempDir, { recursive: true, force: true });

    if (sandboxId) {
      const shouldKeep = options.keepOnFail && (remoteExitCode !== 0 || signalExitCode !== null);
      if (shouldKeep) {
        console.error(
          `\n[ci:boat] Keeping failed sandbox ${sandboxId} due to --keep-on-fail.\n` +
            `  Inspect: ${boatBin} exec ${sandboxId} -- bash\n` +
            `  Delete:  ${boatBin} delete --yes ${sandboxId}`,
        );
      } else {
        const deleted = await deleteAndVerifySandbox(boatBin, sandboxId);
        if (!deleted) {
          deletionFailed = true;
        }
      }
    }
  }

  if (signalExitCode !== null) {
    return signalExitCode;
  }
  if (remoteExitCode !== 0) {
    return remoteExitCode;
  }
  return deletionFailed ? 1 : 0;
}

try {
  const exitCode = await main();
  process.exit(exitCode);
} catch (err) {
  console.error(`[ci:boat] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
