// SPDX-License-Identifier: Apache-2.0
// GENERATED from scripts/catalog-gen-daemon.ts. Do not edit.
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LOCAL_DAEMON_SPEC = {
  lockFile: "daemon.lock",
  locatorFile: "daemon.json",
  keyFile: "daemon.key",
  journalFile: "daemon-journal.sqlite",
  ownerDir: "o",
  healthPath: "/v1/health",
  lockTimeoutMs: 20000,
  lockRetryMs: 30,
  staleEmptyLockAgeMs: 2000,
  defaultIdleShutdownMs: 60000,
  startupTimeoutMs: 15000,
  startupPollMs: 40,
  stopGraceMs: 13000,
  stopCommandTimeoutMs: 20000,
  daemonStopArgs: ["daemon", "stop", "--json"],
  daemonStartBaseArgs: [
    "daemon",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--backend",
    "local",
    "--warm-pool",
    "0",
  ],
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
