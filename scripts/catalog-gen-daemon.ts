// SPDX-License-Identifier: Apache-2.0
// Shared local-daemon launch/lock/stop spec and TS/Python/Go generators, plus stale-file drift check.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const TS_LOCAL_DAEMON_REL = "packages/cli/src/local-daemon-gen.ts";
export const PY_LOCAL_DAEMON_REL = "sdks/python/src/belljar/_generated/local_daemon.py";
export const GO_LOCAL_DAEMON_REL = "sdks/go/local_daemon_gen.go";

export const LOCAL_DAEMON_SPEC = {
  lockFile: "daemon.lock",
  locatorFile: "daemon.json",
  keyFile: "daemon.key",
  journalFile: "daemon-journal.sqlite",
  ownerDir: "o",
  healthPath: "/v1/health",
  stateHeader: "x-belljar-state",
  stateNone: "none",
  maxResponseBytes: 8 * 1024 * 1024,
  lockTimeoutMs: 20_000,
  lockRetryMs: 30,
  staleEmptyLockAgeMs: 2_000,
  defaultIdleShutdownMs: 60_000,
  startupTimeoutMs: 15_000,
  startupPollMs: 40,
  stopGraceMs: 10_000 + 3_000,
  stopCommandTimeoutMs: 20_000,
  daemonStopArgs: ["daemon", "stop", "--json"],
  daemonStartBaseArgs: "daemon --host 127.0.0.1 --port 0 --backend local --warm-pool 0".split(" "),
  stripProxyEnvVars: ["http_proxy", "https_proxy", "all_proxy"],
  noProxyValue: "127.0.0.1,localhost",
  envRuntimeDir: "BELLJAR_RUNTIME_DIR",
  envHome: "BELLJAR_HOME",
  envXdgRuntimeDir: "XDG_RUNTIME_DIR",
  envBin: "BELLJAR_BIN",
  envAllowLoopbackEgress: "BELLJAR_ALLOW_LOOPBACK_EGRESS",
  envIdleShutdownMs: "BELLJAR_DAEMON_IDLE_MS",
  envSessionOwners: "BELLJAR_SESSION_OWNERS",
} as const;
const quoteList = (vals: readonly string[]) => vals.map((v) => JSON.stringify(v)).join(", ");

const DAEMON_CONST_FIELDS: ReadonlyArray<
  readonly [keyof typeof LOCAL_DAEMON_SPEC, string, string, "str" | "ms" | "int"]
> = [
  ["lockFile", "DAEMON_LOCK_FILE", "daemonLockFile", "str"],
  ["locatorFile", "DAEMON_LOCATOR_FILE", "daemonLocatorFile", "str"],
  ["keyFile", "DAEMON_KEY_FILE", "daemonKeyFile", "str"],
  ["journalFile", "DAEMON_JOURNAL_FILE", "daemonJournalFile", "str"],
  ["ownerDir", "DAEMON_OWNER_DIR", "daemonOwnerDir", "str"],
  ["healthPath", "DAEMON_HEALTH_PATH", "daemonHealthPath", "str"],
  ["lockTimeoutMs", "DAEMON_LOCK_TIMEOUT_S", "daemonLockTimeout", "ms"],
  ["lockRetryMs", "DAEMON_LOCK_RETRY_S", "daemonLockRetry", "ms"],
  ["staleEmptyLockAgeMs", "DAEMON_STALE_EMPTY_LOCK_AGE_S", "daemonStaleEmptyLockAge", "ms"],
  ["defaultIdleShutdownMs", "DAEMON_DEFAULT_IDLE_SHUTDOWN_MS", "daemonDefaultIdleMs", "int"],
  ["startupTimeoutMs", "DAEMON_STARTUP_TIMEOUT_S", "daemonStartupTimeout", "ms"],
  ["startupPollMs", "DAEMON_STARTUP_POLL_S", "daemonStartupPoll", "ms"],
  ["stopGraceMs", "DAEMON_STOP_GRACE_S", "daemonStopGrace", "ms"],
  ["stopCommandTimeoutMs", "DAEMON_STOP_TIMEOUT_S", "daemonStopCommandTimeout", "ms"],
  ["noProxyValue", "DAEMON_NO_PROXY_VALUE", "daemonNoProxyValue", "str"],
  ["envRuntimeDir", "ENV_RUNTIME_DIR", "envRuntimeDir", "str"],
  ["envHome", "ENV_HOME", "envHome", "str"],
  ["envXdgRuntimeDir", "ENV_XDG_RUNTIME_DIR", "envXdgRuntimeDir", "str"],
  ["envBin", "ENV_BIN", "envBin", "str"],
  ["envAllowLoopbackEgress", "ENV_ALLOW_LOOPBACK_EGRESS", "envAllowLoopbackEgress", "str"],
  ["envIdleShutdownMs", "ENV_IDLE_SHUTDOWN_MS", "envIdleShutdownMs", "str"],
  ["envSessionOwners", "ENV_SESSION_OWNERS", "envSessionOwners", "str"],
];

