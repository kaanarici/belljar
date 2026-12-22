// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { debuglog } from "node:util";
import {
  type ArtifactStore,
  AUDIT_TABLES,
  AuditLog,
  closeDb,
  type Db,
  GraduatedReads,
  HostAdmissionController,
  type HostAdmissionOptions,
  openDb,
  parsePemCertificates,
  READ_TABLES,
  SqlReads,
  WEBHOOK_TABLES,
  Webhooks,
} from "@belljar/contracts";
import { LocalLeaseProvider, type LocalLeaseProviderOptions } from "@belljar/engine";
import { sweepOrphanedSessionDirsOnce } from "@belljar/engine/internal";
import { EncryptedProfileStore } from "@belljar/runtime";
import { FirecrackerLeaseProvider, type FirecrackerLeaseProviderOptions } from "@belljar/sandbox";
import type { DaemonCredentials } from "./auth.ts";
import { type DaemonServer, type HttpOptions, serveDaemon } from "./http.ts";
import { JOURNAL_TABLES, Journal } from "./journal.ts";
import { type DaemonBackend, LeaseManager } from "./leases.ts";
import { hostSize } from "./options.ts";
import { artifactProfiles } from "./profiles.ts";

const log = (error: unknown) => debuglog("belljar")("daemon: %s", String(error));

export interface DaemonOptions
  extends DaemonCredentials,
    Pick<
      HttpOptions,
      | "hostname"
      | "port"
      | "unix"
      | "publicOrigin"
      | "idleShutdownMs"
      | "onIdleShutdown"
      | "owners"
      | "allowLoopbackProxy"
      | "allowRemoteProxyDns"
      | "allowLoopbackFetch"
      | "allowLoopbackGraduatedReads"
      | "caBundlePem"
    > {
  readonly nodeId?: string;
  /** What runs the browsers. Default: local Chrome. */
  readonly backend?: DaemonBackend;
  readonly local?: LocalLeaseProviderOptions;
  readonly firecracker?: FirecrackerLeaseProviderOptions;
  readonly admission?: HostAdmissionOptions;
  /** SQLite files; in memory when left out. */
  readonly journalDb?: string;
  readonly auditDb?: string;
  readonly controlDb?: string;
  readonly artifacts?: ArtifactStore;
  /** 32 bytes. Seals webhook secrets, and lets tenants save profiles. */
  readonly encryptionKey?: Uint8Array;
  readonly allowLoopbackWebhooks?: boolean;
  readonly webhookTimeoutMs?: number;
  readonly asyncReap?: boolean;
}

const asBackend = (
  provider: LocalLeaseProvider | FirecrackerLeaseProvider,
  nodeId: string,
  bootId: string,
): DaemonBackend => ({
  provider,
  status: (leaseId) => provider.getLeaseStatus(leaseId),
  capacity: () => provider.getCapacity(nodeId, bootId),
  admissionSnapshot: () => provider.getAdmissionSnapshot(),
  stopRefill: () => provider.stopRefill(),
  evictRetired: () => provider.evictRetiredLeases(),
  close: () => provider.close(),
  ...(provider instanceof LocalLeaseProvider
    ? {
        rotateLeaseProxy: provider.rotateLeaseProxy.bind(provider),
        getLeaseSecretVault: provider.getLeaseSecretVault.bind(provider),
      }
    : {}),
});

const admissionFor = (...options: (HostAdmissionOptions | HostAdmissionController | undefined)[]) =>
  options.find((given) => given instanceof HostAdmissionController) ?? Object.assign(hostSize(), ...options);

/** Never falls back to plain processes: whoever asked for virtual machines counts on them. */
function firecrackerProvider(options: FirecrackerLeaseProviderOptions, admission?: HostAdmissionOptions) {
  if (!options.spawnVmm) {
    if (process.platform !== "linux" || process.arch !== "x64")
      throw new Error(
        `Firecracker backend requires Linux x86_64 with /dev/kvm (current: ${process.platform} ${process.arch})`,
      );
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  }
  const warm = Math.max(0, options.warmVmPoolSize ?? (options.bootStrategy === "warm_vm_pool" ? 2 : 0));
  const provider = new FirecrackerLeaseProvider({
    autoRefill: warm > 0,
    ...options,
    admission: admissionFor(admission, options.admission),
  });
  provider.verifyCohort();
  const ahead =
    warm > 0 ? provider.warmup(warm) : options.prewarmPageCache && provider.ensurePageCachePrewarmed();
  if (ahead) ahead.catch(log);
  return provider;
}

function localProvider({ local = {}, admission, caBundlePem }: DaemonOptions) {
  const { warmPoolSize = 0 } = local;
  const refills = warmPoolSize > 2 ? { maxConcurrentRefills: warmPoolSize } : {};
  return new LocalLeaseProvider({
    caBundlePem,
    ...local,
    admission: admissionFor(refills, admission, local.admission),
    handleSignals: false,
  });
}

/** `ready` settles once the databases are open; until then only what needs none of them is answered. */
export function startDaemon(options: DaemonOptions): DaemonServer & { readonly ready: Promise<void> } {
  sweepOrphanedSessionDirsOnce();
  const {
    nodeId = `node-${randomUUID().slice(0, 8)}`,
    firecracker,
    local,
    artifacts,
    encryptionKey,
  } = options;
  const bootId = `boot-${randomUUID().slice(0, 12)}`;
  if (options.caBundlePem) parsePemCertificates(options.caBundlePem);
  const backend =
    options.backend ??
    asBackend(
      firecracker ? firecrackerProvider(firecracker, options.admission) : localProvider(options),
      nodeId,
      bootId,
    );

  const databases: Promise<Db>[] = [];
  const open = (location = ":memory:", tables: readonly string[] = []) => {
    const db = openDb(location, tables);
    // Whoever needs it is told; a daemon nobody asks anything of must not die of it.
    db.catch(log);
    databases.push(db);
    return db;
  };
  const audit = new AuditLog(open(options.auditDb, AUDIT_TABLES), nodeId);
  const control = open(options.controlDb, [...WEBHOOK_TABLES, ...READ_TABLES]);
  const webhooks = new Webhooks(control, {
    allowLoopback: options.allowLoopbackWebhooks,
    timeoutMs: options.webhookTimeoutMs,
    encryptionKey,
    audit,
  });
  const storage = artifacts && artifactProfiles(artifacts);
  const profiles = encryptionKey && new EncryptedProfileStore({ masterKey: encryptionKey, storage });
  const upstreamProxy = (firecracker ?? local)?.upstreamProxy;
  const manager = new LeaseManager({
    nodeId,
    bootId,
    backend,
    journal: new Journal(open(options.journalDb, JOURNAL_TABLES), bootId),
    audit,
    webhooks,
    artifacts,
    profiles,
    upstreamProxy,
    asyncReap: options.asyncReap,
  });
  const server = serveDaemon({
    ...options,
    credentials: options,
    manager,
    audit,
    reads: new GraduatedReads(new SqlReads(control)),
    profiles,
    upstreamProxy,
    fallbackUpstreamProxies: local?.fallbackUpstreamProxies,
    async onClosed() {
      await webhooks.close();
      await audit.flush();
      for (const db of databases) await db.then(closeDb).catch(log);
    },
  });
  return { ...server, ready: Promise.all(databases).then(() => {}) };
}
