// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { IncompleteCloseError } from "@belljar/contracts";
import type { RegisterLeaseSecretRequest } from "@belljar/contracts/secrets";
import { type BrowserSlot, BrowserSlots, type LocalLeaseProviderOptions } from "./browser-slots.ts";
import type { ChromeBinaryInfo } from "./chrome-binary.ts";
import type { PinnedProxyHostMap } from "./egress/proxy-config.ts";
import { composeSecretVaults, type SecretVaultLike } from "./egress.ts";
import { assertExtensionDirCount } from "./extensions.ts";
import { capacityFromAdmission, refuseAcquire, singleFlightTeardown } from "./lease-capacity.ts";
import { LeaseCustody } from "./lease-custody.ts";
import * as LeaseSecrets from "./lease-secrets.ts";
import { type ActiveLeaseRecord, bindSlot } from "./slot-binding.ts";
import { destroyIdleSlots } from "./slot-teardown.ts";
import * as TargetPolicy from "./target-policy.ts";

export class LocalLeaseProvider implements Contracts.LeaseProvider {
  private readonly slots: BrowserSlots;
  readonly engineSlotInfo: BrowserSlots["engineSlotInfo"];
  private readonly custody: LeaseCustody<ActiveLeaseRecord>;

  private readonly warmSlots: BrowserSlot[] = [];
  private readonly inFlightWarmups = new Set<Promise<void>>();
  private closing = false;
  readonly #shutdown: { destroyPromise?: Promise<void> } = {};
  private readonly sigintHandler?: () => void;
  private readonly sigtermHandler?: () => void;

  constructor(options: LocalLeaseProviderOptions = {}) {
    this.slots = new BrowserSlots(options, this.warmSlots, this.inFlightWarmups, () => this.closing);
    this.engineSlotInfo = this.slots.engineSlotInfo;
    this.custody = new LeaseCustody<ActiveLeaseRecord>(
      {
        fence: (record, leaseId, reason) => this.fenceSlot(record, leaseId, reason),
        release: (record, reason) => this.retireSlot(record, reason),
      },
      options.controlTokenTtlMs,
    );
    if (options.handleSignals === true) {
      const makeSignalHandler = (signal: "SIGINT" | "SIGTERM") => () => {
        if (this.sigintHandler) process.off("SIGINT", this.sigintHandler);
        if (this.sigtermHandler) process.off("SIGTERM", this.sigtermHandler);
        void this.close().finally(() => {
          try {
            process.kill(process.pid, signal);
          } catch {
            // ignore
          }
        });
      };
      this.sigintHandler = makeSignalHandler("SIGINT");
      this.sigtermHandler = makeSignalHandler("SIGTERM");
      process.once("SIGINT", this.sigintHandler);
      process.once("SIGTERM", this.sigtermHandler);
    }
  }

  warmup(profile?: Contracts.RenderProfile, count?: number, spkiPins?: readonly string[]) {
    return this.slots.warmup(profile, count, spkiPins);
  }
  get engineInfo(): ChromeBinaryInfo {
    return this.slots.binaryInfo;
  }
  get warmCount(): number {
    return this.warmSlots.length;
  }
  get liveTrackedPids(): number[] {
    return [...this.slots.trackedPids];
  }

  getAdmissionSnapshot(): Contracts.HostAdmissionSnapshot {
    return this.slots.admission.getAdmissionSnapshot();
  }

  stopRefill(): void {
    this.slots.refillDisabled = true;
  }

  getLeaseStatus(leaseId: string): Contracts.LeaseStatus | undefined {
    return this.custody.getLeaseStatus(leaseId);
  }

  evictRetiredLeases(olderThanMs?: number, maxRetained?: number): number {
    return this.custody.evictRetiredLeases(olderThanMs, maxRetained);
  }

