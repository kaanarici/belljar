// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type HostAdmissionController,
  narrowEgressPolicy,
  type ReadyResult,
  type SessionSpec,
} from "@belljar/contracts";
import type { QuietCdpClient } from "@belljar/engine";
import type { ActiveSandboxLease, CdpPageInfo, LeaseBinder, LeaseBinderDeps } from "./lease-binding.ts";
import { sha256File } from "./manifest.ts";
import type { MicroVmSlot, SnapshotRestore } from "./microvm.ts";
import {
  type ForkLeaseOptions,
  ForkSecurityError,
  type HibernatedVmSnapshot,
  type HibernateLeaseOptions,
  HibernationError,
  MAX_FORK_COUNT,
  type RestoredPage,
  type ResumeHibernatedLeaseOptions,
  type Settled,
  type SlotOrigin,
  settle,
} from "./provider-types.ts";
import type { HibernatedEntry, HibernationManifest, SnapshotFiles, SnapshotStore } from "./snapshot-store.ts";
import { allocatedBytes } from "./sparse-snapshot.ts";
import { dropGuestPageCache } from "./vsock-protocol.ts";

const DEFAULT_RESUMED_LEASE_MS = 10 * 60_000;
/** `setTimeout` overflows above 2^31-1 ms (~24.8 days) and would delete a hibernated snapshot at once. */
const MAX_HIBERNATION_TTL_MS = 2 ** 31 - 1;
/** Upper bound on the best-effort guest page-cache drop before a hibernation snapshot. */
const GUEST_CACHE_DROP_TIMEOUT_MS = 1_000;

type RestoredOrigin = Extract<SlotOrigin, "live_fork" | "hibernation_resume">;

export interface MemoryForkDeps extends LeaseBinderDeps {
  readonly binder: LeaseBinder;
  readonly admission: HostAdmissionController;
  readonly snapshots: SnapshotStore;
  readonly maxConcurrent: number;
  readonly memSizeMib: number;
  readonly hibernationTtlMs: number;
}

/**
 * Same-principal live memory reuse: forks a running lease into CoW clones, hibernates a lease to an
 * HMAC-authenticated snapshot, and resumes it. Every path fails closed before touching the source.
 */
export class MemoryForker {
  private readonly resuming = new Set<string>();

  constructor(private readonly deps: MemoryForkDeps) {}

