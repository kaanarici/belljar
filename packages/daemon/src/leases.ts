// SPDX-License-Identifier: Apache-2.0
// Every session this daemon runs, from the request that creates it to the confirmed end of its browser.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  type ArtifactStore,
  type AuditLog,
  badRequest,
  canonicalWireJson,
  HttpError,
  inTurn,
  sanitizeRetirementReceipt,
  settlesWithin,
  sha256Hex,
  type Webhooks,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import type { LocalLeaseProvider, QuietBrowserControl, SecretVault } from "@belljar/engine";
import { type EncryptedProfileStore, RuntimeSession, resolveSessionRender } from "@belljar/runtime";
import { auditEgress } from "./audit.ts";
import { type Actor, egressFor } from "./auth.ts";
import { archiveLease, mountWorkspace, stageExtensions } from "./files.ts";
import { type Grant, Grants } from "./grants.ts";
import type { CreateKey, Journal, JournalRecord } from "./journal.ts";
import { type Ending, egressBytes, Lease, type RunningLease } from "./lease.ts";
import { loadProfile } from "./profiles.ts";

const log = debuglog("belljar");
/** How long an ended lease stays in memory; the journal knows it for longer. */
const KEEP_ENDED_MS = 15 * 60_000;
/** A slow artifact store may not keep a browser alive longer than this. */
const ARCHIVE_MS = 10_000;

/** What runs the browsers: local Chrome or Firecracker. */
export interface DaemonBackend {
  readonly provider: Pick<LocalLeaseProvider, "acquire" | "ready" | "openControl" | "end"> & {
    revokeLease(leaseId: string, generation: number): Promise<void> | void;
  };
  status(leaseId: string): Contracts.LeaseStatus | undefined;
  capacity(): Contracts.CapacityV1;
  stopRefill(): void;
  evictRetired?(): number;
  close(): Promise<void>;
  admissionSnapshot?(): Contracts.HostAdmissionSnapshot;
  rotateLeaseProxy?(
    leaseId: string,
    generation: number,
    proxy: Contracts.UpstreamProxyConfig | null,
    options?: {
      closeActiveConnections?: boolean;
      pinnedProxyHosts?: ReadonlyMap<string, { ip: string; family: 4 | 6 }>;
    },
  ): Contracts.RotateProxyReply;
  /** The lease's secrets; only backends that can stop them from leaking have any. */
  getLeaseSecretVault?(leaseId: string): SecretVault | undefined;
}

export interface LeaseManagerOptions {
  readonly nodeId: string;
  readonly bootId: string;
  readonly backend: DaemonBackend;
  readonly journal: Journal;
  readonly audit: AuditLog;
  readonly webhooks: Webhooks;
  readonly artifacts?: ArtifactStore;
  readonly profiles?: EncryptedProfileStore;
  readonly upstreamProxy?: Contracts.UpstreamProxyConfig;
  /** `DELETE` answers once the lease is cut off, and its browser is taken down behind it. */
  readonly asyncReap?: boolean;
}

export interface DrainResult {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly unreapedCount: number;
}

/** `principalId` when a tenant asked for a session that is not theirs, which the audit log should show. */
const notFound = (principalId?: string) =>
  new HttpError(404, "not_found", "lease_not_found", undefined, { retryable: false, principalId });
const lost = () => new HttpError(410, "lease_lost", "owner_boot_lost");
export const staleGeneration = () => new HttpError(409, "stale_generation", "generation_mismatch");

const isConfirmed = (receipt: Contracts.RetirementReceipt) =>
  (receipt.ok as boolean) !== false && !receipt.reaping;

/** A provider's words for "no", as one of the reasons callers know. */
const refusalReason = (raw = "") =>
  /host_memory_ceiling|host_cpu_ceiling|refill_cap_reached|warm_slot_not_found/.exec(raw)?.[0] ??
  (/draining|provider_closed/.test(raw) ? "host_draining" : "max_active_slots_reached");