  getCapacity(
    nodeId: string,
    bootId: string,
    state: "accepting" | "draining" | "unhealthy" = this.closing || this.slots.refillDisabled
      ? "draining"
      : "accepting",
  ): Contracts.CapacityV1 {
    return capacityFromAdmission(this.slots.admission.getAdmissionSnapshot(), {
      nodeId,
      bootId,
      state,
      engineDigest: this.slots.binaryInfo.digest,
      engine: this.slots.engineSlotInfo,
      isolation: "process_single_use",
      renderModes:
        this.slots.displayMode === "xvfb"
          ? ["xvfb"]
          : this.slots.displayMode === "headless"
            ? ["headless-new"]
            : ["headless-new", "headed", "xvfb"],
      warmSlots: this.warmSlots.length,
      maxConcurrent: this.slots.maxConcurrent,
    });
  }

  async acquire(
    spec: Contracts.SessionSpec,
    requestId: string,
    deadlineMs: number,
  ): Promise<Contracts.AcquireResult> {
    const window = this.custody.window(spec, requestId, deadlineMs, {
      closed: this.closing,
      maxConcurrent: this.slots.maxConcurrent,
    });
    if (!window.ok) return window.refusal;
    assertExtensionDirCount(spec.stagedExtensionDirs ?? []);

    const leaseId = randomUUID();
    const effectiveSpkiPins = spec.egressPolicy.spkiPins ?? this.slots.defaultSpkiPins;
    const renderKey = this.slots.renderKeyFor(spec.renderProfile, effectiveSpkiPins);
    const candidate = this.slots.availableSlot(spec, renderKey);
    const admission = candidate
      ? this.slots.admission.promoteWarmToActive(candidate.slot.admissionSlotId, leaseId)
      : this.slots.admission.tryAdmitActive(leaseId);
    if (!admission.admitted) {
      return refuseAcquire(requestId, admission.reason ?? "host_capacity_refused", 250);
    }
    if (candidate) {
      candidate.claim();
      candidate.slot.admissionSlotId = leaseId;
    }

    return this.custody.track(leaseId, {
      ...this.custody.newRecord(leaseId, spec, requestId, window),
      activeAdmissionId: leaseId,
      ...(candidate ? { preclaimedSlot: candidate.slot, preclaimedBootMode: candidate.bootMode } : {}),
    });
  }

