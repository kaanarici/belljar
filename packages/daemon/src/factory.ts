// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { debuglog } from "node:util";
import {
  type AccessAuditLog,
  type ArtifactStore,
  HostAdmissionController,
  type HostAdmissionOptions,
  type RenderProfile,
  type WebhookOptions,
} from "@belljar/contracts";
import type { AuditService } from "@belljar/contracts/audit";
import type { ControlStore } from "@belljar/contracts/control-store";
import { parsePemCertificates } from "@belljar/contracts/proxy";
import type { EngineSlotConfig } from "@belljar/contracts/stealth";
import {
  LocalLeaseProvider,
  type LocalLeaseProviderOptions,
  sweepStaleExtensionDirs,
  type UpstreamProxyPool,
} from "@belljar/engine";
import { sweepOrphanedSessionDirsOnce } from "@belljar/engine/internal";
import { type EncryptedProfileStore, sweepStaleRecordingDirs } from "@belljar/runtime";
import { FirecrackerLeaseProvider, type FirecrackerLeaseProviderOptions } from "@belljar/sandbox";
import type { DaemonApiKeyConfig } from "./actor-policy.ts";
import { wireDaemonAudit } from "./audit-wiring.ts";
import { DaemonAuthStore, type RouterServiceTokenConfig } from "./auth.ts";
import type { DaemonGraduatedReadStore } from "./graduated-reads.ts";
import { createDaemonHttpServer } from "./http.ts";
import type { DaemonHttpServer } from "./http-request.ts";
import { DaemonJournal } from "./journal.ts";
import { type DaemonHostBackend, DaemonLeaseManager } from "./leases.ts";

export type DaemonBackendKind = "local" | "firecracker";

export interface CreateDaemonOptions extends WebhookOptions {
  nodeId?: string;
  bootId?: string;
  hostname?: string;
  port?: number;
  publicOrigin?: string;
  backend?: DaemonBackendKind;
  localProviderOptions?: LocalLeaseProviderOptions;
  /** Custom/patched Chromium for the local backend; advertised as `CapacityV1.engine`. */
  engineSlot?: EngineSlotConfig;
  firecrackerProviderOptions?: FirecrackerLeaseProviderOptions;
  customBackend?: DaemonHostBackend;
  apiKeys: readonly DaemonApiKeyConfig[];
  routerServiceTokens?: readonly (string | RouterServiceTokenConfig)[];
  capacityReaderKeys?: readonly string[];
  adminTokens?: readonly string[];
  journalDbPath?: string;
  defaultRenderProfile?: RenderProfile;
  drainGraceMs?: number;
  idleShutdownMs?: number;
  onIdleShutdown?: () => void;
  asyncReap?: boolean;
  maxConcurrentReaps?: number;
  maxReapQueueDepth?: number;
  /** Overrides host admission sizing; unset fields fall back to env, then the real host (`os.totalmem()`, `os.availableParallelism()`). */
  admission?: HostAdmissionOptions;
  /** Enables `profileId` on create and `POST /v1/leases/:id/profile/save`, bound to each lease's principal. */
  profileStore?: EncryptedProfileStore;
  /** Archives downloads at lease close and serves `/v1/workspaces` and `CreateLease.workspaceId`. */
  artifactStore?: ArtifactStore;
  handleSignals?: boolean;
  onSignalExit?: () => void;
  /** I06 access-denial logger; when omitted, denials are bridged into the node's `AuditService`. */
  auditLog?: AccessAuditLog;
  /**
   * The node's audit log (`GET /v1/audit`, lifecycle events, SIEM). Flushed but not closed by `close()`.
   * When omitted an in-memory one is created (with `artifactStore` for export) and closed with the server.
   */
  auditService?: AuditService;
  /**
   * Durable webhooks, delivery queue and DLQ, and graduated-read plans (hits, quarantine). The caller owns
   * it: `close()` stops using it but never closes it.
   */
  controlStore?: ControlStore;
  /** Pre-lease graduated-read store; one is created when omitted. */
  graduatedReads?: DaemonGraduatedReadStore;
  /** Lets graduated-read plans name loopback origins. Default false (403 `loopback_origin_forbidden`). */
  allowLoopbackGraduatedReads?: boolean;
  /** Lets `POST /v1/fetch` name loopback origins. Default false (403 `loopback_origin_forbidden`). */
  allowLoopbackFetch?: boolean;
  /** Exits for `POST /v1/leases/:id/proxy` with `poolNext: true`. */
  proxyPool?: UpstreamProxyPool;
  /** Lets an explicit proxy rotation name a loopback proxy host. Default false (403 `proxy_host_forbidden`). */
  allowLoopbackProxy?: boolean;
  /** Lets explicit proxy rotations enable remote DNS (`socks5h:` / `allowUpstreamHostnameResolution`). Default false. */
  allowRemoteProxyDns?: boolean;
  /** Corporate roots trusted by local leases and `POST /v1/fetch`; invalid PEM refuses to start. */
  caBundlePem?: string | readonly string[];
  /** Session owner and agent front wiring; see owner-process.ts and agent-front.ts. */
  unix?: string;
  closeAfterResponse?: boolean;
  isBusy?: () => boolean;
  refuseCreates?: boolean;
  onLeaseAdmitted?: (leaseId: string) => void;
}