export function renderTsLocalDaemon(): string {
  const { stateHeader: _sh, stateNone: _sn, maxResponseBytes: _mb, ...tsSpec } = LOCAL_DAEMON_SPEC;
  const specLines = Object.entries(tsSpec).map(([k, v]) => {
    if (!Array.isArray(v)) return `  ${k}: ${JSON.stringify(v)},`;
    const inline = `  ${k}: [${quoteList(v)}],`;
    return inline.length <= 108
      ? inline
      : `  ${k}: [\n${v.map((item) => `    ${JSON.stringify(item)},`).join("\n")}\n  ],`;
  });
  return `// SPDX-License-Identifier: Apache-2.0
// GENERATED from scripts/catalog-gen-daemon.ts. Do not edit.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LOCAL_DAEMON_SPEC = {
${specLines.join("\n")}
} as const;

const STRIP_PROXY_SET: ReadonlySet<string> = new Set(LOCAL_DAEMON_SPEC.stripProxyEnvVars);

export function resolveLocalDaemonRuntimeDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env[LOCAL_DAEMON_SPEC.envRuntimeDir]?.trim();
  if (override) return override;
  const belljarHome = env[LOCAL_DAEMON_SPEC.envHome]?.trim();
  if (belljarHome) return join(belljarHome, "run");
  const xdg = env[LOCAL_DAEMON_SPEC.envXdgRuntimeDir]?.trim();
  return xdg ? join(xdg, "belljar") : join(home, ".belljar", "run");
}

export function resolveLocalDaemonIdleShutdownMs(override?: number, env = process.env): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) return override;
  const raw = env[LOCAL_DAEMON_SPEC.envIdleShutdownMs]?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LOCAL_DAEMON_SPEC.defaultIdleShutdownMs;
}

export function cleanLocalDaemonEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIP_PROXY_SET.has(lower) || lower === "no_proxy") continue;
    out[key] = value;
  }
  out.NO_PROXY = LOCAL_DAEMON_SPEC.noProxyValue;
  out.no_proxy = LOCAL_DAEMON_SPEC.noProxyValue;
  return out;
}

export function buildLocalDaemonStartArgs(
  opts: {
    idleShutdownMs: number;
    keyPath: string;
    locatorPath: string;
    journalPath: string;
    allowLoopbackEgress: boolean;
    sessionOwners?: boolean;
    ownerDir?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args: string[] = [
    ...LOCAL_DAEMON_SPEC.daemonStartBaseArgs,
    "--idle-shutdown-ms",
    String(opts.idleShutdownMs),
    "--api-key-file",
    opts.keyPath,
    "--locator-file",
    opts.locatorPath,
    "--journal-db",
    opts.journalPath,
  ];
  if (opts.allowLoopbackEgress) args.push("--allow-loopback-egress");
  const useOwners = opts.sessionOwners ?? env[LOCAL_DAEMON_SPEC.envSessionOwners] === "1";
  if (useOwners) {
    args.push("--owner-dir", opts.ownerDir ?? join(dirname(opts.locatorPath), LOCAL_DAEMON_SPEC.ownerDir));
  }
  return args;
}
`;
}

