// SPDX-License-Identifier: Apache-2.0
/**
 * Architecture-independent comparison suite contract.
 *
 * Any browser architecture (single-process, daemon, distributed fleet, VM-per-session,
 * Rust/Go/Bun/Node) plugs into the suite by implementing `ArchAdapter`.
 * Zero imports from `@belljar/*` are permitted anywhere outside `adapters/`.
 */

export type BootMode = "warm" | "cold" | "unknown";

export type ProcessRole = "control_plane" | "host" | "browser";

export interface SessionCreateOptions {
  /** Local fixture origins the browser must be allowed to reach. */
  readonly allowOrigins: readonly string[];
  /** Optional idempotency key for retry/dedup testing. */
  readonly idempotencyKey?: string;
  /** Desired session TTL in ms. */
  readonly ttlMs?: number;
  /** Optional profile ID to restore on session start. */
  readonly profileId?: string;
  /** Allowed origins for profile restore. */
  readonly profileAllowedOrigins?: readonly string[];
}

export interface UploadedFileReceipt {
  readonly path: string;
  readonly bytes: number;
  readonly sha256?: string;
}

export interface DownloadEntry {
  readonly filename: string;
  readonly bytes: number;
}

export interface SessionHandle {
  readonly id: string;
  readonly cdpUrl: string;
  readonly cdpHeaders?: Readonly<Record<string, string>>;
  readonly bootMode: BootMode;
  /** Optional OS PID of the browser process owning this session. */
  readonly browserPid?: number;
  /** Optional OS PID of the host process owning this session. */
  readonly hostPid?: number;
  /** Optional node/host identifier for failover verification. */
  readonly hostId?: string;
  /** Refresh CDP URL/headers (for reconnect after control-plane restart or token rotation). */
  refreshCdp?(): Promise<{ cdpUrl: string; cdpHeaders?: Readonly<Record<string, string>> }>;
  /** Upload a file into the session's isolated file area, returning a path usable with DOM.setFileInputFiles. */
  uploadFile?(filename: string, content: Uint8Array): Promise<UploadedFileReceipt>;
  /** List downloads captured inside this session. */
  listDownloads?(): Promise<readonly DownloadEntry[]>;
  /** Fetch a downloaded file's bytes. */
  fetchDownload?(filename: string): Promise<Uint8Array>;
  /** Save cookies/storage for the given origins under a profileId. */
  saveProfile?(profileId: string, allowedOrigins: readonly string[]): Promise<{ version?: number }>;
  /** Terminate the session cleanly. */
  close(): Promise<void>;
}

export interface OwnedProcess {
  readonly role: ProcessRole;
  readonly pid: number;
  readonly label?: string;
}

export interface WireCounters {
  readonly controlPlaneToHostTxBytes: number;
  readonly controlPlaneToHostRxBytes: number;
  readonly httpApiTxBytes: number;
  readonly httpApiRxBytes: number;
}

export interface FaultHooks {
  /** SIGKILL the Chrome browser process backing a session. */
  killChrome?(session: SessionHandle): Promise<{ killedPids: number[]; detail?: string }>;
  /** SIGKILL a host/worker process serving the given session. */
  killHostProcess?(session: SessionHandle): Promise<{
    killedPid: number;
    hostId?: string;
    restart?: () => Promise<void>;
  }>;
  /** Restart the control-plane/router process mid-session while keeping host(s) alive. */
  restartControlPlane?(): Promise<{ downtimeMs: number; detail?: string }>;
  /** Toggle control-plane DB unavailability. */
  setDbUnavailable?(unavailable: boolean): Promise<{ mechanism: string }>;
  /** Inject or clear a real disk-full condition for session/file/profile writes. */
  setDiskFull?(enabled: boolean): Promise<{
    supported: boolean;
    mechanism: string;
    reason?: string;
    targetDir?: string;
  }>;
  /** Apply or clear clock skew (seconds) between host and control plane. */
  setClockSkew?(offsetSec: number): Promise<{
    supported: boolean;
    mechanism: string;
    reason?: string;
  }>;
  /** Partition or heal network between control plane and the host serving a session. */
  setNetworkPartition?(
    hostId: string | undefined,
    mode: "pass" | "blackhole" | "reset",
  ): Promise<{ mechanism: string; hostId: string }>;
}

