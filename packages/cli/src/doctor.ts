// SPDX-License-Identifier: Apache-2.0
// `belljar doctor`: tries what Belljar needs from this machine, and says how to fix what does not work.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { ignored, messageOf } from "@belljar/contracts";
import {
  type ChromeBinaryInfo,
  ChromeBinaryProbeError,
  inspectChromeBinary,
  inspectProcessGroup,
  isProcessGroupAlive,
  type ProcessGroupMember,
  signalProcessGroup,
} from "@belljar/engine";

import { type BelljarBrowser, type BrowserSession, createBrowser, EgressRefusedError } from "@belljar/sdk";
import { type Command, EXIT_ERROR, EXIT_OK, flag } from "./command.ts";
import { runtimeDir } from "./local-daemon.ts";
import { until } from "./lock.ts";

const STATE_PROBE_BYTES = 4_096;
/** A slow machine is not a broken one. */
const LAUNCH_LIMIT_MS = 20_000;
/** What a session waits for Chrome, unless it is told otherwise. */
const SESSION_WAIT_MS = 15_000;
const EGRESS_LIMIT_MS = 1_500;
const REAP_LIMIT_MS = 600;
const NO_SANDBOX = /--(?:no-sandbox|disable-(?:setuid|seccomp-filter|namespace)-sandbox)/;

/** What is wrong, and what to do about it. */
class Unhealthy extends Error {
  constructor(
    readonly reason: string,
    detail: string,
    readonly hint: string,
  ) {
    super(detail);
  }
}

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly reason?: string;
  readonly detail: string;
  readonly hint?: string;
  readonly ms: number;
}

const seconds = (ms: number) => `${(ms / 1_000).toFixed(1)} s`;
/** A machine that passes, and on which sessions still will not always open. */
export const slowLaunch = (ms: number): string | undefined =>
  ms <= SESSION_WAIT_MS
    ? undefined
    : `Chrome took ${seconds(ms)} to start, and a session waits ${seconds(SESSION_WAIT_MS)}. Close other programs, or pass slotStartupTimeoutMs to createBrowser()`;

/** `work` says what it found, or throws what is wrong. */
export async function check(name: string, work: () => string | Promise<string>): Promise<DoctorCheck> {
  const from = performance.now();
  const about = () => ({ name, ms: Math.round(performance.now() - from) });
  try {
    const detail = await work();
    return { ok: true, detail, ...about() };
  } catch (error) {
    const { reason = `${name}_failed`, hint } = error as Partial<Unhealthy>;
    return { ok: false, reason, detail: messageOf(error), hint, ...about() };
  }
}