const MIB = 1024 * 1024;

function positiveEnvNumber(raw: string | undefined): number | undefined {
  const value = Number(raw?.trim());
  return raw?.trim() && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Host sizing for admission: explicit options win, then `BELLJAR_DAEMON_HOST_MEMORY_MIB` /
 * `BELLJAR_DAEMON_HOST_CORES`, then the real host. Never a fictional 64 GiB default.
 */
export function resolveHostAdmission(
  explicit: HostAdmissionOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostAdmissionOptions & { hostMemoryMiB: number; hostPhysicalCores: number } {
  return {
    ...explicit,
    hostMemoryMiB:
      explicit.hostMemoryMiB ??
      positiveEnvNumber(env.BELLJAR_DAEMON_HOST_MEMORY_MIB) ??
      Math.floor(totalmem() / MIB),
    hostPhysicalCores:
      explicit.hostPhysicalCores ??
      positiveEnvNumber(env.BELLJAR_DAEMON_HOST_CORES) ??
      Math.max(1, availableParallelism()),
  };
}

/** Adapts either engine provider to the daemon's backend view. */
function hostBackend(
  provider: LocalLeaseProvider | FirecrackerLeaseProvider,
  nodeId: string,
  bootId: string,
): DaemonHostBackend {
  return {
    provider,
    status: (leaseId) => provider.getLeaseStatus(leaseId),
    capacity: () => provider.getCapacity(nodeId, bootId),
    admissionSnapshot: () => provider.getAdmissionSnapshot(),
    stopRefill: () => provider.stopRefill(),
    evictRetired: (olderThanMs, maxRetained) => provider.evictRetiredLeases(olderThanMs, maxRetained),
    close: () => provider.close(),
    ...(provider instanceof LocalLeaseProvider
      ? {
          rotateLeaseProxy: provider.rotateLeaseProxy.bind(provider),
          leaseSecrets: {
            getVault: (leaseId) => provider.getLeaseSecretVault(leaseId),
            register: (leaseId, generation, request, principalId) =>
              provider.registerLeaseSecret(leaseId, generation, request, principalId),
            registerWithRestore: (leaseId, generation, request, principalId) =>
              provider.registerLeaseSecretWithRestore(leaseId, generation, request, principalId),
            list: (leaseId, generation) => provider.listLeaseSecrets(leaseId, generation),
            delete: (leaseId, generation, name) => provider.deleteLeaseSecret(leaseId, generation, name),
            seal: (leaseId) => provider.sealLeaseSecrets(leaseId),
            clear: (leaseId) => provider.clearLeaseSecrets(leaseId),
          },
        }
      : {}),
  };
}

export function createLocalHostBackend(
  nodeId: string,
  bootId: string,
  options: LocalLeaseProviderOptions = {},
): DaemonHostBackend {
  const provider = new LocalLeaseProvider({
    ...options,
    handleSignals: false,
  });
  return hostBackend(provider, nodeId, bootId);
}

export function createFirecrackerHostBackend(
  nodeId: string,
  bootId: string,
  options: FirecrackerLeaseProviderOptions,
): DaemonHostBackend {
  if (!options.spawnVmm) {
    if (process.platform !== "linux" || process.arch !== "x64") {
      throw new Error(
        `Firecracker backend requires Linux x86_64 with /dev/kvm (current: ${process.platform} ${process.arch}); refusing fallback to local process backend`,
      );
    }
    try {
      accessSync("/dev/kvm", fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      throw new Error(
        "Firecracker backend requires accessible /dev/kvm (read/write); refusing fallback to local process backend",
      );
    }
  }
  const effectiveBootStrategy = options.bootStrategy ?? "cold_vm";
  const effectiveWarmPoolSize = Math.max(
    0,
    options.warmVmPoolSize ?? (effectiveBootStrategy === "warm_vm_pool" ? 2 : 0),
  );
  const provider = new FirecrackerLeaseProvider({
    ...options,
    autoRefill: options.autoRefill ?? (effectiveBootStrategy !== "cold_vm" && effectiveWarmPoolSize > 0),
  });
  provider.verifyCohort();

  if (effectiveWarmPoolSize > 0) {
    void provider.warmup(effectiveWarmPoolSize).catch(() => {});
  } else if (options.prewarmPageCache) {
    void provider.ensurePageCachePrewarmed().catch(() => {});
  }

  return hostBackend(provider, nodeId, bootId);
}

export function startDaemon(options: CreateDaemonOptions): DaemonHttpServer {
  sweepStaleRecordingDirs();
  sweepOrphanedSessionDirsOnce();
  sweepStaleExtensionDirs();
  const nodeId = options.nodeId ?? `node-${randomUUID().slice(0, 8)}`;
  const bootId = options.bootId ?? `boot-${randomUUID().slice(0, 12)}`;
  const backendKind = options.backend ?? "local";
  const { caBundlePem } = options;
  if (caBundlePem !== undefined) parsePemCertificates(caBundlePem);

  let backend: DaemonHostBackend;
  if (options.customBackend) {
    backend = options.customBackend;
  } else if (backendKind === "firecracker") {
    const fc = options.firecrackerProviderOptions;
    if (!fc) {
      throw new Error("firecracker backend requires firecrackerProviderOptions");
    }
    backend = createFirecrackerHostBackend(nodeId, bootId, {
      ...fc,
      admission:
        fc.admission instanceof HostAdmissionController
          ? fc.admission
          : resolveHostAdmission({ ...options.admission, ...fc.admission }),
    });
  } else {
    const local = {
      ...(caBundlePem ? { caBundlePem } : {}),
      ...(options.engineSlot ? { engineSlot: options.engineSlot } : {}),
      ...options.localProviderOptions,
    };
    const warmPoolSize = local.warmPoolSize ?? 0;
    backend = createLocalHostBackend(nodeId, bootId, {
      ...local,
      admission:
        local.admission instanceof HostAdmissionController
          ? local.admission
          : resolveHostAdmission({
              ...(warmPoolSize > 2 ? { maxConcurrentRefills: warmPoolSize } : {}),
              ...options.admission,
              ...local.admission,
            }),
    });
  }

  const auth = new DaemonAuthStore({
    apiKeys: options.apiKeys,
    ...(options.routerServiceTokens ? { routerServiceTokens: options.routerServiceTokens } : {}),
    ...(options.capacityReaderKeys ? { capacityReaderKeys: options.capacityReaderKeys } : {}),
    ...(options.adminTokens ? { adminTokens: options.adminTokens } : {}),
  });
  const journal = new DaemonJournal({
    bootId,
    ...(options.journalDbPath ? { dbPath: options.journalDbPath } : {}),
  });
  const audit = wireDaemonAudit({
    nodeId,
    ...(options.auditService ? { service: options.auditService } : {}),
    ...(options.auditLog ? { auditLog: options.auditLog } : {}),
    ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
  });
  const defaultUpstreamProxy =
    backendKind === "firecracker"
      ? options.firecrackerProviderOptions?.upstreamProxy
      : options.localProviderOptions?.upstreamProxy;
  const defaultFallbackUpstreamProxies =
    backendKind === "firecracker" ? undefined : options.localProviderOptions?.fallbackUpstreamProxies;
  const manager = new DaemonLeaseManager({
    nodeId,
    bootId,
    backend,
    auth,
    journal,
    allowLoopbackWebhooks: options.allowLoopbackWebhooks,
    webhookTimeoutMs: options.webhookTimeoutMs,
    ...(options.controlStore ? { controlStore: options.controlStore } : {}),
    ...(options.claimOwner ? { claimOwner: options.claimOwner } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.retryBackoffMs !== undefined ? { retryBackoffMs: options.retryBackoffMs } : {}),
    ...(options.dlqPollIntervalMs !== undefined ? { dlqPollIntervalMs: options.dlqPollIntervalMs } : {}),
    ...(options.defaultRenderProfile ? { defaultRenderProfile: options.defaultRenderProfile } : {}),
    ...(defaultUpstreamProxy ? { defaultUpstreamProxy } : {}),
    ...(defaultFallbackUpstreamProxies?.length ? { defaultFallbackUpstreamProxies } : {}),
    ...(options.drainGraceMs !== undefined ? { drainGraceMs: options.drainGraceMs } : {}),
    ...(options.asyncReap !== undefined ? { asyncReap: options.asyncReap } : {}),
    ...(options.maxConcurrentReaps !== undefined ? { maxConcurrentReaps: options.maxConcurrentReaps } : {}),
    ...(options.maxReapQueueDepth !== undefined ? { maxReapQueueDepth: options.maxReapQueueDepth } : {}),
    ...(options.profileStore ? { profileStore: options.profileStore } : {}),
    ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
    ...(options.onLeaseAdmitted ? { onLeaseAdmitted: options.onLeaseAdmitted } : {}),
    ...(options.onMutation ? { onMutation: options.onMutation } : {}),
    ...(options.proxyPool ? { proxyPool: options.proxyPool } : {}),
    ...(options.allowLoopbackProxy ? { allowLoopbackProxy: true } : {}),
    ...(options.allowRemoteProxyDns ? { allowRemoteProxyDns: true } : {}),
    ...(caBundlePem ? { caBundlePem } : {}),
    audit: audit.audit,
  });
  // Registry routes and `emit()` read the store directly; hydration only resumes due deliveries early.
  if (options.controlStore)
    void manager.webhooks
      .hydrate()
      .catch((error: unknown) => debuglog("belljar")("webhooks: hydrate failed: %s", String(error)));

  const server = createDaemonHttpServer({
    ...(options.hostname ? { hostname: options.hostname } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.publicOrigin ? { publicOrigin: options.publicOrigin } : {}),
    manager,
    auth,
    auditLog: audit.auditLog,
    auditService: audit.audit.service,
    audit,
    ...(options.idleShutdownMs !== undefined ? { idleShutdownMs: options.idleShutdownMs } : {}),
    ...(options.onIdleShutdown ? { onIdleShutdown: options.onIdleShutdown } : {}),
    ...(options.graduatedReads ? { graduatedReads: options.graduatedReads } : {}),
    ...(options.controlStore ? { controlStore: options.controlStore } : {}),
    ...(options.profileStore ? { profileStore: options.profileStore } : {}),
    allowLoopbackGraduatedReads: options.allowLoopbackGraduatedReads === true,
    allowLoopbackFetch: options.allowLoopbackFetch === true,
    ...(options.unix ? { unix: options.unix } : {}),
    ...(options.closeAfterResponse ? { closeAfterResponse: true } : {}),
    ...(options.isBusy ? { isBusy: options.isBusy } : {}),
    ...(options.refuseCreates ? { refuseCreates: true } : {}),
  });

  if (options.handleSignals) {
    const onSig = () => {
      void server.drain(options.drainGraceMs ?? 30_000).then(
        (result) => {
          if (options.onSignalExit) {
            options.onSignalExit();
          } else {
            process.exit(result.ok ? 0 : 1);
          }
        },
        () => {
          if (options.onSignalExit) {
            options.onSignalExit();
          } else {
            process.exit(1);
          }
        },
      );
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
  }

  return server;
}
