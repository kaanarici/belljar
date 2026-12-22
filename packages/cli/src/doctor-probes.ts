// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { debuglog } from "node:util";
import {
  ChromeBinaryProbeError,
  inspectProcessGroup,
  isProcessAlive,
  isProcessGroupAlive,
  type ProcessGroupMember,
} from "@belljar/engine";
import { LOCAL_DAEMON_SPEC } from "./local-daemon-gen.ts";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  reason?: string;
  detail: string;
  hint?: string;
  ms: number;
}

const DEFAULT_NETNS_HELPER_SOCKET = "/run/belljar/netns-helper.sock";
const STATE_PROBE_BYTES = 4_096;
const OWNER_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const SANDBOX_DISABLE_FLAGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-seccomp-filter-sandbox",
  "--disable-namespace-sandbox",
];

function elapsedMs(t0: number): number {
  return Math.max(0, Math.round(performance.now() - t0));
}

function passCheck(name: string, detail: string, t0: number): DoctorCheck {
  return { name, ok: true, detail, ms: elapsedMs(t0) };
}

function failCheck(name: string, reason: string, detail: string, hint: string, t0: number): DoctorCheck {
  return { name, ok: false, reason, detail, hint, ms: elapsedMs(t0) };
}

function readJsonField(path: string, label: string, field: string): unknown {
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)[field];
  } catch (error) {
    debuglog("belljar")(`doctor: unreadable ${label}: ${String(error)}`);
    return undefined;
  }
}

export interface ProbeOwnerStateOptions {
  nowMs?: number;
  tombstoneTtlMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

/** Read-only check of `<stateDir>/o` for orphaned owner records (dead PID / corrupt JSON) or expired tombstones. */
export function probeOwnerState(stateDir: string, options: ProbeOwnerStateOptions = {}): DoctorCheck {
  const t0 = performance.now();
  const ownerDir = join(stateDir, LOCAL_DAEMON_SPEC.ownerDir);
  if (!existsSync(ownerDir)) return passCheck("owner_state", `${ownerDir} absent (owner mode inactive)`, t0);
  let entries: string[];
  try {
    entries = readdirSync(ownerDir).sort();
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return failCheck(
      "owner_state",
      "owner_dir_unreadable",
      `Could not inspect ${ownerDir} (${err.code ?? err.message})`,
      `Verify permissions on ${ownerDir} or set BELLJAR_RUNTIME_DIR to a readable runtime directory`,
      t0,
    );
  }
  const nowMs = options.nowMs ?? Date.now();
  const tombstoneTtlMs = options.tombstoneTtlMs ?? OWNER_TOMBSTONE_TTL_MS;
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  let liveOwners = 0;
  let orphanedOwners = 0;
  let freshTombstones = 0;
  let staleTombstones = 0;

  for (const name of entries) {
    if (name === "agent.json") continue;
    const fullPath = join(ownerDir, name);
    if (name.endsWith(".json")) {
      const pid = readJsonField(fullPath, `owner record ${name}`, "pid");
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && checkAlive(pid)) liveOwners += 1;
      else orphanedOwners += 1;
    } else if (name.endsWith(".tomb")) {
      const atMs = readJsonField(fullPath, `owner tombstone ${name}`, "atMs");
      if (typeof atMs === "number" && Number.isFinite(atMs) && nowMs - atMs <= tombstoneTtlMs)
        freshTombstones += 1;
      else staleTombstones += 1;
    }
  }

  const detail = `${ownerDir}: ${liveOwners} live owner(s), ${orphanedOwners} orphaned, ${freshTombstones} active tombstone(s), ${staleTombstones} stale`;
  if (orphanedOwners > 0 || staleTombstones > 0) {
    return failCheck(
      "owner_state",
      orphanedOwners > 0 ? "orphaned_owner_records" : "stale_owner_tombstones",
      detail,
      `Run "belljar daemon stop" or restart the local daemon to reap orphaned owner files and compact expired tombstones under ${ownerDir}`,
      t0,
    );
  }
  return passCheck("owner_state", detail, t0);
}

/** Session owners are opt-in: this host uses them when asked to, or when it already has owner records. */
export function usesSessionOwners(stateDir: string): boolean {
  return (
    process.env[LOCAL_DAEMON_SPEC.envSessionOwners] === "1" ||
    existsSync(join(stateDir, LOCAL_DAEMON_SPEC.ownerDir))
  );
}