export class LeaseManager {
  readonly leases = new Map<string, Lease>();
  readonly grants = new Grants((grant) => this.#closeGrant(grant));
  readonly creates = { accepted: 0, replayed: 0, refused: 0, error: 0 };
  readonly refusals = new Map<string, number>();
  nodeState: Contracts.NodeLifecycleState = "healthy";
  readonly #keys = new WeakMap<Lease, CreateKey>();
  readonly #work = new Set<Promise<unknown>>();
  readonly #draining = Promise.withResolvers<void>();
  readonly #sweeps: ReturnType<typeof setInterval>[];
  #drained?: Promise<DrainResult>;
  #isClosed = false;
  #endedEgressBytes = 0;

  constructor(readonly options: LeaseManagerOptions) {
    this.#sweeps = [
      setInterval(() => this.#endWhatIsGone(), 1_000),
      setInterval(() => {
        this.grants.sweep();
        options.backend.evictRetired?.();
        options.journal.sweep().catch((error: unknown) => log(`journal: sweep failed: ${error}`));
      }, 60_000),
    ];
    for (const sweep of this.#sweeps) sweep.unref();
  }

  get active(): Lease[] {
    return [...this.leases.values()].filter((lease) => !lease.retirement);
  }
  /** Creates and ends under way. */
  get outstanding(): number {
    return this.#work.size;
  }
  get egressBytes(): number {
    return this.active.reduce(
      (total, lease) => total + egressBytes(lease.running?.control),
      this.#endedEgressBytes,
    );
  }

  generationOf(lease: Lease): number {
    const known = this.options.backend.status(lease.leaseId)?.generation;
    return known ?? lease.running?.lease.generation ?? lease.acquired.generation;
  }
  vaultOf(lease: Lease): SecretVault | undefined {
    return this.options.backend.getLeaseSecretVault?.(lease.leaseId);
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const done = () => void this.#work.delete(work);
    this.#work.add(work);
    work.then(done, done);
    return work;
  }

  capacity(): Contracts.CapacityV1 & { host?: object } {
    const { backend, nodeId, bootId } = this.options;
    const capacity = backend.capacity();
    const host = backend.admissionSnapshot?.().config;
    const { nodeState, active } = this;
    return {
      ...capacity,
      host: host && {
        memoryMiB: host.hostMemoryMiB,
        physicalCores: host.hostPhysicalCores,
        usableMemoryMiB: Math.floor(host.usableMemoryMiB),
        usableCores: Number(host.usableCores.toFixed(2)),
      },
      nodeId,
      bootId,
      lifecycleState: nodeState,
      outstandingWork: this.outstanding,
      activeSlots: Math.max(capacity.activeSlots, active.length),
      reapingSlots: active.filter((lease) => lease.isOver).length,
      state: nodeState === "healthy" ? capacity.state : nodeState === "draining" ? "draining" : "unhealthy",
    };
  }

  // Creating

  /** The lease an idempotency key stands for, started now or earlier. */
  async create(
    actor: Actor,
    idempotencyKey: string,
    asked: Contracts.CreateLease,
    { waitMs, signal }: { waitMs: number; signal?: AbortSignal },
  ): Promise<{ status: 201 | 202; reply: Contracts.CreateReply }> {
    if (this.#isClosed) throw new HttpError(503, "service_unavailable", "host_closed");
    const key = { principalId: actor.principalId, keyId: actor.keyId, idempotencyKey };
    const bodyHash = sha256Hex(canonicalWireJson(asked));
    const found = await this.#track(
      inTurn(`create ${JSON.stringify(key)}`, async () => {
        const known = await this.options.journal.find(key);
        if (!known) return this.#start(actor, key, bodyHash, asked);
        if (known.bodyHash !== bodyHash)
          throw new HttpError(409, "idempotency_conflict", "create_body_mismatch");
        const { refused, acquired, failureCode = "create_in_progress" } = known;
        if (refused) throw new HttpError(429, "capacity_refused", refused.reason, refused.retryAfterMs);
        if (known.isLost) throw lost();
        if (!acquired) throw new HttpError(503, "service_unavailable", failureCode);
        this.creates.replayed += 1;
        return this.leases.get(acquired.leaseId) ?? { ...known, acquired };
      }),
    );
    const { acquired } = found;
    if (found instanceof Lease) await this.#settled(found, waitMs, signal);
    const status = found instanceof Lease ? this.status(found, actor) : endedStatus(acquired.leaseId, found);
    const reply = { handle: acquired.leaseId, bootId: this.options.bootId, acquired, status };
    return { status: status.ready || !(found instanceof Lease) ? 201 : 202, reply };
  }

  async #settled(lease: Lease, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (waitMs <= 0) return;
    const gone =
      signal && new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    await settlesWithin(
      Promise.race([lease.settled.promise, this.#draining.promise, ...(gone ? [gone] : [])]),
      waitMs,
    );
  }

  #refused(reason: string, retryAfterMs = 1_000): HttpError {
    this.creates.refused += 1;
    this.refusals.set(reason, (this.refusals.get(reason) ?? 0) + 1);
    return new HttpError(429, "capacity_refused", reason, retryAfterMs);
  }

  async #start(actor: Actor, key: CreateKey, bodyHash: string, asked: Contracts.CreateLease): Promise<Lease> {
    const { backend, journal, artifacts, profiles, upstreamProxy, audit, webhooks } = this.options;
    const { principalId } = actor;
    if (this.nodeState !== "healthy") throw this.#refused("host_draining");
    // Everything that can be refused before a browser is asked for, so the same key may be used again.
    const { ttlMs, workspaceId, extensionIds = [], profileId } = asked;
    if (ttlMs > (actor.maxTtlMs ?? WIRE_LIMITS.MAX_TTL_MS)) throw badRequest("ttl_exceeds_policy_ceiling");
    if ((workspaceId || extensionIds.length) && !artifacts) throw badRequest("artifact_store_unavailable");
    const egressPolicy = egressFor(asked.egress ?? {}, actor);
    const { engineDigest, renderModes, isolation } = backend.capacity();
    if (asked.engineDigest && asked.engineDigest !== engineDigest) throw badRequest("engine_digest_mismatch");
    const isMicrovm = isolation === "microvm_single_use";
    if (extensionIds.length && isMicrovm) throw badRequest("extensions_unsupported_on_firecracker");
    const profile = profileId
      ? await loadProfile(profiles, audit, principalId, profileId, asked.profileAllowedOrigins)
      : undefined;
    const render = await resolveSessionRender(asked, {
      defaults: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
      modes: renderModes,
      upstreamProxy,
      ...(isMicrovm ? { platform: "linux", arch: "x64" } : {}),
    });
    if (!renderModes.includes(render.renderProfile.mode)) throw badRequest("render_mode_unsupported");
    const extensions = artifacts ? await stageExtensions(artifacts, principalId, extensionIds) : [];
    const discard = () => {
      for (const extension of extensions) extension.cleanup();
    };
    try {
      await journal.reserve(key, bodyHash);
      const deadlineMs = Date.now() + ttlMs;
      const spec: Contracts.SessionSpec = {
        principalId,
        engineDigest,
        renderProfile: render.renderProfile,
        egressPolicy,
        deadlineMs,
        stagedExtensionDirs: extensions.map(({ dir }) => dir),
      };
      const acquired = await backend.provider
        .acquire(spec, randomUUID(), deadlineMs)
        .catch(async (error: unknown) => {
          // A browser may have started: this is not a refusal, and the key must not start another.
          log(`lease: acquire failed: ${error}`);
          await journal.settle(key, { failureCode: "acquire_uncertain" });
          this.creates.error += 1;
          throw new HttpError(503, "service_unavailable", "acquire_uncertain");
        });
      if (!acquired.ok) {
        const refused = {
          reason: refusalReason(acquired.reason),
          retryAfterMs: Math.max(1_000, acquired.retryAfterMs ?? 0),
        };
        await journal.settle(key, { refused });
        throw this.#refused(refused.reason, refused.retryAfterMs);
      }
      if (this.#isClosed) {
        await backend.provider.end(acquired.leaseId, acquired.generation, "pool_shutdown");
        throw new HttpError(503, "service_unavailable", "host_closed");
      }
      await journal.settle(key, { acquired });
      const lease = new Lease(actor, acquired, asked, render, extensions);
      this.leases.set(lease.leaseId, lease);
      this.#keys.set(lease, key);
      this.creates.accepted += 1;
      const { leaseId, keyId } = lease;
      audit.record({ event: "lease.created", principalId, credentialId: keyId, leaseId, outcome: "ok" });
      webhooks.emit(principalId, "lease.created", leaseId);
      lease.starting = this.#run(lease, profile);
      return lease;
    } catch (error) {
      discard();
      throw error;
    }
  }

  async #run(lease: Lease, profile: Awaited<ReturnType<typeof loadProfile>> | undefined): Promise<void> {
    const { provider } = this.options.backend;
    const { principalId, keyId, leaseId, asked, render } = lease;
    let control: QuietBrowserControl | undefined;
    let runtime: RuntimeSession | undefined;
    const discard = async () => {
      for (const opened of [runtime, control])
        await opened?.close().catch((error: unknown) => log(`lease: close failed: ${error}`));
    };
    try {
      const ready = await provider.ready(lease.acquired);
      if (lease.extensions.length) {
        const meta = { count: lease.extensions.length, extensionIds: asked.extensionIds?.join(",") };
        this.options.audit.record({
          event: "extension.loaded",
          principalId,
          credentialId: keyId,
          leaseId,
          outcome: "ok",
          meta,
        });
      }
      control = await provider.openControl(ready.lease, lease.capability, {
        token: ready.controlToken.token,
        role: "owner",
      });
      runtime = new RuntimeSession(control, {
        humanize: render.humanize,
        secretVault: this.vaultOf(lease),
        principalId,
      });
      await runtime
        .enableDownloads()
        .catch((error: unknown) => log(`lease: downloads not enabled: ${error}`));
      if (profile) await runtime.restoreProfileData(profile.data, profile.metadata.allowedOrigins);
      if (asked.workspaceId && this.options.artifacts)
        await mountWorkspace(this.options.artifacts, principalId, asked.workspaceId, runtime);
      if (lease.isOver) {
        await discard();
        return;
      }
      lease.owner = this.grants.issue({
        leaseId,
        generation: ready.lease.generation,
        principalId,
        scope: "owner_bootstrap",
        capability: lease.capability,
        expiresAtMs: lease.acquired.deadlineMs,
      });
      lease.running = { lease: ready.lease, receipt: ready.receipt, control, runtime };
    } catch (error) {
      log(`lease: ${leaseId} did not start: ${error}`);
      await discard();
      if (lease.isOver) return;
      lease.failureCode = /expired/i.test(String(error)) ? "lease_expired" : "readiness_failed";
      lease.starting = undefined;
      await this.end(lease, "engine_crash").catch((e: unknown) => log(`lease: cleanup failed: ${e}`));
    } finally {
      lease.settled.resolve();
    }
  }