  async ready(lease: Contracts.PendingLease): Promise<Contracts.ReadyResult> {
    const record = this.custody.require(lease.leaseId);

    const readyStartPerf = performance.now();
    const queueMs = Math.max(0, Math.round(Date.now() - lease.acquiredAtMs));

    record.machine.transition("allocated", lease.generation);

    const allocStart = performance.now();
    const effectiveSpkiPins = record.spec.egressPolicy.spkiPins ?? this.slots.defaultSpkiPins;
    const renderKey = this.slots.renderKeyFor(record.spec.renderProfile, effectiveSpkiPins);
    let slot: BrowserSlot | undefined;
    let bootMode: Contracts.BootMode = "cold_spawn";
    let isolationClass: Contracts.IsolationClass = "process_single_use";

    try {
      if (record.preclaimedSlot && !record.preclaimedSlot.cdp.isClosed) {
        slot = record.preclaimedSlot;
        record.slot = slot;
        record.preclaimedSlot = undefined;
        bootMode = record.preclaimedBootMode ?? "warm_pool";
        record.preclaimedBootMode = undefined;
        isolationClass =
          bootMode === "same_principal_reuse" ? "context_same_principal" : "process_single_use";
      } else if (record.preclaimedSlot) {
        const staleSlot = record.preclaimedSlot;
        record.slot = staleSlot;
        record.preclaimedSlot = undefined;
        record.preclaimedBootMode = undefined;
        await this.slots.destroySlot(staleSlot);
        if (record.slot === staleSlot) {
          record.slot = undefined;
        }
      }

      if (!slot) {
        const candidate = this.slots.availableSlot(record.spec, renderKey);
        if (candidate) {
          candidate.claim();
          slot = candidate.slot;
          this.slots.admission.releaseSlot(slot.admissionSlotId);
          slot.admissionSlotId = lease.leaseId;
          record.slot = slot;
          bootMode = candidate.bootMode;
          isolationClass =
            bootMode === "same_principal_reuse" ? "context_same_principal" : "process_single_use";
        } else {
          const abortController = new AbortController();
          record.slotAbortController = abortController;
          const createPromise = this.slots.createSlot(record.spec.renderProfile, {
            deadlineMs: Math.min(record.spec.deadlineMs, Date.now() + this.slots.slotStartupTimeoutMs),
            signal: abortController.signal,
            admissionSlotId: lease.leaseId,
            spkiPins: effectiveSpkiPins,
            enableExtensions: (record.spec.stagedExtensionDirs?.length ?? 0) > 0,
            onUnreaped: (cleanup) => {
              record.unreapedCleanup = cleanup;
            },
          });
          record.pendingCreateSlot = createPromise.then(
            (created) => {
              if (!record.slot) {
                record.slot = created;
              }
            },
            () => {},
          );
          let created: BrowserSlot;
          try {
            created = await createPromise;
          } finally {
            record.slotAbortController = undefined;
            record.pendingCreateSlot = undefined;
          }
          if (!record.slot) record.slot = created;
          if (record.endingPromise || record.machine.state !== "allocated" || this.closing) {
            throw new Error(`Lease ${lease.leaseId} ended concurrently during slot allocation`);
          }
          slot = created;
          bootMode = "cold_spawn";
          isolationClass = "process_single_use";
        }
      }

      slot.ownerPrincipalId = record.spec.principalId;
      // An extension-loaded Chrome process is never handed to another lease.
      slot.reusable = Boolean(record.spec.reusePrincipalSlot) && !record.spec.stagedExtensionDirs?.length;
      record.slot = slot;
      const allocateMs = Math.round(performance.now() - allocStart);

      // Generation-fenced rebind gate: advances generation before binding egress authority!
      const { generation, rebindMs, contextMs } = await bindSlot(
        lease,
        record,
        slot,
        bootMode,
        this.slots.slotStartupTimeoutMs,
      );

      if (record.endingPromise || record.machine.state !== "rebinding" || this.closing) {
        throw new Error(`Lease ${lease.leaseId} ended concurrently during readiness setup`);
      }

      const now = Date.now();
      const totalReadyMs = Math.round(performance.now() - readyStartPerf);
      const receipt: Contracts.ReadinessReceipt = {
        leaseId: lease.leaseId,
        generation,
        bootMode,
        isolationClass,
        engineVersion: slot.browserVersion,
        engineDigest: this.slots.binaryInfo.digest,
        reboundAtMs: now,
        phases: {
          queueMs,
          allocateMs,
          rebindMs,
          contextMs,
          totalReadyMs,
        },
      };
      const result = this.custody.issueReady(lease, record, generation, now, receipt);
      this.slots.scheduleReplenish(record.spec.renderProfile, effectiveSpkiPins);
      return result;
    } catch (error) {
      if (slot && !record.slot) {
        record.slot = slot;
      }
      await this.custody.retireFailedReady(
        lease.leaseId,
        record,
        () =>
          record.slot !== undefined ||
          record.preclaimedSlot !== undefined ||
          record.unreapedCleanup !== undefined,
      );
      throw error;
    }
  }

  issueControlToken(
    leaseId: string,
    generation: number,
    options: Contracts.IssueControlTokenOptions,
  ): Contracts.ScopedControlToken {
    return this.custody.issueControlToken(leaseId, generation, options);
  }

  extendForReview(leaseId: string, generation: number, untilMs: number, maxTtlMs?: number): number {
    return this.custody.extendForReview(leaseId, generation, untilMs, maxTtlMs);
  }
  endsAt(leaseId: string) {
    return this.custody.endsAt(leaseId);
  }

  revokeControlToken(leaseId: string, tokenIdOrHash: string): boolean {
    return this.custody.revokeControlToken(leaseId, tokenIdOrHash);
  }