export async function probeFdHandoff(): Promise<DoctorCheck> {
  const t0 = performance.now();
  try {
    const { verifyFdHandoff } = await import("@belljar/daemon/fdpass");
    const { libPath } = await verifyFdHandoff();
    return passCheck("fd_handoff", `SCM_RIGHTS pass and Bun fd adoption via ${libPath}`, t0);
  } catch (error) {
    return failCheck(
      "fd_handoff",
      "fd_helper_unavailable",
      error instanceof Error ? error.message : String(error),
      "Session owners need a small native helper. Install a C compiler to build it (Debian/Ubuntu: apt install gcc libc6-dev; macOS: xcode-select --install)",
      t0,
    );
  }
}

export function probeStateDir(stateDir: string): DoctorCheck {
  const t0 = performance.now();
  const probePath = join(stateDir, `.doctor-probe-${process.pid}-${randomBytes(4).toString("hex")}`);
  let fd: number | null = null;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fd = openSync(probePath, "wx", 0o600);
    const payload = Buffer.alloc(STATE_PROBE_BYTES, 0x62);
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    rmSync(probePath);
    return passCheck("state_dir", `${stateDir} (write/sync/remove ${STATE_PROBE_BYTES}B verified)`, t0);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        debuglog("belljar")(`doctor: probe close failed: ${String(closeErr)}`);
      }
    }
    try {
      rmSync(probePath, { force: true });
    } catch (rmErr) {
      debuglog("belljar")(`doctor: probe cleanup failed: ${String(rmErr)}`);
    }
    const err = error as NodeJS.ErrnoException;
    const code = err.code ?? "UNKNOWN";
    const [reason, detail, hint] =
      code === "EACCES" || code === "EROFS" || code === "EPERM"
        ? [
            "state_dir_read_only",
            `${stateDir} is not writable (${code}: ${err.message})`,
            `Make ${stateDir} writable or set BELLJAR_RUNTIME_DIR to a writable directory`,
          ]
        : code === "ENOSPC" || code === "EDQUOT"
          ? [
              "state_dir_full",
              `${stateDir} has no free space (${code}: ${err.message})`,
              `Free disk space on ${stateDir} or set BELLJAR_RUNTIME_DIR to a volume with free space`,
            ]
          : [
              "state_dir_unavailable",
              `${stateDir} write/sync probe failed (${code}: ${err.message})`,
              `Ensure ${stateDir} is a writable directory or set BELLJAR_RUNTIME_DIR`,
            ];
    return failCheck("state_dir", reason, detail, hint, t0);
  }
}

