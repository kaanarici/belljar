// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";

export type VcpuAffinityPhase = "unpinned_burst" | "pinned_steady";

export interface VcpuAffinityRequest {
  readonly vmId: string;
  readonly pid: number;
  readonly phase: VcpuAffinityPhase;
  readonly cpus?: string;
}

export type VcpuAffinityHook = (req: VcpuAffinityRequest) => Promise<void> | void;

export interface VcpuAffinityConfig {
  readonly enabled?: boolean;
  /** CPU list (e.g. "0-7") used during Chrome startup burst; omit to leave unpinned. */
  readonly burstCpus?: string;
  /** CPU list (e.g. "0-1") pinned after BOUND readiness for steady-state isolation. */
  readonly steadyCpus?: string;
  /** Optional custom affinity applicator (overrides Linux taskset when provided). */
  readonly hook?: VcpuAffinityHook;
}

export function createLinuxTasksetAffinityHook(): VcpuAffinityHook {
  return async (req: VcpuAffinityRequest): Promise<void> => {
    const cpus = req.cpus;
    if (process.platform !== "linux" || req.pid <= 0 || !cpus) return;
    await new Promise<void>((resolve) => {
      execFile("taskset", ["-apc", cpus, String(req.pid)], { timeout: 2_000 }, () => {
        // Best-effort: affinity pinning should never break lease readiness if taskset/cpuset is restricted.
        resolve();
      });
    });
  };
}
