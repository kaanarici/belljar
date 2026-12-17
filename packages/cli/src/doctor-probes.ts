// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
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
const SANDBOX_DISABLE_FLAGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-seccomp-filter-sandbox",
  "--disable-namespace-sandbox",
];

function elapsedMs(t0: number): number {
  return Math.max(0, Math.round(performance.now() - t0));
}

export async function probeFdHandoff(): Promise<DoctorCheck> {
  const t0 = performance.now();
  try {
    const { verifyFdHandoff } = await import("@belljar/daemon/fdpass");
    const { libPath } = await verifyFdHandoff();
    return {
      name: "fd_handoff",
      ok: true,
      detail: `SCM_RIGHTS pass and Bun fd adoption via ${libPath}`,
      ms: elapsedMs(t0),
    };
  } catch (error) {
    return {
      name: "fd_handoff",
      ok: false,
      reason: "fd_helper_unavailable",
      detail: error instanceof Error ? error.message : String(error),
      hint: "Session owners cannot keep client sockets across an agent restart; reinstall the Belljar binary for this platform.",
      ms: elapsedMs(t0),
    };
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
    return {
      name: "state_dir",
      ok: true,
      detail: `${stateDir} (write/sync/remove ${STATE_PROBE_BYTES}B verified)`,
      ms: elapsedMs(t0),
    };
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
    if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
      return {
        name: "state_dir",
        ok: false,
        reason: "state_dir_read_only",
        detail: `${stateDir} is not writable (${code}: ${err.message})`,
        hint: `Make ${stateDir} writable or set BELLJAR_RUNTIME_DIR to a writable directory`,
        ms: elapsedMs(t0),
      };
    }
    if (code === "ENOSPC" || code === "EDQUOT") {
      return {
        name: "state_dir",
        ok: false,
        reason: "state_dir_full",
        detail: `${stateDir} has no free space (${code}: ${err.message})`,
        hint: `Free disk space on ${stateDir} or set BELLJAR_RUNTIME_DIR to a volume with free space`,
        ms: elapsedMs(t0),
      };
    }
    return {
      name: "state_dir",
      ok: false,
      reason: "state_dir_unavailable",
      detail: `${stateDir} write/sync probe failed (${code}: ${err.message})`,
      hint: `Ensure ${stateDir} is a writable directory or set BELLJAR_RUNTIME_DIR`,
      ms: elapsedMs(t0),
    };
  }
}

