// SPDX-License-Identifier: Apache-2.0
// Every session this daemon runs, from the request that creates it to the confirmed end of its browser.
import { setTimeout as delay } from "node:timers/promises";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import {
  type ArtifactStore,
  type AuditLog,
  type AuditRecord,
  badRequest,
  canonicalWireJson,
  clockSays,
  HttpError,
  inTurn,
  LeaseExpiredError,
  LeaseRefusedError,
  sanitizeRetirementReceipt,
  settlesWithin,
  sha256Hex,
  tooLong,
  type Webhooks,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import type { BrowserLease, LeaseSpec, StoredSecret } from "@belljar/engine";
import type { Kind, LeaseProvider, Machine } from "@belljar/engine/internal";
import { type EncryptedProfileStore, RuntimeSession, resolveSessionRender } from "@belljar/runtime";
import { NetnsPolicyIncompatibleError } from "@belljar/sandbox";
import { auditEgress, registered } from "./audit.ts";
import { type Actor, egressFor } from "./auth.ts";
import { archiveLease, mountWorkspace, stageExtensions } from "./files.ts";
import { type Grant, Grants } from "./grants.ts";
import type { CreateKey, Journal, JournalRecord } from "./journal.ts";
import { type Ending, egressBytes, Lease, type RunningLease } from "./lease.ts";
import { loadProfile } from "./profiles.ts";

const log = debuglog("belljar");
/** How long an ended lease stays in memory, with all its browser saw. The journal knows how it ended for longer. */
const KEEP_ENDED_MS = 60_000;
/** A slow artifact store may not keep a browser alive longer than this. */
const ARCHIVE_MS = 10_000;

/** What somebody is told whose session may be over. */
const MAY_BE_OVER: ReadonlySet<string> = new Set([
  "unknown_grant",
  "unknown_ticket",
  "grant_revoked",
  "grant_expired",
  "lease_ended",
  "lease_deadline_expired",
]);

/** What runs the browsers: local Chrome or Firecracker. */
export type DaemonBackend = Pick<
  LeaseProvider<Kind, Machine>,
  "about" | "acquire" | "capacity" | "stopRefill" | "close"
>;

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

export class LeaseManager {
  readonly leases = new Map<string, Lease>();
  readonly grants = new Grants((grant) => this.#closeGrant(grant));
  readonly creates = { accepted: 0, replayed: 0, refused: 0, error: 0 };
  readonly refusals = new Map<string, number>();
  /** Sessions that had to go because the machine ran out of memory. */
  evicted = 0;
  nodeState: Contracts.NodeLifecycleState = "healthy";
  readonly #keys = new WeakMap<Lease, CreateKey>();
  readonly #work = new Set<Promise<unknown>>();
  readonly #draining = Promise.withResolvers<void>();
  readonly #sweep: ReturnType<typeof setInterval>;
  #drained?: Promise<DrainResult>;
  #isClosed = false;
  #endedEgressBytes = 0;

  constructor(readonly options: LeaseManagerOptions) {
    this.#sweep = setInterval(() => {
      this.grants.sweep();
      options.journal.sweep().catch((error: unknown) => log(`journal: sweep failed: ${error}`));
    }, 60_000).unref();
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

  #track<T>(work: Promise<T>): Promise<T> {
    const done = () => void this.#work.delete(work);
    this.#work.add(work);
    work.then(done, done);
    return work;
  }

  capacity(): Contracts.CapacityV1 {
    const { nodeId, bootId } = this.options;
    const capacity = this.options.backend.capacity();
    const { nodeState, active } = this;
    return {
      ...capacity,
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
    const { bootId } = this.options;
    const reply = { handle: acquired.leaseId, bootId, acquired, status, endsWithServer: true } as const;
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
    const why = tooLong(ttlMs, actor.maxTtlMs);
    if (why) throw badRequest("ttl_exceeds_policy_ceiling", why);
    if ((workspaceId || extensionIds.length) && !artifacts) throw badRequest("artifact_store_unavailable");
    const egressPolicy = egressFor(asked.egress ?? {}, actor);
    const { engineDigest, renderModes, isolation } = backend.about;
    if (asked.engineDigest && asked.engineDigest !== engineDigest) throw badRequest("engine_digest_mismatch");
    const isMicrovm = isolation === "microvm_single_use";
    if (extensionIds.length && isMicrovm) throw badRequest("extensions_unsupported_on_firecracker");
    const profile = profileId ? await loadProfile(profiles, audit, principalId, profileId) : undefined;
    const secrets = asked.secretsOf ? this.#secretsOf(asked.secretsOf, actor) : [];
    const render = await resolveSessionRender(asked, {
      defaults: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
      modes: renderModes,
      upstreamProxy,
      ...(isMicrovm ? { platform: "linux", arch: "x64" } : {}),
    });
    if (!renderModes.includes(render.renderProfile.mode)) throw badRequest("render_mode_unsupported");
    const extensions = artifacts ? await stageExtensions(artifacts, principalId, extensionIds) : [];
    try {
      if (!(await journal.reserve(key, bodyHash)))
        throw this.#refused("idempotency_journal_quota_exceeded", 5_000);
      const browser = await this.#borrow(key, bodyHash, {
        principalId,
        capability: actor.capability,
        renderProfile: render.renderProfile,
        egressPolicy,
        deadlineMs: Date.now() + ttlMs,
        stagedExtensionDirs: extensions.map(({ dir }) => dir),
      });
      const lease = new Lease(actor, browser, asked, render, extensions, profile?.metadata.version);
      const { leaseId, keyId, acquired } = lease;
      this.leases.set(leaseId, lease);
      this.#keys.set(lease, key);
      browser.onExpire = (reason) => this.end(lease, reason);
      browser.onEvict = () => {
        this.evicted += 1;
        lease.failureCode ??= "host_memory_exhausted";
        return this.end(lease, "engine_crash");
      };
      lease.starting = this.#run(lease, profile, secrets);
      lease.retiring = browser.gone.then(async (receipt) => {
        await lease.starting;
        return this.#retire(lease, receipt);
      });
      lease.retiring.catch((e: unknown) => log(`lease: the end of ${leaseId} was not written down: ${e}`));
      void lease.starting.then(async () => {
        if (lease.failureCode)
          await this.end(lease, "engine_crash").catch((e: unknown) => log(`lease: cleanup failed: ${e}`));
        lease.settled.resolve();
      });
      await journal.settle(key, { acquired }).catch(async (error: unknown) => {
        // Nobody will ever hear of it.
        await this.end(lease, "engine_crash");
        throw error;
      });
      this.creates.accepted += 1;
      audit.record(begun(acquired, keyId));
      webhooks.emit(principalId, "lease.created", leaseId);
      return lease;
    } catch (error) {
      for (const extension of extensions) extension.cleanup();
      throw error;
    }
  }

  /** A browser, or why there is none. */
  async #borrow(key: CreateKey, bodyHash: string, spec: LeaseSpec): Promise<BrowserLease> {
    const { backend, journal } = this.options;
    try {
      return backend.acquire(spec);
    } catch (error) {
      if (error instanceof LeaseRefusedError) {
        const reason = error.reason === "provider_closed" ? "host_draining" : error.reason;
        const refused = { reason, retryAfterMs: Math.max(1_000, error.retryAfterMs ?? 0) };
        await journal.refuse(key, bodyHash, refused);
        throw this.#refused(refused.reason, refused.retryAfterMs);
      }
      // Nothing was started, so the key may be used again.
      await journal.release(key);
      this.creates.error += 1;
      throw error instanceof NetnsPolicyIncompatibleError ? badRequest(error.reason) : error;
    }
  }

  /** What a copy of this session guards too. Without it there is no copy: it would let out what the original holds. */
  #secretsOf(leaseId: string, { principalId, keyId }: Actor): readonly StoredSecret[] {
    const original = this.leases.get(leaseId);
    if (original?.principalId !== principalId || original.keyId !== keyId)
      throw notFound(original && principalId);
    // Its browser may be gone, and its secrets with it, a moment before the lease says so.
    if (original.isOver || original.browser.endedBy)
      throw new HttpError(410, "lease_expired", "copied_session_ended");
    return original.browser.vault?.contents() ?? [];
  }

  /** Has its session ready, or says in `failureCode` why there is none. */
  async #run(
    lease: Lease,
    profile: Awaited<ReturnType<typeof loadProfile>> | undefined,
    secrets: readonly StoredSecret[],
  ): Promise<void> {
    const { principalId, keyId, leaseId, asked, render, browser } = lease;
    const { audit, artifacts } = this.options;
    let runtime: RuntimeSession | undefined;
    try {
      const ready = await browser.ready;
      if (lease.extensions.length) {
        const meta = { count: lease.extensions.length, extensionIds: asked.extensionIds?.join(",") };
        audit.record({
          event: "extension.loaded",
          principalId,
          credentialId: keyId,
          leaseId,
          outcome: "ok",
          meta,
        });
      }
      runtime = new RuntimeSession(ready.control, {
        humanize: render.humanize,
        secretVault: browser.vault,
        principalId,
      });
      // Before anything of the original is in it.
      await browser.vault?.copyFrom(secrets, () => ready.control.guarded());
      for (const { handle } of secrets)
        audit.record(registered(lease, handle, { copiedFrom: asked.secretsOf }));
      await runtime
        .enableDownloads()
        .catch((error: unknown) => log(`lease: downloads not enabled: ${error}`));
      if (profile) await runtime.restoreProfileData(profile.data, profile.metadata.allowedOrigins);
      if (asked.workspaceId && artifacts)
        await mountWorkspace(artifacts, principalId, asked.workspaceId, runtime);
      browser.assertActive();
      lease.owner = this.grants.issue({
        leaseId,
        generation: browser.generation,
        principalId,
        scope: "owner_bootstrap",
        capability: lease.capability,
        expiresAtMs: browser.spec.deadlineMs,
      });
      lease.running = { ...ready, runtime };
    } catch (error) {
      log(`lease: ${leaseId} did not start: ${error}`);
      await runtime?.close().catch((e: unknown) => log(`lease: close failed: ${e}`));
      if (!lease.isOver)
        lease.failureCode = error instanceof LeaseExpiredError ? "lease_expired" : "readiness_failed";
    }
  }

  // Looking

  status(lease: Lease, owner?: Actor): Contracts.LeaseStatus {
    const { running, retirement, session, browser } = lease;
    const starting = browser.generation > 1 ? "rebinding" : "allocated";
    const isOwner = owner?.keyId === lease.keyId && running;
    const grant = isOwner ? this.grants.live(lease.owner?.grantId) : undefined;
    return {
      labels: lease.asked.labels,
      leaseId: lease.leaseId,
      generation: browser.generation,
      startsInMs: lease.isOver || running ? undefined : browser.place.startsInMs() || undefined,
      state: retirement ? "reaped" : lease.isOver ? "revoked" : running ? "leased" : starting,
      deadlineMs: browser.spec.deadlineMs,
      ready: running && {
        lease: running.lease,
        receipt: running.receipt,
        persona: lease.render.persona,
        humanize: lease.render.humanize,
      },
      owner: grant && this.grants.toWire(grant),
      attachedCapability: grant && session?.capability,
      egress: browser.spec.egressPolicy,
      profile: lease.asked.profileId
        ? { name: lease.asked.profileId, version: lease.profileVersion }
        : undefined,
      retirement,
      failureCode: lease.failureCode ?? (lease.hasFailedToEnd ? "reap_failed" : undefined),
    };
  }

  list(principalId: string): Contracts.LeaseSummaryV1[] {
    return [...this.leases.values()]
      .filter((lease) => lease.principalId === principalId && !lease.isOver && !lease.failureCode)
      .filter((lease) => lease.browser.spec.deadlineMs > Date.now())
      .map((lease) => ({
        leaseId: lease.leaseId,
        handle: lease.leaseId,
        state: lease.running ? "active" : "starting",
        createdAtMs: lease.acquired.acquiredAtMs,
        expiresAtMs: lease.browser.spec.deadlineMs,
        labels: { ...lease.asked.labels },
        generation: lease.browser.generation,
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
    if (managed.isOver)
      throw new HttpError(410, "lease_expired", managed.failureCode ?? "lease_ended", undefined, who);
    if (!managed.running) throw new HttpError(409, "lease_not_ready", "lease_still_starting");
    if (needsFull && grant.capability !== "full")
      throw new HttpError(403, "forbidden", "capability_requires_full", undefined, who);
    managed.running.control.use()();
    return { managed, ...managed.running };
  }

  /**
   * A session's tokens go with it, so one that is no good may only mean that the session is over. Says that, and
   * why, if nobody ended it. It takes no more than the session's id, and opens nothing.
   */
  async explain(leaseId: string, error: unknown): Promise<unknown> {
    if (!(error instanceof HttpError) || !MAY_BE_OVER.has(error.reason ?? "")) return error;
    const found = this.leases.get(leaseId) ?? (await this.options.journal.byLease(leaseId));
    const ending = found instanceof Lease ? found.ending : undefined;
    const reason = found?.failureCode ?? found?.retirement?.reason ?? ending?.reason;
    const message = clockSays(reason);
    if (!message && !reason?.startsWith("host_")) return error;
    return new HttpError(410, "lease_expired", reason, undefined, {
      ...error.extra,
      retryable: false,
      message,
    });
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
    const { artifacts, audit } = this.options;
    const { leaseId, running, browser } = lease;
    const { generation, vault } = browser;
    lease.hasFailedToEnd = false;
    auditEgress(audit, lease);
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
    vault?.seal();
    const fence = async (): Promise<Contracts.RetirementReceipt> => {
      this.#endedEgressBytes += egressBytes(running?.control);
      lease.running = undefined;
      // What could not be cut off is taken down all the same.
      await browser.cut().catch((error: unknown) => log(`lease: ${leaseId} was not cut off: ${error}`));
      const now = Date.now();
      return {
        ok: true,
        reaping: true,
        leaseId,
        generation,
        reason,
        outcome: clockSays(reason) ? "lease_expired" : "ok",
        revokedAtMs: now,
        reapedAtMs: now,
        idempotentReplay: false,
      };
    };
    const takeDown = async (): Promise<Contracts.RetirementReceipt> => {
      if (running && artifacts)
        await settlesWithin(archiveLease(artifacts, lease, running.runtime), ARCHIVE_MS);
      await running?.runtime.close().catch((error: unknown) => log(`lease: session close failed: ${error}`));
      await browser.end(reason);
      return lease.retiring;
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
    return { reason, fenced, confirmed };
  }

  /** Its browser is gone, whoever ended it. */
  async #retire(lease: Lease, receipt: Contracts.RetirementReceipt): Promise<Contracts.RetirementReceipt> {
    const { principalId, keyId: credentialId, leaseId, failureCode, acquired } = lease;
    const { journal, audit, webhooks } = this.options;
    const retirement = { ...sanitizeRetirementReceipt(receipt), ok: true, reaping: false } as const;
    lease.retirement = retirement;
    for (const extension of lease.extensions) extension.cleanup();
    const { event, reason } = endOf(lease);
    const outcome = event === "lease.lost" ? "error" : "ok";
    setTimeout(() => this.leases.delete(leaseId), KEEP_ENDED_MS).unref();
    // Before the journal has it: until then whoever starts after a crash still tells of it.
    await Promise.all([
      audit
        .write({ id: endId(leaseId), event, principalId, credentialId, leaseId, outcome, reason })
        .catch((error: unknown) => log(`lease: the end of ${leaseId} is not in the audit log: ${error}`)),
      webhooks.emit(principalId, event, leaseId, endId(leaseId)),
    ]);
    const key = this.#keys.get(lease);
    if (key) await journal.settle(key, { acquired, retirement, failureCode });
    return retirement;
  }

  /** Which of these sessions are over, and how each ended. One nobody here knows went with the boot that had it. */
  async ends(leaseIds: readonly string[]): Promise<Contracts.LeaseEnd[]> {
    const ends = leaseIds.map(async (leaseId) => {
      const known = this.leases.get(leaseId) ?? (await this.options.journal.byLease(leaseId));
      return known instanceof Lease && !known.retirement ? [] : [{ leaseId, ...endOf(known) }];
    });
    return (await Promise.all(ends)).flat();
  }

  /** The process that had the session is gone. Nobody else can say what became of it. */
  async reportLost(leaseId: string, principalId: string): Promise<void> {
    const { journal, audit, webhooks } = this.options;
    const known = await journal.byLease(leaseId, principalId);
    if (!known?.isLost || !known.acquired) return;
    const { event, reason } = endOf();
    // It may have died before it had written down that this one began.
    await audit.write({ ...begun(known.acquired), tsMs: known.acquired.acquiredAtMs });
    await audit.write({ id: endId(leaseId), event, principalId, leaseId, outcome: "error", reason });
    if (await webhooks.emit(principalId, event, leaseId, endId(leaseId))) await journal.lossTold(leaseId);
  }
  /** What an earlier boot of this daemon had when it died. */
  async reportAllLost(): Promise<void> {
    for (const { lease_id, principal_id } of await this.options.journal.lost())
      await this.reportLost(lease_id, principal_id);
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
      found.retirement?.generation ?? (found instanceof Lease ? found.browser.generation : undefined);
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
    clearInterval(this.#sweep);
    this.nodeState = "shutting_down";
    const unreapedCount = this.active.length;
    const timedOut = !(areCreatesDone && areEnded && isBackendClosed);
    return { ok: !timedOut && unreapedCount === 0, timedOut, unreapedCount };
  }
}

const begun = ({ leaseId, principalId }: Contracts.PendingLease, credentialId?: string): AuditRecord => ({
  id: `created:${leaseId}`,
  event: "lease.created",
  principalId,
  credentialId,
  leaseId,
  outcome: "ok",
});
/** A session ends once, whoever tells of it: this boot, or the next one after a crash in between. */
const endId = (leaseId: string) => `ended:${leaseId}`;

/** What the end of a session is called, wherever it is told. */
function endOf(
  over: Pick<JournalRecord, "retirement" | "failureCode"> = {},
): Omit<Contracts.LeaseEnd, "leaseId"> {
  const { retirement, failureCode } = over;
  if (!retirement) return { event: "lease.lost", reason: "owner_boot_lost" };
  const isLost = failureCode !== undefined || retirement.reason === "engine_crash";
  return { event: isLost ? "lease.lost" : "lease.ended", reason: failureCode ?? retirement.reason };
}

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
