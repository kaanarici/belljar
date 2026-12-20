// SPDX-License-Identifier: Apache-2.0
// Host truth recorded with every run. Missing data is labeled "unknown"/"unavailable", never blank.
import { existsSync, readFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";

export const UNAVAILABLE = "unavailable" as const;
export const UNKNOWN = "unknown" as const;

export interface HostFingerprint {
  platform: NodeJS.Platform;
  arch: string;
  kernel: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryMiB: number;
  governor: string;
  smt: string;
  thp: string;
  ksm: string;
  virtualization: string;
  isNestedVirt: boolean | typeof UNKNOWN;
  bunVersion: string;
  commitSha: string;
  chromeDigest: string;
  capturedAtIso: string;
  errors: string[];
}

export interface HostFingerprintOptions {
  commitSha?: string;
  chromeDigest?: string;
  /** Repository used for `git rev-parse HEAD` when `commitSha` is not supplied. */
  cwd?: string;
  platform?: NodeJS.Platform;
  sysRoot?: string;
  procRoot?: string;
  devRoot?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readTrimmed(path: string, errors: string[]): string {
  if (!existsSync(path)) return UNAVAILABLE;
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    errors.push(`read ${path}: ${errorText(error)}`);
    return UNAVAILABLE;
  }
}

function run(cmd: string[], errors: string[], cwd?: string): { code: number; out: string } | null {
  try {
    const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, out: result.stdout.toString().trim() };
  } catch (error) {
    errors.push(`${cmd[0]}: ${errorText(error)}`);
    return null;
  }
}

/** Selected value of a sysfs choice file such as `always [madvise] never`. */
export function parseBracketChoice(text: string): string {
  return /\[([^\]]+)\]/.exec(text)?.[1] ?? (text === "" ? UNKNOWN : text);
}

export function parseKsmRun(text: string): string {
  const modes: Record<string, string> = { "0": "off", "1": "on", "2": "unmerge" };
  return modes[text] ?? text;
}

export function parseSmtActive(text: string): string {
  if (text === "1") return "on";
  if (text === "0") return "off";
  return text;
}

function linuxVirtualization(procRoot: string, errors: string[]): string {
  const detected = run(["systemd-detect-virt"], errors);
  if (detected !== null && detected.out !== "") return detected.out;
  const cpuinfo = readTrimmed(join(procRoot, "cpuinfo"), errors);
  if (cpuinfo === UNAVAILABLE) return UNKNOWN;
  return /^flags\s*:.*\bhypervisor\b/m.test(cpuinfo) ? "vm" : "none";
}

function darwinVirtualization(errors: string[]): string {
  const result = run(["sysctl", "-n", "kern.hv_vmm_present"], errors);
  if (result === null || result.code !== 0) return UNKNOWN;
  return result.out === "1" ? "vm" : "none";
}

function commitShaFor(options: HostFingerprintOptions, errors: string[]): string {
  if (options.commitSha !== undefined) return options.commitSha;
  const result = run(["git", "rev-parse", "HEAD"], errors, options.cwd);
  if (result === null || result.code !== 0 || !/^[0-9a-f]{40,64}$/.test(result.out)) {
    if (result !== null) errors.push(`git rev-parse HEAD exited ${result.code}`);
    return UNAVAILABLE;
  }
  return result.out;
}

export function captureHostFingerprint(options: HostFingerprintOptions = {}): HostFingerprint {
  const errors: string[] = [];
  const platform = options.platform ?? process.platform;
  const sys = options.sysRoot ?? "/sys";
  const proc = options.procRoot ?? "/proc";
  const linux = platform === "linux";
  const cpuList = cpus();
  const sysValue = (rel: string, parse: (text: string) => string): string => {
    if (!linux) return UNAVAILABLE;
    const text = readTrimmed(join(sys, rel), errors);
    return text === UNAVAILABLE ? UNAVAILABLE : parse(text);
  };
  let virtualization: string = UNKNOWN;
  if (linux) virtualization = linuxVirtualization(proc, errors);
  else if (platform === "darwin") virtualization = darwinVirtualization(errors);
  let isNestedVirt: boolean | typeof UNKNOWN = UNKNOWN;
  if (virtualization === "none") isNestedVirt = false;
  else if (linux && virtualization !== UNKNOWN) {
    isNestedVirt = existsSync(join(options.devRoot ?? "/dev", "kvm"));
  }
  return {
    platform,
    arch: process.arch,
    kernel: release() || UNKNOWN,
    cpuModel: cpuList[0]?.model.trim() || UNKNOWN,
    cpuCores: cpuList.length,
    totalMemoryMiB: Math.round(totalmem() / (1024 * 1024)),
    governor: sysValue("devices/system/cpu/cpu0/cpufreq/scaling_governor", (t) => t),
    smt: sysValue("devices/system/cpu/smt/active", parseSmtActive),
    thp: sysValue("kernel/mm/transparent_hugepage/enabled", parseBracketChoice),
    ksm: sysValue("kernel/mm/ksm/run", parseKsmRun),
    virtualization,
    isNestedVirt,
    bunVersion: Bun.version,
    commitSha: commitShaFor(options, errors),
    chromeDigest: options.chromeDigest ?? UNAVAILABLE,
    capturedAtIso: new Date().toISOString(),
    errors,
  };
}