export async function probeManagedNetnsHelper(
  socketPath = process.env.BELLJAR_NETNS_HELPER_SOCKET?.trim() || DEFAULT_NETNS_HELPER_SOCKET,
  platform: NodeJS.Platform = process.platform,
): Promise<DoctorCheck> {
  const t0 = performance.now();
  const failNetns = (detail: string, hint: string) =>
    failCheck("managed_netns", "netns_helper_unavailable", detail, hint, t0);
  if (platform !== "linux") {
    return failNetns(
      `Managed netns isolation requires Linux with belljar netns-helper (host is ${platform})`,
      "Run without --managed on macOS, or deploy on Linux with the belljar netns-helper systemd socket unit",
    );
  }
  try {
    if (!statSync(socketPath).isSocket()) {
      return failNetns(
        `${socketPath} exists but is not a Unix domain socket`,
        "Install and enable the belljar netns-helper systemd socket unit, or run without --managed",
      );
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return failNetns(
      `Managed netns helper socket unavailable at ${socketPath} (${err.code ?? err.message})`,
      "Install and enable the belljar netns-helper systemd socket unit, or run without --managed for local mode",
    );
  }

  const connected = await new Promise<{ ok: true } | { ok: false; detail: string }>((resolveConn) => {
    const sock = net.createConnection({ path: socketPath });
    let settled = false;
    const done = (res: { ok: true } | { ok: false; detail: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolveConn(res);
    };
    const timer = setTimeout(() => done({ ok: false, detail: `connect timed out at ${socketPath}` }), 300);
    timer.unref?.();
    sock.once("connect", () => done({ ok: true }));
    sock.once("error", (err: NodeJS.ErrnoException) =>
      done({ ok: false, detail: `${socketPath} (${err.code ?? err.message})` }),
    );
  });

  if (!connected.ok) {
    return failNetns(
      `Managed netns helper unreachable: ${connected.detail}`,
      "Start the belljar netns-helper systemd socket service and verify peer permissions, or run without --managed",
    );
  }
  return passCheck("managed_netns", `Managed netns helper socket reachable at ${socketPath}`, t0);
}

export function preflightSandbox(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): DoctorCheck | null {
  const t0 = performance.now();
  if (uid === 0) {
    return failCheck(
      "sandbox",
      "running_as_root",
      "Refusing to launch sandboxed Chrome as root (uid=0)",
      "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
      t0,
    );
  }
  if (platform === "linux") {
    const sysctls: ReadonlyArray<{ path: string; label: string }> = [
      { path: "/proc/sys/kernel/unprivileged_userns_clone", label: "kernel.unprivileged_userns_clone" },
      { path: "/proc/sys/user/max_user_namespaces", label: "user.max_user_namespaces" },
    ];
    for (const { path, label } of sysctls) {
      if (!existsSync(path)) continue;
      try {
        if (readFileSync(path, "utf8").trim() === "0") {
          return failCheck(
            "sandbox",
            "user_namespaces_disabled",
            `Linux unprivileged user namespaces disabled (${label}=0)`,
            `Enable unprivileged user namespaces (${label}=1 or >0, or use a container seccomp profile permitting unshare(CLONE_NEWUSER)); never use --no-sandbox`,
            t0,
          );
        }
      } catch (error) {
        debuglog("belljar")(`doctor: could not read ${path}: ${String(error)}`);
      }
    }
  }
  return null;
}

function readProcessCmdlines(
  pids: readonly number[],
  platform: NodeJS.Platform,
): Array<{ pid: number; cmdline: string }> {
  const uniquePids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (uniquePids.length === 0) return [];
  if (platform === "linux") {
    const out: Array<{ pid: number; cmdline: string }> = [];
    for (const targetPid of uniquePids) {
      try {
        const cmdline = readFileSync(`/proc/${targetPid}/cmdline`, "utf8").replace(/\0/g, " ");
        out.push({ pid: targetPid, cmdline });
      } catch (error) {
        debuglog("belljar")(`doctor: /proc/${targetPid}/cmdline unreadable: ${String(error)}`);
      }
    }
    return out;
  }
  try {
    const raw = execFileSync("ps", ["-o", "pid=,args=", "-p", uniquePids.join(",")], {
      encoding: "utf8",
      timeout: 500,
    });
    const out: Array<{ pid: number; cmdline: string }> = [];
    for (const line of raw.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      out.push({ pid: Number.parseInt(m[1] ?? "0", 10), cmdline: m[2] ?? "" });
    }
    return out;
  } catch (error) {
    debuglog("belljar")(`doctor: ps cmdline inspection failed: ${String(error)}`);
    return [];
  }
}

export function inspectLiveSandbox(pid: number, platform: NodeJS.Platform = process.platform): DoctorCheck {
  const t0 = performance.now();
  const uid = process.getuid?.();
  const members = inspectProcessGroup(pid);
  const cmdlines = readProcessCmdlines([pid, ...members.map((m) => m.pid)], platform);

  for (const entry of cmdlines) {
    for (const flag of SANDBOX_DISABLE_FLAGS) {
      if (entry.cmdline.includes(flag)) {
        return failCheck(
          "sandbox",
          "sandbox_disabled",
          `Chrome pid=${entry.pid} (pgrp=${pid}) launched with forbidden sandbox-disabling flag ${flag}`,
          "Remove any wrapper or flag that passes --no-sandbox or disables the Chrome sandbox",
          t0,
        );
      }
    }
  }
  let extra = "";
  if (platform === "linux") {
    let seccompCount = 0;
    for (const member of members) {
      try {
        if (/^Seccomp:\s*2\b/m.test(readFileSync(`/proc/${member.pid}/status`, "utf8"))) seccompCount += 1;
      } catch (error) {
        debuglog("belljar")(`doctor: skipped /proc/${member.pid}/status: ${String(error)}`);
      }
    }
    extra = `, seccomp-filter=${seccompCount}`;
  }
  return passCheck(
    "sandbox",
    `Chrome sandbox active (non-root uid=${uid ?? "?"}, no --no-sandbox, pgrp=${pid} procs=${members.length}${extra})`,
    t0,
  );
}

export function classifyChromeBinaryFailure(error: unknown, t0: number): DoctorCheck {
  const msg = error instanceof Error ? error.message : String(error);
  const reason = error instanceof ChromeBinaryProbeError ? error.reason : "chrome_missing";
  const defaultHint = "Install Google Chrome Stable or set BELLJAR_CHROME_PATH=/path/to/google-chrome";
  const hints: Record<string, string> = {
    chrome_missing: defaultHint,
    chrome_version_timeout:
      "Chrome --version hung; check BELLJAR_CHROME_PATH, filesystem mounts, or reinstall Google Chrome",
    chrome_version_failed:
      "Chrome --version crashed; verify shared libraries (e.g. ldd) and executable integrity",
    chrome_corrupt:
      "Chrome binary is corrupt or non-executable; reinstall Google Chrome or fix BELLJAR_CHROME_PATH",
  };
  return failCheck("chrome_binary", reason, msg, hints[reason] ?? defaultHint, t0);
}

const LAUNCH_FAILURE_RULES: ReadonlyArray<readonly [RegExp, string, string, string]> = [
  [
    /running as root without --no-sandbox/i,
    "sandbox",
    "running_as_root",
    "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
  ],
  [
    /no usable sandbox|failed to move to new namespace|unprivileged user namespaces|suid sandbox/i,
    "sandbox",
    "user_namespaces_disabled",
    "Enable unprivileged user namespaces (in containers, use a seccomp profile permitting unshare(CLONE_NEWUSER)); never pass --no-sandbox",
  ],
  [
    /timed out|deadline|timeout/i,
    "cold_launch",
    "chrome_launch_timeout",
    "Chrome did not reply over stdio pipe fd 3/4 within the doctor timeout; check BELLJAR_CHROME_PATH and host load",
  ],
];

export function classifyLaunchFailure(error: unknown, t0: number): DoctorCheck {
  const msg = error instanceof Error ? error.message : String(error);
  for (const [pattern, name, reason, hint] of LAUNCH_FAILURE_RULES) {
    if (pattern.test(msg)) return failCheck(name, reason, msg, hint, t0);
  }
  return failCheck(
    "cold_launch",
    "chrome_launch_crashed",
    msg,
    "Ensure Google Chrome can launch with --headless=new and stdio pipe fd 3/4 on this host",
    t0,
  );
}

export async function verifyProcessGroupReap(
  pgids: readonly number[],
  pollBudgetMs = 600,
): Promise<{ check: DoctorCheck; leakedPids: number[]; leakedMembers: ProcessGroupMember[] }> {
  const t0 = performance.now();
  const uniquePgids = [...new Set(pgids.filter((p) => Number.isInteger(p) && p > 0))];
  const deadline = Date.now() + Math.max(80, pollBudgetMs);

  const anyAlive = () => uniquePgids.some((pgid) => isProcessAlive(pgid) || isProcessGroupAlive(pgid));
  while (Date.now() < deadline && anyAlive()) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const leakedMembers: ProcessGroupMember[] = [];
  const leakedPids = new Set<number>();
  for (const pgid of uniquePgids) {
    const members = inspectProcessGroup(pgid);
    for (const m of members) {
      leakedMembers.push(m);
      leakedPids.add(m.pid);
    }
    if (members.length === 0 && (isProcessAlive(pgid) || isProcessGroupAlive(pgid))) {
      leakedPids.add(pgid);
    }
    if (isProcessGroupAlive(pgid)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch (error) {
        debuglog("belljar")(`doctor: fallback SIGKILL for -${pgid} failed: ${String(error)}`);
      }
    }
  }

  const leakedList = [...leakedPids];
  if (leakedList.length === 0) {
    return {
      check: passCheck("process_reap", "0 leaked Chrome processes (whole process group reaped)", t0),
      leakedPids: [],
      leakedMembers: [],
    };
  }

  const zombiesUnderInit = leakedMembers.filter((m) => m.state.startsWith("Z") && m.ppid === 1);
  if (zombiesUnderInit.length > 0) {
    const desc = zombiesUnderInit.map((m) => `${m.pid}(${m.command}:${m.state})`).join(", ");
    return {
      check: failCheck(
        "process_reap",
        "missing_init_reaper",
        `Orphaned Chrome child process(es) left as zombies under PID 1: ${desc}`,
        "Run containers with --init (tini) or an init process that reaps orphaned children",
        t0,
      ),
      leakedPids: leakedList,
      leakedMembers,
    };
  }

  const desc =
    leakedMembers.length > 0
      ? leakedMembers.map((m) => `${m.pid}(${m.command}:${m.state},ppid=${m.ppid})`).join(", ")
      : leakedList.join(", ");
  return {
    check: failCheck(
      "process_reap",
      "process_group_leaked",
      `Chrome process group still alive after close: ${desc}`,
      "Check OS signal / process group cleanup permissions and container init reaping",
      t0,
    ),
    leakedPids: leakedList,
    leakedMembers,
  };
}