function renderPythonDaemonBody(): string {
  return `def is_process_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextmanager
def with_daemon_lock(runtime_dir: Path, timeout_s: float = DAEMON_LOCK_TIMEOUT_S) -> Iterator[None]:
    runtime_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(runtime_dir, 0o700)
    lock_path = runtime_dir / DAEMON_LOCK_FILE
    deadline = time.monotonic() + timeout_s
    fd: int | None = None
    while time.monotonic() < deadline:
        try:
            fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.write(fd, f"{os.getpid()}\\n".encode("utf-8"))
            break
        except FileExistsError:
            try:
                raw = lock_path.read_text("utf-8").strip()
                if raw:
                    owner_pid = int(raw)
                    if owner_pid > 0 and not is_process_alive(owner_pid):
                        lock_path.unlink(missing_ok=True)
                        continue
                elif (time.time() - lock_path.stat().st_mtime) >= DAEMON_STALE_EMPTY_LOCK_AGE_S:
                    lock_path.unlink(missing_ok=True)
                    continue
            except (OSError, ValueError):
                pass
            time.sleep(DAEMON_LOCK_RETRY_S)
    if fd is None:
        raise TimeoutError(f"Timed out waiting for lock {lock_path}")
    try:
        yield
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        lock_path.unlink(missing_ok=True)


def clean_local_daemon_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    src = os.environ if base_env is None else base_env
    env = {k: v for k, v in src.items() if k.lower() not in DAEMON_STRIP_PROXY_ENV_VARS and k.lower() != "no_proxy"}
    env["NO_PROXY"] = DAEMON_NO_PROXY_VALUE
    env["no_proxy"] = DAEMON_NO_PROXY_VALUE
    return env


def build_daemon_start_args(
    binary: str,
    *,
    idle_shutdown_ms: int,
    key_path: Path,
    locator_path: Path,
    journal_path: Path,
    allow_loopback_egress: bool,
    session_owners: bool | None = None,
    owner_dir: Path | None = None,
) -> list[str]:
    cmd = [
        binary,
        *DAEMON_START_BASE_ARGS,
        "--idle-shutdown-ms", str(idle_shutdown_ms),
        "--api-key-file", str(key_path),
        "--locator-file", str(locator_path),
        "--journal-db", str(journal_path),
    ]
    if allow_loopback_egress:
        cmd.append("--allow-loopback-egress")
    use_owners = (os.environ.get(ENV_SESSION_OWNERS) == "1") if session_owners is None else session_owners
    if use_owners:
        cmd.extend(["--owner-dir", str(owner_dir if owner_dir is not None else locator_path.parent / DAEMON_OWNER_DIR)])
    return cmd


def run_cli_daemon_stop(
    binary: str, runtime_dir: Path, *, env: dict[str, str], timeout_s: float = DAEMON_STOP_TIMEOUT_S
) -> dict[str, Any]:
    stop_env = clean_local_daemon_env(env)
    stop_env[ENV_RUNTIME_DIR] = str(runtime_dir)
    res = subprocess.run(
        [binary, *DAEMON_STOP_ARGS],
        env=stop_env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout_s, check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"belljar daemon stop failed ({res.returncode}): {res.stderr.strip() or res.stdout.strip()}")
    out = res.stdout.strip()
    return json.loads(out) if out else {"ok": True, "stopped": False, "stale": False}`;
}

export function renderPythonLocalDaemon(): string {
  const s = LOCAL_DAEMON_SPEC;
  const pyLines = DAEMON_CONST_FIELDS.map(([k, py, , kind]) =>
    kind === "str"
      ? `${py}: str = ${JSON.stringify(s[k])}`
      : kind === "ms"
        ? `${py}: float = ${Number(s[k]) / 1000}`
        : `${py}: int = ${s[k]}`,
  );
  const pyTuples = [
    `DAEMON_STOP_ARGS: tuple[str, ...] = (${quoteList(s.daemonStopArgs)},)`,
    `DAEMON_START_BASE_ARGS: tuple[str, ...] = (${quoteList(s.daemonStartBaseArgs)},)`,
    `DAEMON_STRIP_PROXY_ENV_VARS: tuple[str, ...] = (${quoteList(s.stripProxyEnvVars)},)`,
  ];
  return [
    "# SPDX-License-Identifier: Apache-2.0\n# GENERATED from scripts/catalog-gen-daemon.ts (CLI browse-state.ts protocol). Do not edit.",
    "from __future__ import annotations\n\nimport json\nimport os\nimport subprocess\nimport time",
    "from collections.abc import Iterator\nfrom contextlib import contextmanager\nfrom pathlib import Path\nfrom typing import Any\n",
    ...pyLines.slice(0, 14),
    ...pyTuples,
    ...pyLines.slice(14),
    `\n\n${renderPythonDaemonBody()}\n`,
  ].join("\n");
}