  // Looking

  status(lease: Lease, owner?: Actor): Contracts.LeaseStatus {
    const { running, retirement, session } = lease;
    const backend = this.options.backend.status(lease.leaseId)?.state;
    const isUp = backend === "ready" || backend === "leased";
    const state = retirement
      ? "reaped"
      : lease.isOver
        ? "revoked"
        : running
          ? (backend ?? "ready")
          : isUp
            ? "rebinding"
            : (backend ?? (lease.failureCode ? "reaped" : lease.acquired.state));
    const { controlTokenHash: _hash, ...ready } = running?.lease ?? ({} as Contracts.ReadyLease);
    const isOwner = owner?.keyId === lease.keyId && running && !lease.isOver;
    const grant = isOwner ? this.grants.live(lease.owner?.grantId) : undefined;
    return {
      labels: lease.asked.labels,
      leaseId: lease.leaseId,
      generation: this.generationOf(lease),
      state,
      deadlineMs: lease.acquired.deadlineMs,
      ready:
        running && !lease.isOver
          ? {
              lease: { ...ready, state: state === "leased" ? "leased" : "ready" },
              receipt: running.receipt,
              persona: lease.render.persona,
              humanize: lease.render.humanize,
            }
          : undefined,
      owner: grant && this.grants.toWire(grant),
      attachedCapability: grant && session?.capability,
      retirement,
      failureCode: lease.failureCode ?? (lease.hasFailedToEnd ? "reap_failed" : undefined),
    };
  }