  openControl(
    lease: Contracts.ReadyLease,
    capability: Contracts.ControlCapability,
    options: Contracts.ControlAttachOptions = {},
  ): Promise<Contracts.BrowserControl> {
    return this.custody.attachControl(lease, capability, options, (record) => {
      if (!record.slot || !record.sessionId) {
        throw new Error(`Lease ${lease.leaseId} has no attached browser slot`);
      }
      const provider = this.slots.secretVault;
      const vault =
        record.secretVault && provider
          ? composeSecretVaults(provider, record.secretVault)
          : (record.secretVault ?? provider);
      return {
        cdp: record.slot.cdp,
        sessionId: record.sessionId,
        preEnabled: record.preEnabled,
        initialMainFrameId: record.initialMainFrameId,
        broker: record.slot.broker,
        userAgent: record.identity?.userAgent ?? record.slot.rawUserAgent,
        renderProfile: record.spec.renderProfile,
        ...(record.identity ? { identity: record.identity } : {}),
        ...(record.spec.stagedExtensionDirs?.length ? { hasExtensions: true } : {}),
        ...((options.role ?? "owner") === "owner" && record.extensionBootstrap
          ? { takePreAttachedExtensionTargets: record.extensionBootstrap.takeCustody }
          : {}),
        ...(vault ? { secretVault: vault } : {}),
        ...(this.slots.onExfilAttempt ? { onExfilAttempt: this.slots.onExfilAttempt } : {}),
      };
    });
  }

  revokeLease(leaseId: string, generation: number): void {
    const record = this.custody.revoke(leaseId, generation);
    if (!record) return;
    record.secretVault?.clear();
    record.slotAbortController?.abort(new Error(`Lease ${leaseId} revoked`));
    record.slotAbortController = undefined;
    const slot = record.slot ?? record.preclaimedSlot;
    if (slot) {
      slot.broker.revoke();
      slot.cdp.close();
    }
  }

  /**
   * Switches a live lease's upstream exit (or to direct with `null`) without revoking the lease; by default
   * open connections close so Chrome reconnects through the new exit. Replies never carry the proxy URL.
   */
  rotateLeaseProxy(
    leaseId: string,
    generation: number,
    nextProxy: Contracts.UpstreamProxyConfig | null,
    options: { closeActiveConnections?: boolean; pinnedProxyHosts?: PinnedProxyHostMap } = {},
  ): Contracts.RotateProxyReply {
    const { slot } = LeaseSecrets.liveLeaseRecord(this.custody, leaseId, generation);
    if (!slot) throw new Error(`Lease ${leaseId} has no browser slot, cannot rotate proxy`);
    return slot.broker.rotateProxy(nextProxy, options);
  }

  /** The lease's vault layered over the provider vault, for the runtime that fills secrets. */
  readonly getLeaseSecretVault = (leaseId: string): SecretVaultLike | undefined =>
    LeaseSecrets.getLeaseSecretVault(this.custody, leaseId, this.slots.secretVault);
  readonly registerLeaseSecret = (
    leaseId: string,
    generation: number,
    request: RegisterLeaseSecretRequest,
    principalId?: string,
  ) => LeaseSecrets.registerLeaseSecret(this.custody, leaseId, generation, request, principalId);
  readonly registerLeaseSecretWithRestore = (
    leaseId: string,
    generation: number,
    request: RegisterLeaseSecretRequest,
    principalId?: string,
  ) => LeaseSecrets.registerLeaseSecretWithRestore(this.custody, leaseId, generation, request, principalId);
  readonly listLeaseSecrets = (leaseId: string, generation: number) =>
    LeaseSecrets.listLeaseSecrets(this.custody, leaseId, generation);
  readonly deleteLeaseSecret = (leaseId: string, generation: number, name: string) =>
    LeaseSecrets.deleteLeaseSecret(this.custody, leaseId, generation, name);
  readonly sealLeaseSecrets = (leaseId: string) => LeaseSecrets.sealLeaseSecrets(this.custody, leaseId);
  readonly clearLeaseSecrets = (leaseId: string) => LeaseSecrets.clearLeaseSecrets(this.custody, leaseId);