function renderGoDaemonLock(): string {
  return `type CLIDaemonStopResult struct {
\tOK      bool \`json:"ok"\`
\tStopped bool \`json:"stopped"\`
\tPID     int  \`json:"pid,omitempty"\`
\tForced  bool \`json:"forced,omitempty"\`
\tStale   bool \`json:"stale"\`
}

func IsProcessAlive(pid int) bool {
\tif pid <= 0 {
\t\treturn false
\t}
\terr := syscall.Kill(pid, 0)
\tif err == nil || errors.Is(err, syscall.EPERM) {
\t\treturn true
\t}
\treturn false
}

func withDaemonLock(ctx context.Context, runtimeDir string, timeout time.Duration, fn func() error) error {
\tif err := os.MkdirAll(runtimeDir, 0o700); err != nil {
\t\treturn err
\t}
\t_ = os.Chmod(runtimeDir, 0o700)
\tlockPath := filepath.Join(runtimeDir, daemonLockFile)
\tif timeout <= 0 {
\t\ttimeout = daemonLockTimeout
\t}
\tdeadline := time.Now().Add(timeout)
\tvar lockFile *os.File
\tfor time.Now().Before(deadline) {
\t\tif err := ctx.Err(); err != nil {
\t\t\treturn err
\t\t}
\t\tf, err := os.OpenFile(lockPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
\t\tif err == nil {
\t\t\t_, _ = f.WriteString(strconv.Itoa(os.Getpid()) + "\\n")
\t\t\tlockFile = f
\t\t\tbreak
\t\t}
\t\tif !errors.Is(err, os.ErrExist) {
\t\t\treturn err
\t\t}
\t\tif rawBytes, readErr := os.ReadFile(lockPath); readErr == nil {
\t\t\traw := strings.TrimSpace(string(rawBytes))
\t\t\tif raw != "" {
\t\t\t\tif ownerPID, parseErr := strconv.Atoi(raw); parseErr == nil && ownerPID > 0 && !IsProcessAlive(ownerPID) {
\t\t\t\t\t_ = os.Remove(lockPath)
\t\t\t\t\tcontinue
\t\t\t\t}
\t\t\t} else if st, statErr := os.Stat(lockPath); statErr == nil && time.Since(st.ModTime()) >= daemonStaleEmptyLockAge {
\t\t\t\t_ = os.Remove(lockPath)
\t\t\t\tcontinue
\t\t\t}
\t\t}
\t\tselect {
\t\tcase <-ctx.Done():
\t\t\treturn ctx.Err()
\t\tcase <-time.After(daemonLockRetry):
\t\t}
\t}
\tif lockFile == nil {
\t\treturn fmt.Errorf("timed out waiting for lock %s", lockPath)
\t}
\tdefer func() {
\t\t_ = lockFile.Close()
\t\t_ = os.Remove(lockPath)
\t}()
\treturn fn()
}`;
}

function renderGoDaemonOps(stopArgs: string, startBaseArgs: string): string {
  const stripCond = [...LOCAL_DAEMON_SPEC.stripProxyEnvVars, "no_proxy"]
    .map((v) => `lower == ${JSON.stringify(v)}`)
    .join(" || ");
  return `func cleanLocalDaemonEnv(baseEnv []string) []string {
\tout := make([]string, 0, len(baseEnv)+2)
\tfor _, entry := range baseEnv {
\t\tkey, _, ok := strings.Cut(entry, "=")
\t\tif !ok {
\t\t\tcontinue
\t\t}
\t\tlower := strings.ToLower(key)
\t\tif ${stripCond} {
\t\t\tcontinue
\t\t}
\t\tout = append(out, entry)
\t}
\tout = append(out, "NO_PROXY="+daemonNoProxyValue, "no_proxy="+daemonNoProxyValue)
\treturn out
}

func buildDaemonStartArgs(idleMs int, keyPath, locatorPath, journalPath string, allowLoopback bool) []string {
\targs := []string{
\t\t${startBaseArgs},
\t\t"--idle-shutdown-ms", strconv.Itoa(idleMs),
\t\t"--api-key-file", keyPath,
\t\t"--locator-file", locatorPath,
\t\t"--journal-db", journalPath,
\t}
\tif allowLoopback {
\t\targs = append(args, "--allow-loopback-egress")
\t}
\tif os.Getenv(envSessionOwners) == "1" {
\t\targs = append(args, "--owner-dir", filepath.Join(filepath.Dir(locatorPath), daemonOwnerDir))
\t}
\treturn args
}

func runCLIDaemonStop(ctx context.Context, binary, runtimeDir string, baseEnv []string, timeout time.Duration) (CLIDaemonStopResult, error) {
\tif timeout <= 0 {
\t\ttimeout = daemonStopCommandTimeout
\t}
\tstopCtx, cancel := context.WithTimeout(ctx, timeout)
\tdefer cancel()
\tcmd := exec.CommandContext(stopCtx, binary, ${stopArgs})
\tcleaned := cleanLocalDaemonEnv(baseEnv)
\tenv := make([]string, 0, len(cleaned)+1)
\tprefix := envRuntimeDir + "="
\tfor _, entry := range cleaned {
\t\tif strings.HasPrefix(entry, prefix) {
\t\t\tcontinue
\t\t}
\t\tenv = append(env, entry)
\t}
\tenv = append(env, prefix+runtimeDir)
\tcmd.Env = env
\tvar stdout, stderr bytes.Buffer
\tcmd.Stdout = &stdout
\tcmd.Stderr = &stderr
\tif err := cmd.Run(); err != nil {
\t\tdetail := strings.TrimSpace(stderr.String())
\t\tif detail == "" {
\t\t\tdetail = strings.TrimSpace(stdout.String())
\t\t}
\t\treturn CLIDaemonStopResult{}, fmt.Errorf("belljar daemon stop failed: %w: %s", err, detail)
\t}
\tvar res CLIDaemonStopResult
\traw := strings.TrimSpace(stdout.String())
\tif raw == "" {
\t\treturn CLIDaemonStopResult{OK: true}, nil
\t}
\tif err := json.Unmarshal([]byte(raw), &res); err != nil {
\t\treturn CLIDaemonStopResult{}, err
\t}
\treturn res, nil
}`;
}