  list(principalId: string): Contracts.LeaseSummaryV1[] {
    return [...this.leases.values()]
      .filter((lease) => lease.principalId === principalId && !lease.isOver && !lease.failureCode)
      .filter((lease) => lease.acquired.deadlineMs > Date.now())
      .map((lease) => ({
        leaseId: lease.leaseId,
        handle: lease.leaseId,
        state: lease.running ? "active" : "starting",
        createdAtMs: lease.acquired.acquiredAtMs,
        expiresAtMs: lease.acquired.deadlineMs,
        labels: { ...lease.asked.labels },
        generation: this.generationOf(lease),
      }));
  }

  /** The caller's lease, or how it ended. Someone else's looks like none at all. */
  async #find(leaseId: string, principalId: string): Promise<Lease | JournalRecord> {
    const lease = this.leases.get(leaseId);
    if (lease?.principalId === principalId) return lease;
    const record = lease ? undefined : await this.options.journal.byLease(leaseId, principalId);
    if (!record) throw notFound(lease && principalId);
    if (!record.retirement) throw lost();
    return record;
  }

  async statusOf(
    leaseId: string,
    who: { principalId: string; owner?: Actor },
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<Contracts.LeaseStatus> {
    const found = await this.#find(leaseId, who.principalId);
    if (!(found instanceof Lease)) return endedStatus(leaseId, found);
    await this.#settled(found, waitMs, signal);
    return this.status(found, who.owner);
  }

  /** The lease a token opens. */
  open(
    token: string | undefined,
    leaseId: string,
    scopes: readonly Contracts.GrantScope[],
    needsFull = false,
  ) {
    const grant = this.grants.verify(token, leaseId, scopes);
    return { grant, ...this.running(leaseId, grant, needsFull) };
  }

  running(leaseId: string, grant: Grant, needsFull = false): RunningLease & { managed: Lease } {
    const who = { retryable: false, principalId: grant.principalId, credentialId: grant.grantId };
    const managed = this.leases.get(leaseId);
    if (!managed) throw notFound();
    if (managed.isOver) throw new HttpError(410, "lease_expired", "lease_ended", undefined, who);
    if (!managed.running) throw new HttpError(409, "lease_not_ready", "lease_still_starting");
    if (needsFull && grant.capability !== "full")
      throw new HttpError(403, "forbidden", "capability_requires_full", undefined, who);
    return { managed, ...managed.running };
  }

  // Ending

  #closeGrant({ leaseId, grantId, scope, ended }: Grant): void {
    const lease = this.leases.get(leaseId);
    if (scope === "live_view") lease?.running?.runtime.writers.revoke(grantId);
    const code = ended === "expired" ? WS_CLOSE_CODES.LEASE_ENDED : WS_CLOSE_CODES.SCOPE_OR_REVOKED;
    void lease?.gateways.get(grantId)?.then(
      (gateway) => gateway.close(code, `grant_${ended}`),
      () => {},
    );
    lease?.gateways.delete(grantId);
  }

  /** Leases whose time is up, or whose browser died on its own. */
  #endWhatIsGone(): void {
    for (const lease of this.leases.values()) {
      if (lease.isOver) continue;
      const known = this.options.backend.status(lease.leaseId);
      const isExpired = Date.now() > lease.acquired.deadlineMs;
      if (!isExpired && known?.state !== "reaped") continue;
      const reason = known?.retirement?.reason ?? (isExpired ? "deadline_expired" : "engine_crash");
      this.end(lease, reason).catch((error: unknown) => log(`lease: ${lease.leaseId} did not end: ${error}`));
    }
  }

  /** Ends a lease, once however often it is asked for. Without `isSync` it answers as soon as it is cut off. */
  async end(
    lease: Lease,
    reason: Contracts.RetirementReason,
    isSync = true,
  ): Promise<Contracts.RetirementReceipt> {
    if (lease.retirement) return { ...lease.retirement, idempotentReplay: true };
    const isReplay = lease.ending !== undefined;
    lease.ending ??= this.#startEnding(lease, reason);
    const { fenced, confirmed } = lease.ending;
    const receipt = await (isSync ? confirmed : Promise.race([fenced, confirmed]));
    return isReplay ? { ...receipt, idempotentReplay: true } : receipt;
  }

  #startEnding(lease: Lease, reason: Contracts.RetirementReason): Ending {
    const { provider } = this.options.backend;
    const { leaseId, running } = lease;
    const generation = this.generationOf(lease);
    lease.hasFailedToEnd = false;
    auditEgress(this.options.audit, lease);
    const isDraining = this.#drained !== undefined;
    const [code, why] = isDraining
      ? ([WS_CLOSE_CODES.SHUTDOWN, "host_draining"] as const)
      : ([WS_CLOSE_CODES.LEASE_ENDED, "lease_ended"] as const);
    for (const gateway of lease.gateways.values())
      void gateway.then(
        (open) => open.close(code, why),
        () => {},
      );
    lease.gateways.clear();
    this.grants.revokeAll(leaseId);
    lease.ops.close();
    const vault = this.vaultOf(lease);
    vault?.seal();
    const fence = async (): Promise<Contracts.RetirementReceipt> => {
      await provider.revokeLease?.(leaseId, generation);
      this.#endedEgressBytes += egressBytes(running?.control);
      lease.running = undefined;
      const now = Date.now();
      return {
        ok: true,
        reaping: true,
        leaseId,
        generation,
        reason,
        outcome: OUTCOMES[reason] ?? "ok",
        revokedAtMs: now,
        reapedAtMs: now,
        idempotentReplay: false,
      };
    };
    const takeDown = async (): Promise<Contracts.RetirementReceipt> => {
      const { artifacts } = this.options;
      if (running && artifacts)
        await settlesWithin(archiveLease(artifacts, lease, running.runtime), ARCHIVE_MS);
      vault?.clear();
      for (const extension of lease.extensions) extension.cleanup();
      await running?.runtime.close().catch((error: unknown) => log(`lease: session close failed: ${error}`));
      const receipt = await provider.end(leaseId, generation, reason);
      if (!isConfirmed(receipt)) throw new Error("the browser did not confirm its end");
      await lease.starting;
      return this.#retire(lease, receipt);
    };
    const fenced = fence();
    const confirmed = this.#track(
      fenced.then(takeDown).catch((error: unknown) => {
        log(`lease: ${leaseId} did not end: ${error}`);
        lease.ending = undefined;
        lease.hasFailedToEnd = true;
        throw new HttpError(503, "service_unavailable", "reap_failed");
      }),
    );
    // Nobody may be waiting for a background end.
    for (const work of [fenced, confirmed]) work.catch(() => {});
    return { fenced, confirmed };
  }

  async #retire(lease: Lease, receipt: Contracts.RetirementReceipt): Promise<Contracts.RetirementReceipt> {
    const { principalId, keyId, leaseId, failureCode, acquired } = lease;
    const { journal, audit, webhooks } = this.options;
    const retirement: Contracts.RetirementReceipt = { ...sanitizeRetirementReceipt(receipt), reaping: false };
    lease.retirement = retirement;
    const isLost = failureCode !== undefined || receipt.reason === "engine_crash";
    const event = isLost ? "lease.lost" : "lease.ended";
    const reason = failureCode ?? receipt.reason;
    audit.record({
      event,
      principalId,
      credentialId: keyId,
      leaseId,
      outcome: isLost ? "error" : "ok",
      reason,
    });
    webhooks.emit(principalId, event, leaseId);
    setTimeout(() => this.leases.delete(leaseId), KEEP_ENDED_MS).unref();
    const key = this.#keys.get(lease);
    if (key) await journal.settle(key, { acquired, retirement, failureCode });
    return retirement;
  }

  /** The process that had the session is gone. Nobody else can say what became of it. */
  async reportLost(leaseId: string, principalId: string): Promise<void> {
    const { journal, audit, webhooks } = this.options;
    if (!(await journal.byLease(leaseId, principalId))?.isLost) return;
    const reason = "owner_boot_lost";
    audit.record({ event: "lease.lost", principalId, leaseId, outcome: "error", reason });
    webhooks.emit(principalId, "lease.lost", leaseId);
  }

  async remove(
    leaseId: string,
    generation: number,
    actor: Actor,
    reason: Contracts.RetirementReason,
    isSync: boolean,
  ): Promise<Contracts.RetirementReceipt> {
    const found = await this.#find(leaseId, actor.principalId);
    const known =
      found.retirement?.generation ?? (found instanceof Lease ? this.generationOf(found) : undefined);
    if (known !== generation) throw staleGeneration();
    if (!(found instanceof Lease))
      return { ...(found.retirement as Contracts.RetirementReceipt), idempotentReplay: true };
    return this.end(found, reason, isSync || !this.options.asyncReap);
  }

  /** Takes no more creates, gives sessions half of `graceMs` to finish, then ends what is left. */
  drain(graceMs = 30_000): Promise<DrainResult> {
    this.#drained ??= this.#drain(Math.max(0, graceMs));
    return this.#drained;
  }

  async #drain(graceMs: number): Promise<DrainResult> {
    this.nodeState = "draining";
    this.options.backend.stopRefill();
    this.#draining.resolve();
    // Even with no grace, taking browsers down gets two seconds.
    const cutoff = Date.now() + (graceMs || 2_000);
    const patience = Date.now() + graceMs / 2;
    const inTime = (work: Promise<unknown>) => settlesWithin(work, cutoff - Date.now());
    const areCreatesDone = await inTime(Promise.allSettled([...this.#work]));
    while (this.active.some((lease) => !lease.isOver) && Date.now() < patience) await delay(25);
    const areEnded = await inTime(
      Promise.allSettled(this.active.map((lease) => this.end(lease, "pool_shutdown"))),
    );
    const isBackendClosed = await inTime(this.options.backend.close());
    this.#isClosed = true;
    for (const sweep of this.#sweeps) clearInterval(sweep);
    this.nodeState = "shutting_down";
    const unreapedCount = this.active.length;
    const timedOut = !(areCreatesDone && areEnded && isBackendClosed);
    return { ok: !timedOut && unreapedCount === 0, timedOut, unreapedCount };
  }
}

const OUTCOMES: Partial<Record<Contracts.RetirementReason, Contracts.TerminalOutcome>> = {
  deadline_expired: "lease_expired",
  egress_violation: "egress_refused",
};

const endedStatus = (
  leaseId: string,
  { retirement, acquired, failureCode }: JournalRecord,
): Contracts.LeaseStatus => ({
  leaseId,
  generation: retirement?.generation ?? acquired?.generation ?? 0,
  state: "reaped",
  deadlineMs: acquired?.deadlineMs ?? 0,
  retirement,
  failureCode,
});