  /**
   * Atomically admits `count` fresh leases or none (releasing partial admissions). Live CoW clones are charged
   * at clone weight; hibernation resumes rebuild their memory privately, so they pay full active weight.
   */
  private admitRestoredLeases(count: number, origin: RestoredOrigin, refuse: () => Error): string[] {
    const { admission, custody, maxConcurrent } = this.deps;
    if (custody.activeCount + count > maxConcurrent) throw refuse();
    const leaseIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const leaseId = randomUUID();
      const admitted =
        origin === "live_fork" ? admission.tryAdmitClone(leaseId) : admission.tryAdmitActive(leaseId);
      if (!admitted.admitted) {
        for (const id of leaseIds) admission.releaseSlot(id);
        throw refuse();
      }
      leaseIds.push(leaseId);
    }
    return leaseIds;
  }

  /** Restores one VM from snapshot files into a freshly tracked lease; owns `leaseId`'s admission. */
  private async restoreLease(
    leaseId: string,
    spec: SessionSpec,
    requestId: string,
    origin: RestoredOrigin,
    restore: SnapshotRestore,
  ): Promise<ReadyResult> {
    const { custody, admission, binder } = this.deps;
    const nowMs = Date.now();
    const record: ActiveSandboxLease = {
      ...custody.newRecord(leaseId, spec, requestId, { nowMs, deadlineMs: spec.deadlineMs }),
      activeAdmissionId: leaseId,
    };
    const pending = custody.track(leaseId, record);
    if (!pending.ok) {
      admission.releaseSlot(leaseId);
      throw new Error(`restored lease ${leaseId} was refused: ${pending.reason}`);
    }
    const readyStartPerf = performance.now();
    try {
      const { manifestDigest, verifyMs } = this.deps.verifyCohort(spec.renderProfile);
      record.machine.transition("allocated", pending.generation);
      const booted = await binder.bootFor(leaseId, record, origin, restore);
      return await binder.bindAndIssueReady(pending, record, booted, {
        manifestDigest,
        verifyMs,
        queueMs: 0,
        allocateMs: Math.round(performance.now() - readyStartPerf),
        readyStartPerf,
      });
    } catch (error) {
      await custody.retireFailedReady(
        leaseId,
        record,
        () => record.slot !== undefined || record.unreapedCleanup !== undefined,
      );
      throw error;
    }
  }

  /** The source's live page: the owner control's active tab, or any page if that tab's session is gone. */
  private async captureLivePage(
    record: ActiveSandboxLease,
    cdp: QuietCdpClient,
    firstSessionId: string,
  ): Promise<Omit<RestoredPage, "cdpMessageIdFloor"> | undefined> {
    const owner = record.ownerControl?.isClosed === false ? record.ownerControl : undefined;
    const tabs = owner?.tabSessionIds ?? { active: firstSessionId, all: [] };
    const sessionIds = [...new Set([firstSessionId, ...tabs.all])];
    const opts = { timeoutMs: 5_000 };
    const info = await cdp
      .send<{ targetInfo?: CdpPageInfo }>("Target.getTargetInfo", undefined, {
        ...opts,
        sessionId: tabs.active,
      })
      .catch(() => undefined);
    const targetId =
      info?.targetInfo?.targetId ??
      (await cdp
        .send<{ targetInfos?: CdpPageInfo[] }>("Target.getTargets", undefined, opts)
        .then((r) => r.targetInfos?.find((t) => t.type === "page")?.targetId)
        .catch(() => undefined));
    return targetId ? { sessionId: tabs.active, targetId, sessionIds } : undefined;
  }

  /** Re-checks, after a snapshot `await`, that the source was not revoked, ended, or rebound meanwhile. */
  private sourceStillLive(record: ActiveSandboxLease, slot: MicroVmSlot, generation: number): boolean {
    const state = record.machine.state;
    return (
      !this.deps.isClosing() &&
      !record.endingPromise &&
      record.slot === slot &&
      record.machine.generation === generation &&
      (state === "ready" || state === "leased")
    );
  }

  async fork(leaseId: string, count: number, options: ForkLeaseOptions): Promise<ReadyResult[]> {
    const { binder, custody, snapshots } = this.deps;
    if (this.deps.isClosing()) throw new ForkSecurityError("provider_closed");
    if (this.deps.vms.egressTransport !== "vsock_connect") {
      throw new ForkSecurityError("fork_requires_vsock_connect");
    }
    const record = custody.leases.get(leaseId);
    if (!record) throw new ForkSecurityError("source_not_ready", `unknown lease ${leaseId}`);
    if (options.principalId !== record.spec.principalId) {
      throw new ForkSecurityError("cross_tenant_fork_forbidden");
    }
    if (!Number.isInteger(count) || count < 1 || count > MAX_FORK_COUNT) {
      throw new ForkSecurityError("invalid_fork_count", `count must be 1..${MAX_FORK_COUNT}, got ${count}`);
    }
    const slot = record.slot;
    const state = record.machine.state;
    if (!slot?.sessionId || record.endingPromise || (state !== "ready" && state !== "leased")) {
      throw new ForkSecurityError("source_not_ready", `lease ${leaseId} is ${state}`);
    }
    if (slot.snapshotting) throw new ForkSecurityError("source_busy");
    const deadlineMs = options.deadlineMs ?? record.spec.deadlineMs;
    if (deadlineMs <= Date.now())
      throw new ForkSecurityError("source_not_ready", "fork deadline already expired");
    const egressPolicy = narrowEgressPolicy(record.spec.egressPolicy, options.egressPolicy);
    const generation = record.machine.generation;
    const endedDuringSnapshot = () =>
      new ForkSecurityError("source_not_ready", `lease ${leaseId} ended during the snapshot`);

    slot.snapshotting = true;
    let leaseIds: string[] = [];
    let files: SnapshotFiles | undefined;
    let page: RestoredPage;
    let reattach: Promise<Settled> = Promise.resolve({ ok: true });
    try {
      const live = slot.cdp && (await this.captureLivePage(record, slot.cdp, slot.sessionId));
      if (!live || !slot.cdp) throw new ForkSecurityError("source_not_ready", "source has no live page");
      leaseIds = this.admitRestoredLeases(
        count,
        "live_fork",
        () => new ForkSecurityError("host_capacity_refused"),
      );
      slot.cdpTransport?.suspend();
      page = { ...live, cdpMessageIdFloor: slot.cdp.nextMessageId };
      try {
        files = await snapshots.capture(slot, join(snapshots.forkRoot(), `fork-${randomUUID()}`), false);
      } finally {
        // The source runs again (resumed, or never paused): re-dial its control stream while clones restore.
        reattach = settle(
          binder.reattachSource(leaseId, record, slot).then(() => {
            if (!this.sourceStillLive(record, slot, generation)) throw endedDuringSnapshot();
          }),
        );
      }
      if (!this.sourceStillLive(record, slot, generation)) throw endedDuringSnapshot();
    } catch (error) {
      await reattach;
      slot.snapshotting = false;
      if (files) snapshots.release(files);
      for (const id of leaseIds) this.deps.admission.releaseSlot(id);
      throw error;
    }
    const spec: SessionSpec = { ...record.spec, egressPolicy, deadlineMs };
    const requestId = options.requestId ?? `fork-${leaseId}`;
    const restore: SnapshotRestore = { files, expectState: "RESTORED", page };
    try {
      const [reattached, settled] = await Promise.all([
        reattach.finally(() => {
          slot.snapshotting = false;
        }),
        Promise.allSettled(
          leaseIds.map((id) => this.restoreLease(id, spec, requestId, "live_fork", restore)),
        ),
      ]);
      const clones = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const failure = reattached.ok
        ? settled.find((r): r is PromiseRejectedResult => r.status === "rejected")
        : { reason: reattached.error };
      if (failure) {
        await Promise.allSettled(
          clones.map((c) => custody.end(c.lease.leaseId, c.lease.generation, "engine_crash")),
        );
        throw failure.reason;
      }
      return clones;
    } finally {
      snapshots.release(files);
    }
  }

  async hibernate(leaseId: string, options: HibernateLeaseOptions): Promise<HibernatedVmSnapshot> {
    const { binder, custody, snapshots, memSizeMib } = this.deps;
    if (this.deps.isClosing()) throw new HibernationError("provider_closed");
    if (this.deps.vms.egressTransport !== "vsock_connect") {
      throw new HibernationError("hibernate_requires_vsock_connect");
    }
    const record = custody.leases.get(leaseId);
    if (!record) throw new HibernationError("source_not_ready", `unknown lease ${leaseId}`);
    if (options.principalId !== record.spec.principalId) throw new HibernationError("principal_mismatch");
    const slot = record.slot;
    const state = record.machine.state;
    if (!slot?.sessionId || record.endingPromise || (state !== "ready" && state !== "leased")) {
      throw new HibernationError("source_not_ready", `lease ${leaseId} is ${state}`);
    }
    if (slot.snapshotting) throw new HibernationError("source_busy");

    const generation = record.machine.generation;
    const snapshotId = randomUUID();
    slot.snapshotting = true;
    try {
      const live = slot.cdp && (await this.captureLivePage(record, slot.cdp, slot.sessionId));
      if (!live || !slot.cdp) throw new HibernationError("source_not_ready", "source has no live page");
      slot.cdpTransport?.suspend();
      const page: RestoredPage = { ...live, cdpMessageIdFloor: slot.cdp.nextMessageId };
      // Freed page cache is only zero (and so punchable from mem.bin) when the guest zeroes freed pages.
      if (this.deps.vms.zeroFreedGuestPages) {
        await dropGuestPageCache(slot.vmm.vsockUdsPath, GUEST_CACHE_DROP_TIMEOUT_MS);
      }
      let files: SnapshotFiles;
      try {
        files = await snapshots.capture(slot, join(snapshots.ensureRoot(), `hib-${snapshotId}`), true);
      } catch (error) {
        await binder.reattachSource(leaseId, record, slot).catch(() => {});
        throw error;
      }
      const createdAtMs = Date.now();
      const ttlMs = Math.min(
        MAX_HIBERNATION_TTL_MS,
        Math.max(1, options.ttlMs ?? this.deps.hibernationTtlMs),
      );
      const identity = {
        snapshotId,
        principalId: record.spec.principalId,
        sourceLeaseId: leaseId,
        createdAtMs,
        expiresAtMs: createdAtMs + ttlMs,
        memSizeMib,
      };
      try {
        if (!this.sourceStillLive(record, slot, generation)) {
          throw new HibernationError("source_not_ready", `lease ${leaseId} ended during the snapshot`);
        }
        const manifest: HibernationManifest = {
          version: 1,
          ...identity,
          egressPolicy: record.spec.egressPolicy,
          renderProfile: record.spec.renderProfile,
          engineDigest: record.spec.engineDigest,
          page,
          stateBytes: statSync(files.statePath).size,
          memBytes: statSync(files.memPath).size,
          vmstateSha256: sha256File(files.statePath),
        };
        snapshots.writeManifest(files, manifest);
      } catch (error) {
        snapshots.release(files);
        if (this.sourceStillLive(record, slot, generation)) {
          await slot.fcClient.resumeVm().catch(() => {});
          await binder.reattachSource(leaseId, record, slot).catch(() => {});
        }
        throw error;
      }
      try {
        await custody.end(leaseId, generation, "client_ended");
      } catch (error) {
        snapshots.release(files);
        throw error;
      }
      const snapshot: HibernatedVmSnapshot = {
        ...identity,
        memAllocatedBytes: allocatedBytes(files.memPath),
      };
      snapshots.hibernate(files, snapshot, ttlMs);
      return snapshot;
    } finally {
      slot.snapshotting = false;
    }
  }

  async resume(snapshotId: string, options: ResumeHibernatedLeaseOptions): Promise<ReadyResult> {
    if (this.deps.isClosing()) throw new HibernationError("provider_closed");
    const { snapshots } = this.deps;
    const entry = snapshots.getHibernated(snapshotId);
    if (!entry) throw new HibernationError("snapshot_not_found");
    if (this.resuming.has(snapshotId)) throw new HibernationError("source_busy");
    this.resuming.add(snapshotId);
    try {
      await entry.files.compaction;
      if (snapshots.getHibernated(snapshotId) !== entry) throw new HibernationError("snapshot_not_found");
      return await this.resumeEntry(snapshotId, entry, options);
    } finally {
      this.resuming.delete(snapshotId);
    }
  }

  private async resumeEntry(
    snapshotId: string,
    entry: HibernatedEntry,
    options: ResumeHibernatedLeaseOptions,
  ): Promise<ReadyResult> {
    const { snapshots } = this.deps;
    const integrityFailure = (reason: "snapshot_integrity_failed" | "snapshot_expired", detail?: string) => {
      snapshots.deleteHibernated(snapshotId);
      return new HibernationError(reason, detail);
    };
    const manifest = snapshots.readManifest(entry.files);
    if (!manifest || manifest.snapshotId !== snapshotId) throw integrityFailure("snapshot_integrity_failed");
    if (manifest.principalId !== options.principalId) throw new HibernationError("principal_mismatch");
    if (Date.now() >= manifest.expiresAtMs) throw integrityFailure("snapshot_expired");
    const sizeMatches = (path: string, bytes: number) => existsSync(path) && statSync(path).size === bytes;
    if (
      !sizeMatches(entry.files.statePath, manifest.stateBytes) ||
      !sizeMatches(entry.files.memPath, manifest.memBytes)
    ) {
      throw integrityFailure("snapshot_integrity_failed", "snapshot files are missing or resized");
    }
    if (sha256File(entry.files.statePath) !== manifest.vmstateSha256) {
      throw integrityFailure("snapshot_integrity_failed", "vmstate.bin does not match its manifest");
    }
    const spec: SessionSpec = {
      principalId: manifest.principalId,
      engineDigest: manifest.engineDigest,
      renderProfile: manifest.renderProfile,
      egressPolicy: narrowEgressPolicy(manifest.egressPolicy, options.egressPolicy),
      deadlineMs: options.deadlineMs ?? Date.now() + DEFAULT_RESUMED_LEASE_MS,
    };
    const [leaseId] = this.admitRestoredLeases(
      1,
      "hibernation_resume",
      () => new HibernationError("host_capacity_refused"),
    );
    if (!leaseId) throw new HibernationError("host_capacity_refused");
    const result = await this.restoreLease(
      leaseId,
      spec,
      options.requestId ?? `resume-${snapshotId}`,
      "hibernation_resume",
      { files: entry.files, expectState: "RESTORED", page: manifest.page },
    );
    // The resumed VM holds its own reference, so the files outlive this entry until the VM ends.
    snapshots.deleteHibernated(snapshotId);
    return result;
  }
}