export interface AdapterStartConfig {
  readonly allowOrigins: readonly string[];
  readonly warmPoolSize: number;
  readonly maxConcurrent: number;
  readonly hostCount?: number;
  readonly tempHomeDir: string;
  readonly workDir: string;
  readonly clockSkewSec?: number;
}

export interface ArchAdapter {
  readonly name: string;
  readonly description: string;
  start(config: AdapterStartConfig): Promise<void>;
  reconfigure?(config: Partial<AdapterStartConfig>): Promise<void>;
  createSession(options: SessionCreateOptions): Promise<SessionHandle>;
  healthCheck(): Promise<{ ok: boolean; status: number; detail?: string }>;
  listProcesses(): Promise<readonly OwnedProcess[]>;
  getWireCounters?(): WireCounters;
  readonly faults?: FaultHooks;
  stop(): Promise<void>;
}

export interface LatencySummary {
  readonly n: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly p999Ms: number;
  readonly maxMs: number;
  /** True when n >= 100 so p99 is distinct from max. */
  readonly p99Reliable: boolean;
  /** True when n >= 1000 so p99.9 is distinct from max. */
  readonly p999Reliable: boolean;
}

export interface ResourceSnapshot {
  readonly totalRssBytes: number;
  readonly byRoleRssBytes: Readonly<Record<ProcessRole, number>>;
  readonly processCount: number;
  readonly cpuUserMs: number;
  readonly cpuSysMs: number;
  readonly childCpuMs: number;
  readonly driverHeapUsedBytes: number;
  readonly driverHeapSizeBytes: number;
  readonly driverObjectCount: number;
}

export interface ScenarioMetrics {
  readonly latency?: LatencySummary;
  readonly subLatencies?: Readonly<Record<string, LatencySummary>>;
  readonly throughput?: {
    readonly value: number;
    readonly unit: string;
  };
  readonly rssPerSessionMiB?: number;
  readonly peakRssMiB?: number;
  readonly rssDeltaMiB?: number;
  readonly cpuMs?: {
    readonly driverUserMs: number;
    readonly driverSysMs: number;
    readonly childCpuMs: number;
    readonly msPerOp?: number;
  };
  readonly allocations?: {
    readonly heapDeltaBytes: number;
    readonly objectDelta: number;
    readonly bytesPerOp?: number;
  };
  readonly syscalls?: {
    readonly available: boolean;
    readonly count?: number;
    readonly reason?: string;
  };
  readonly wireBytes?: {
    readonly cdpTxBytes: number;
    readonly cdpRxBytes: number;
    readonly controlToHostTxBytes: number;
    readonly controlToHostRxBytes: number;
    readonly httpApiTxBytes: number;
    readonly httpApiRxBytes: number;
    readonly totalBytes: number;
    readonly bytesPerOp?: number;
  };
  readonly recoveryMs?: number;
  readonly detectionMs?: number;
  readonly effects?: {
    readonly expected: number;
    readonly observed: number;
    readonly lost: number;
    readonly duplicated: number;
  };
}

export type ScenarioStatus = "pass" | "fail" | "not_runnable";

export interface ScenarioResult {
  readonly id: string;
  readonly category: "workload" | "failure";
  readonly title: string;
  readonly status: ScenarioStatus;
  readonly durationMs: number;
  readonly n: number;
  readonly summary: string;
  readonly reason?: string;
  readonly metrics: ScenarioMetrics;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MachineInfo {
  readonly hostname: string;
  readonly platform: string;
  readonly release: string;
  readonly arch: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly totalMemGiB: number;
  readonly bunVersion: string;
  readonly chromeVersion: string;
  readonly gitCommit: string;
  readonly gitBranch: string;
  readonly loadAvgStart: readonly number[];
  readonly loadAvgEnd?: readonly number[];
  readonly syscallsAvailable: boolean;
  readonly syscallsNote: string;
}

export interface SuiteReport {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totalDurationMs: number;
  readonly scale: "fast" | "standard";
  readonly adapter: {
    readonly name: string;
    readonly description: string;
  };
  readonly machine: MachineInfo;
  readonly leakedPids: readonly number[];
  readonly scenarios: readonly ScenarioResult[];
}