export function renderGoLocalDaemon(): string {
  const s = LOCAL_DAEMON_SPEC;
  const pkgs = "bytes context encoding/json errors fmt os os/exec path/filepath strconv strings syscall time";
  const consts = DAEMON_CONST_FIELDS.map(([k, , go, kind]): [string, string] => [
    go,
    kind === "str" ? JSON.stringify(s[k]) : kind === "ms" ? `${s[k]} * time.Millisecond` : String(s[k]),
  ]);
  const padWidth = Math.max(...consts.map(([k]) => k.length));
  return [
    "// SPDX-License-Identifier: Apache-2.0\n// Code generated from scripts/catalog-gen-daemon.ts (CLI browse-state.ts protocol). DO NOT EDIT.\n",
    "package belljar\n\nimport (",
    ...pkgs.split(" ").map((imp) => `\t${JSON.stringify(imp)}`),
    ")\n\nconst (",
    ...consts.map(([k, v]) => `\t${k.padEnd(padWidth)} = ${v}`),
    `)\n\n${renderGoDaemonLock()}\n\n${renderGoDaemonOps(quoteList(s.daemonStopArgs), quoteList(s.daemonStartBaseArgs))}\n`,
  ].join("\n");
}

function walkGeneratedDir(root: string, relDir: string, ext: string, out: string[]): void {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir).sort()) {
    if (entry === "__pycache__" || entry.startsWith(".")) continue;
    const full = join(absDir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkGeneratedDir(root, join(relDir, entry), ext, out);
    else if (st.isFile() && entry.endsWith(ext)) out.push(relative(root, full).replace(/\\/g, "/"));
  }
}

export function findUnexpectedGeneratedFiles(
  repoRoot: string,
  expected: Readonly<Record<string, string>>,
): string[] {
  const discovered: string[] = [];
  for (const [dir, ext] of [
    ["packages/contracts/src/generated", ".ts"],
    ["packages/sdk/src/generated", ".ts"],
    ["sdks/python/src/belljar/_generated", ".py"],
    ["sdks/go/v1_0", ".go"],
  ] as const) {
    walkGeneratedDir(repoRoot, dir, ext, discovered);
  }
  const goRoot = join(repoRoot, "sdks/go");
  if (existsSync(goRoot)) {
    for (const entry of readdirSync(goRoot).sort()) {
      if (entry.endsWith("_gen.go")) discovered.push(`sdks/go/${entry}`);
    }
  }
  const problems = discovered
    .filter((rel) => !(rel in expected))
    .map((rel) => `Unexpected stale file in generated catalog directory: ${rel}`);
  const tsAbs = join(repoRoot, TS_LOCAL_DAEMON_REL);
  if (!existsSync(tsAbs) || readFileSync(tsAbs, "utf8") !== renderTsLocalDaemon()) {
    problems.push(`Stale or hand-edited generated daemon file: ${TS_LOCAL_DAEMON_REL}`);
  }
  return problems;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  for (const [rel, body] of [
    [TS_LOCAL_DAEMON_REL, renderTsLocalDaemon()],
    [PY_LOCAL_DAEMON_REL, renderPythonLocalDaemon()],
    [GO_LOCAL_DAEMON_REL, renderGoLocalDaemon()],
  ] as const) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  console.log("Generated local daemon launchers (TS, Python, Go).");
}