export async function probeManagedNetnsHelper(
  socketPath = process.env.BELLJAR_NETNS_HELPER_SOCKET?.trim() || DEFAULT_NETNS_HELPER_SOCKET,
  platform: NodeJS.Platform = process.platform,
): Promise<DoctorCheck> {
  const t0 = performance.now();
  if (platform !== "linux") {
    return {
      name: "managed_netns",
      ok: false,
      reason: "netns_helper_unavailable",
      detail: `Managed netns isolation requires Linux with belljar netns-helper (host is ${platform})`,
      hint: "Run without --managed on macOS, or deploy on Linux with the belljar netns-helper systemd socket unit",
      ms: elapsedMs(t0),
    };
  }
  try {
    const st = statSync(socketPath);
    if (!st.isSocket()) {
      return {
        name: "managed_netns",
        ok: false,
        reason: "netns_helper_unavailable",
        detail: `${socketPath} exists but is not a Unix domain socket`,
        hint: "Install and enable the belljar netns-helper systemd socket unit, or run without --managed",
        ms: elapsedMs(t0),
      };
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return {
      name: "managed_netns",
      ok: false,
      reason: "netns_helper_unavailable",
      detail: `Managed netns helper socket unavailable at ${socketPath} (${err.code ?? err.message})`,
      hint: "Install and enable the belljar netns-helper systemd socket unit, or run without --managed for local mode",
      ms: elapsedMs(t0),
    };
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
    return {
      name: "managed_netns",
      ok: false,
      reason: "netns_helper_unavailable",
      detail: `Managed netns helper unreachable: ${connected.detail}`,
      hint: "Start the belljar netns-helper systemd socket service and verify peer permissions, or run without --managed",
      ms: elapsedMs(t0),
    };
  }
  return {
    name: "managed_netns",
    ok: true,
    detail: `Managed netns helper socket reachable at ${socketPath}`,
    ms: elapsedMs(t0),
  };
}

export function preflightSandbox(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): DoctorCheck | null {
  const t0 = performance.now();
  if (uid === 0) {
    return {
      name: "sandbox",
      ok: false,
      reason: "running_as_root",
      detail: "Refusing to launch sandboxed Chrome as root (uid=0)",
      hint: "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
      ms: elapsedMs(t0),
    };
  }
  if (platform === "linux") {
    const sysctls: ReadonlyArray<{ path: string; label: string }> = [
      { path: "/proc/sys/kernel/unprivileged_userns_clone", label: "kernel.unprivileged_userns_clone" },
      { path: "/proc/sys/user/max_user_namespaces", label: "user.max_user_namespaces" },
    ];
    for (const { path, label } of sysctls) {
      if (!existsSync(path)) continue;
      try {
        const val = readFileSync(path, "utf8").trim();
        if (val === "0") {
          return {
            name: "sandbox",
            ok: false,
            reason: "user_namespaces_disabled",
            detail: `Linux unprivileged user namespaces disabled (${label}=0)`,
            hint: `Enable unprivileged user namespaces (${label}=1 or >0, or use a container seccomp profile permitting unshare(CLONE_NEWUSER)); never use --no-sandbox`,
            ms: elapsedMs(t0),
          };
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
        return {
          name: "sandbox",
          ok: false,
          reason: "sandbox_disabled",
          detail: `Chrome pid=${entry.pid} (pgrp=${pid}) launched with forbidden sandbox-disabling flag ${flag}`,
          hint: "Remove any wrapper or flag that passes --no-sandbox or disables the Chrome sandbox",
          ms: elapsedMs(t0),
        };
      }
    }
  }
  if (platform === "linux") {
    let seccompCount = 0;
    for (const member of members) {
      try {
        const status = readFileSync(`/proc/${member.pid}/status`, "utf8");
        if (/^Seccomp:\s*2\b/m.test(status)) seccompCount += 1;
      } catch (error) {
        debuglog("belljar")(`doctor: skipped /proc/${member.pid}/status: ${String(error)}`);
      }
    }
    return {
      name: "sandbox",
      ok: true,
      detail: `Chrome sandbox active (non-root uid=${uid ?? "?"}, no --no-sandbox, pgrp=${pid} procs=${members.length}, seccomp-filter=${seccompCount})`,
      ms: elapsedMs(t0),
    };
  }
  return {
    name: "sandbox",
    ok: true,
    detail: `Chrome sandbox active (non-root uid=${uid ?? "?"}, no --no-sandbox, pgrp=${pid} procs=${members.length})`,
    ms: elapsedMs(t0),
  };
}

export function classifyChromeBinaryFailure(error: unknown, t0: number): DoctorCheck {
  const msg = error instanceof Error ? error.message : String(error);
  const reason = error instanceof ChromeBinaryProbeError ? error.reason : "chrome_missing";
  const hints: Record<string, string> = {
    chrome_missing: "Install Google Chrome Stable or set BELLJAR_CHROME_PATH=/path/to/google-chrome",
    chrome_version_timeout:
      "Chrome --version hung; check BELLJAR_CHROME_PATH, filesystem mounts, or reinstall Google Chrome",
    chrome_version_failed:
      "Chrome --version crashed; verify shared libraries (e.g. ldd) and executable integrity",
    chrome_corrupt:
      "Chrome binary is corrupt or non-executable; reinstall Google Chrome or fix BELLJAR_CHROME_PATH",
  };
  return {
    name: "chrome_binary",
    ok: false,
    reason,
    detail: msg,
    hint: hints[reason] ?? hints.chrome_missing,
    ms: elapsedMs(t0),
  };
}

export function classifyLaunchFailure(error: unknown, t0: number): DoctorCheck {
  const msg = error instanceof Error ? error.message : String(error);
  if (/running as root without --no-sandbox/i.test(msg)) {
    return {
      name: "sandbox",
      ok: false,
      reason: "running_as_root",
      detail: msg,
      hint: "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
      ms: elapsedMs(t0),
    };
  }
  if (
    /no usable sandbox|failed to move to new namespace|unprivileged user namespaces|suid sandbox/i.test(msg)
  ) {
    return {
      name: "sandbox",
      ok: false,
      reason: "user_namespaces_disabled",
      detail: msg,
      hint: "Enable unprivileged user namespaces (in containers, use a seccomp profile permitting unshare(CLONE_NEWUSER)); never pass --no-sandbox",
      ms: elapsedMs(t0),
    };
  }
  if (/timed out|deadline|timeout/i.test(msg)) {
    return {
      name: "cold_launch",
      ok: false,
      reason: "chrome_launch_timeout",
      detail: msg,
      hint: "Chrome did not reply over stdio pipe fd 3/4 within the doctor timeout; check BELLJAR_CHROME_PATH and host load",
      ms: elapsedMs(t0),
    };
  }
  return {
    name: "cold_launch",
    ok: false,
    reason: "chrome_launch_crashed",
    detail: msg,
    hint: "Ensure Google Chrome can launch with --headless=new and stdio pipe fd 3/4 on this host",
    ms: elapsedMs(t0),
  };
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
      check: {
        name: "process_reap",
        ok: true,
        detail: "0 leaked Chrome processes (whole process group reaped)",
        ms: elapsedMs(t0),
      },
      leakedPids: [],
      leakedMembers: [],
    };
  }

  const zombiesUnderInit = leakedMembers.filter((m) => m.state.startsWith("Z") && m.ppid === 1);
  if (zombiesUnderInit.length > 0) {
    const desc = zombiesUnderInit.map((m) => `${m.pid}(${m.command}:${m.state})`).join(", ");
    return {
      check: {
        name: "process_reap",
        ok: false,
        reason: "missing_init_reaper",
        detail: `Orphaned Chrome child process(es) left as zombies under PID 1: ${desc}`,
        hint: "Run containers with --init (tini) or an init process that reaps orphaned children",
        ms: elapsedMs(t0),
      },
      leakedPids: leakedList,
      leakedMembers,
    };
  }

  const desc =
    leakedMembers.length > 0
      ? leakedMembers.map((m) => `${m.pid}(${m.command}:${m.state},ppid=${m.ppid})`).join(", ")
      : leakedList.join(", ");
  return {
    check: {
      name: "process_reap",
      ok: false,
      reason: "process_group_leaked",
      detail: `Chrome process group still alive after close: ${desc}`,
      hint: "Check OS signal / process group cleanup permissions and container init reaping",
      ms: elapsedMs(t0),
    },
    leakedPids: leakedList,
    leakedMembers,
  };
}