  end(
    leaseId: string,
    generation: number,
    reason: Contracts.RetirementReason,
  ): Promise<Contracts.RetirementReceipt> {
    return this.custody.end(leaseId, generation, reason);
  }

  private async fenceSlot(
    record: ActiveLeaseRecord,
    leaseId: string,
    reason: Contracts.RetirementReason,
  ): Promise<void> {
    record.extensionBootstrap?.dispose();
    record.slotAbortController?.abort(new Error(`Lease ${leaseId} ended (${reason})`));
    record.slotAbortController = undefined;
    if (record.pendingCreateSlot) {
      await record.pendingCreateSlot;
      record.pendingCreateSlot = undefined;
    }
  }

  private async retireSlot(
    record: ActiveLeaseRecord,
    reason: Contracts.RetirementReason,
  ): Promise<number | undefined> {
    record.secretVault?.clear();
    let reapedPid: number | undefined;
    const slot = record.slot ?? record.preclaimedSlot;
    let retainedAsWarm = false;

    if (slot) {
      slot.broker.revoke();
      const canRetainForSamePrincipal =
        !this.closing &&
        slot.reusable &&
        reason !== "engine_crash" &&
        reason !== "egress_violation" &&
        reason !== "pool_shutdown" &&
        !slot.cdp.isClosed &&
        slot.ownerPrincipalId === record.spec.principalId &&
        !this.slots.principalReusableSlots.has(record.spec.principalId);

      if (canRetainForSamePrincipal && record.browserContextId) {
        const demoted = this.slots.admission.demoteActiveToWarm(record.activeAdmissionId, slot.id);
        if (demoted.admitted && demoted.slotId) {
          record.activeAdmissionId = demoted.slotId;
          slot.admissionSlotId = demoted.slotId;
          try {
            await slot.cdp.send("Target.disposeBrowserContext", {
              browserContextId: record.browserContextId,
            });
            // What a session set on the browser itself must not reach the next one.
            await slot.cdp.send("Fetch.disable");
            await slot.cdp.send("Target.setAutoAttach", TargetPolicy.NO_AUTO_ATTACH);
            this.slots.principalReusableSlots.set(record.spec.principalId, slot);
            retainedAsWarm = true;
          } catch {
            reapedPid = await this.slots.destroySlot(slot);
          }
        } else {
          reapedPid = await this.slots.destroySlot(slot);
        }
      } else {
        reapedPid = await this.slots.destroySlot(slot);
      }

      // Clear slot references ONLY after destroySlot or warm retention succeeds so retries keep custody.
      record.slot = undefined;
      record.preclaimedSlot = undefined;
      record.preclaimedBootMode = undefined;
    } else if (record.unreapedCleanup) {
      reapedPid = await this.slots.destroyUnreapedChrome(record.unreapedCleanup);
      record.unreapedCleanup = undefined;
    }

    if (!retainedAsWarm) {
      this.slots.admission.releaseSlot(record.activeAdmissionId);
    }
    return reapedPid;
  }

  close(): Promise<void> {
    return singleFlightTeardown(this.#shutdown, () => {
      this.closing = true;
      this.slots.refillDisabled = true;
      return this.performClose();
    });
  }

  private async performClose(): Promise<void> {
    this.slots.shutdownAbortController.abort(new Error("LocalLeaseProvider closed"));
    if (this.sigintHandler) process.off("SIGINT", this.sigintHandler);
    if (this.sigtermHandler) process.off("SIGTERM", this.sigtermHandler);

    await Promise.allSettled([...this.inFlightWarmups]);

    const errors: unknown[] = [];
    const cleanupTasks = this.custody.endAll("pool_shutdown", errors);
    cleanupTasks.push(...destroyIdleSlots(this.slots, this.warmSlots, errors));

    await Promise.all(cleanupTasks);

    if (errors.length > 0) {
      throw new IncompleteCloseError("LocalLeaseProvider", errors);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