export function tryStateDir(dir: string): string {
  const probe = join(dir, `.doctor-probe-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(probe, Buffer.alloc(STATE_PROBE_BYTES), { mode: 0o600, flush: true });
    rmSync(probe);
    return `${dir} (write/sync/remove ${STATE_PROBE_BYTES}B verified)`;
  } catch (error) {
    const { code = "", message } = error as NodeJS.ErrnoException;
    if (/^(?:EACCES|EROFS|EPERM)$/.test(code))
      throw new Unhealthy(
        "state_dir_read_only",
        `${dir} is not writable (${message})`,
        `Make ${dir} writable or set BELLJAR_RUNTIME_DIR to a writable directory`,
      );
    const isFull = /^(?:ENOSPC|EDQUOT)$/.test(code);
    if (isFull) rmSync(probe, { force: true });
    throw new Unhealthy(
      isFull ? "state_dir_full" : "state_dir_unavailable",
      `${dir} ${isFull ? "has no free space" : "write/sync probe failed"} (${message})`,
      isFull
        ? `Free disk space on ${dir} or set BELLJAR_RUNTIME_DIR to a volume with free space`
        : `Ensure ${dir} is a writable directory or set BELLJAR_RUNTIME_DIR`,
    );
  }
}

const CHROME_HINTS = {
  chrome_missing: "Install Google Chrome Stable or set BELLJAR_CHROME_PATH=/path/to/google-chrome",
  chrome_version_timeout:
    "Chrome --version hung; check BELLJAR_CHROME_PATH, filesystem mounts, or reinstall Google Chrome",
  chrome_version_failed:
    "Chrome --version crashed; verify shared libraries (e.g. ldd) and executable integrity",
  chrome_corrupt:
    "Chrome binary is corrupt or non-executable; reinstall Google Chrome or fix BELLJAR_CHROME_PATH",
};
function tryChromeBinary(): ChromeBinaryInfo {
  try {
    return inspectChromeBinary();
  } catch (error) {
    if (!(error instanceof ChromeBinaryProbeError)) throw error;
    throw new Unhealthy(error.reason, error.message, CHROME_HINTS[error.reason]);
  }
}

/** Belljar never turns Chrome's own sandbox off, so the machine has to allow it. */
export function assertSandboxAllowed(uid = process.getuid?.()): void {
  if (uid === 0)
    throw new Unhealthy(
      "running_as_root",
      "Refusing to launch sandboxed Chrome as root (uid=0)",
      "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
    );
  if (process.platform !== "linux") return;
  for (const name of ["kernel/unprivileged_userns_clone", "user/max_user_namespaces"]) {
    let value = "";
    try {
      value = readFileSync(`/proc/sys/${name}`, "utf8").trim();
    } catch (error) {
      // Not every kernel has it.
      ignored("doctor: sysctl")(error);
    }
    const label = name.replace("/", ".");
    if (value === "0")
      throw new Unhealthy(
        "user_namespaces_disabled",
        `Linux unprivileged user namespaces disabled (${label}=0)`,
        `Enable unprivileged user namespaces (${label}=1 or >0, or use a container seccomp profile permitting unshare(CLONE_NEWUSER)); never use --no-sandbox`,
      );
  }
}

const LAUNCH_FAILURES: readonly (readonly [RegExp, reason: string, hint: string])[] = [
  [
    /running as root without --no-sandbox/i,
    "running_as_root",
    "Run Belljar as a non-root user; Belljar never disables the Chrome sandbox with --no-sandbox",
  ],
  [
    /no usable sandbox|failed to move to new namespace|unprivileged user namespaces|suid sandbox/i,
    "user_namespaces_disabled",
    "Enable unprivileged user namespaces (in containers, use a seccomp profile permitting unshare(CLONE_NEWUSER)); never pass --no-sandbox",
  ],
  [
    /timed out|deadline|timeout/i,
    "chrome_launch_timeout",
    "Chrome did not reply over stdio pipe fd 3/4 within the doctor timeout; check BELLJAR_CHROME_PATH and host load",
  ],
  [
    /^/,
    "chrome_launch_crashed",
    "Ensure Google Chrome can launch with --headless=new and stdio pipe fd 3/4 on this host",
  ],
];
export function launchFailure(error: unknown, afterMs = 0): Unhealthy {
  const message = messageOf(error);
  const [, reason, hint] = LAUNCH_FAILURES.find(([pattern]) => pattern.test(message)) ?? ["", "", ""];
  return new Unhealthy(reason, `${message} (after ${seconds(afterMs)})`, hint);
}

function commandLineOf(pid: number): string {
  try {
    // Small containers have no `ps`.
    if (process.platform === "linux")
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    return execFileSync("ps", ["-ww", "-o", "args=", "-p", `${pid}`], { encoding: "utf8" });
  } catch (error) {
    // It has ended meanwhile.
    ignored("doctor: command line")(error);
    return "";
  }
}
/** Looks at the processes themselves: a wrapper around Chrome may add switches of its own. */
export function inspectSandbox(group: number): string {
  const pids = inspectProcessGroup(group).map(({ pid }) => pid);
  for (const pid of pids) {
    const [found] = NO_SANDBOX.exec(commandLineOf(pid)) ?? [];
    if (found)
      throw new Unhealthy(
        "sandbox_disabled",
        `Chrome pid=${pid} (pgrp=${group}) launched with forbidden sandbox-disabling flag ${found}`,
        "Remove any wrapper or flag that passes --no-sandbox or disables the Chrome sandbox",
      );
  }
  return `Chrome sandbox active (non-root uid=${process.getuid?.()}, no --no-sandbox, pgrp=${group} procs=${pids.length})`;
}

/** A session with no allow-list reaches nothing, not even this machine. */
async function tryDeniedPage(session: BrowserSession): Promise<string> {
  let hits = 0;
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(`origin-reached ${++hits}`),
  });
  const refusal = await session.goto(server.url.href, { timeoutMs: EGRESS_LIMIT_MS }).catch((error) => error);
  if (refusal instanceof EgressRefusedError && !hits)
    return `Refused unallowed origin as expected (${refusal.reason}, originHits=0)`;
  throw new Unhealthy(
    "deny_all_egress_bypassed",
    `Deny-all egress let ${hits} request(s) through, or failed in another way: ${messageOf(refusal)}`,
    "Verify HostEgressBroker refuses navigation when no allow list is passed",
  );
}

/** The point of it all: an allowed page loads, runs its script, and can be read back. */
async function tryAllowedPage(browser: BelljarBrowser): Promise<string> {
  const page = `<!doctype html><title>doctor</title><h1></h1><script>document.querySelector("h1").textContent = "sum " + (40 + 2)</script>`;
  const headers = { "content-type": "text/html" };
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(page, { headers }),
  });
  try {
    await using session = await browser.open({ allow: [server.url.origin] });
    await session.goto(server.url.href, { timeoutMs: LAUNCH_LIMIT_MS });
    const { tree } = await session.snapshot();
    if (tree.includes("sum 42")) return "Loaded an allowed page, ran its script and read it back";
    throw new Error(`the page loaded but read back as ${JSON.stringify(tree)}`);
  } catch (error) {
    throw new Unhealthy(
      "allowed_page_failed",
      `Could not open an allowed page: ${messageOf(error)}`,
      "Chrome starts but cannot browse. Check proxy settings (HTTP_PROXY, NO_PROXY) and local firewall rules",
    );
  }
}

/** Of process groups that should be gone, what still is there after a while. It is killed. */
export async function leftOf(
  groups: readonly number[],
  limitMs = REAP_LIMIT_MS,
): Promise<ProcessGroupMember[]> {
  if (await until(() => !groups.some(isProcessGroupAlive), limitMs)) return [];
  try {
    return groups.flatMap(inspectProcessGroup);
  } finally {
    for (const group of groups) signalProcessGroup(group);
  }
}
export function assertNoneLeft(left: readonly ProcessGroupMember[]): string {
  if (!left.length) return "0 leaked Chrome processes (whole process group reaped)";
  const names = left.map(({ pid, command, state, ppid }) => `${pid}(${command}:${state},ppid=${ppid})`);
  const isUnreaped = left.some(({ state, ppid }) => state.startsWith("Z") && ppid === 1);
  throw isUnreaped
    ? new Unhealthy(
        "missing_init_reaper",
        `Orphaned Chrome child process(es) left as zombies under PID 1: ${names.join(", ")}`,
        "Run containers with --init (tini) or an init process that reaps orphaned children",
      )
    : new Unhealthy(
        "process_group_leaked",
        `Chrome process group still alive after close: ${names.join(", ")}`,
        "Check OS signal / process group cleanup permissions and container init reaping",
      );
}

export const DOCTOR: Command = {
  usage: "doctor [options]",
  summary: "Verify Chrome binary, cold launch, deny-all egress, and zero leaked processes.",
  options: { json: flag("Emit JSON diagnostics") },
  async run() {
    const checks: DoctorCheck[] = [];
    const warnings: string[] = [];
    const stateDir = runtimeDir();
    let chrome: ChromeBinaryInfo | undefined;
    let coldLaunchMs = 0;
    let leakedPids: number[] = [];
    const attempt = async (name: string, work: () => string | Promise<string>) => {
      const result = await check(name, work);
      checks.push(result);
      return result.ok;
    };

    await attempt("state_dir", () => tryStateDir(stateDir));
    const isThere = await attempt("chrome_binary", () => {
      chrome = tryChromeBinary();
      const { executablePath, productName = "Chrome", version, digest } = chrome;
      if (/chromium/i.test(executablePath))
        warnings.push(
          `${executablePath} looks like Chromium, not Google Chrome. Belljar's oracle fidelity results are verified against Google Chrome Stable; install it or set BELLJAR_CHROME_PATH.`,
        );
      return `${executablePath} (${productName} ${version}, ${digest})`;
    });
    // Only a failure is worth a line; what Chrome then really does is checked below.
    const permission = await check("sandbox", () => `${assertSandboxAllowed()}`);
    if (isThere && !permission.ok) checks.push(permission);
    if (isThere && permission.ok) {
      const browser = createBrowser({
        endpoint: "",
        warmPoolSize: 0,
        maxConcurrent: 2,
        slotStartupTimeoutMs: LAUNCH_LIMIT_MS,
      });
      const groups = new Set<number>();
      const note = () => browser.liveTrackedPids.forEach((pid) => void groups.add(pid));
      let session: BrowserSession | undefined;
      await attempt("cold_launch", async () => {
        const from = performance.now();
        try {
          session = await browser.open({ allow: [] });
        } catch (error) {
          throw launchFailure(error, performance.now() - from);
        } finally {
          note();
        }
        coldLaunchMs = Math.max(1, Math.round(performance.now() - from));
        const { bootMode, engineDigest } = session.readiness;
        const slow = slowLaunch(coldLaunchMs);
        if (slow) warnings.push(slow);
        return `Chrome was ready in ${seconds(coldLaunchMs)} (boot=${bootMode}, digest=${engineDigest})`;
      });
      const open = session;
      if (open) {
        await attempt("sandbox", () => inspectSandbox([...groups][0] ?? 0));
        const pages = await Promise.all([
          check("deny_all_egress", () => tryDeniedPage(open)),
          check("allowed_page", () => tryAllowedPage(browser)),
        ]);
        checks.push(...pages);
      }
      note();
      await browser.close().catch(ignored("doctor: close"));
      const left = await leftOf([...groups]);
      leakedPids = left.map(({ pid }) => pid);
      await attempt("process_reap", () => assertNoneLeft(left));
    }

    const ok = checks.every((one) => one.ok);
    const platform = { platform: process.platform, osRelease: release(), arch: process.arch };
    const lines = checks.flatMap(({ ok, name, reason, detail, hint }) => [
      `  [${ok ? "PASS" : "FAIL"}] ${name}${reason ? ` [${reason}]` : ""}: ${detail}`,
      ...(hint ? [`         fix: ${hint}`] : []),
    ]);
    const about = chrome && [
      `Chrome: ${chrome.version} (${chrome.executablePath})`,
      `Digest: ${chrome.digest}`,
    ];
    return {
      payload: {
        ok,
        ...platform,
        stateDir,
        chrome: chrome ?? null,
        coldLaunchMs,
        leakedPids,
        checks,
        warnings,
      },
      text: [
        `Belljar Doctor (${process.platform} ${release()} ${process.arch})`,
        ...(about ?? []),
        ...lines,
        ...warnings.map((warning) => `  [WARN] ${warning}`),
      ].join("\n"),
      exitCode: ok ? EXIT_OK : EXIT_ERROR,
    };
  },
};
