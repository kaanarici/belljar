import { type CdpGateway, createCdpGateway } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { expiryMessage, hashScopedToken, WS_CLOSE_CODES } from "@belljar/contracts";
import { leaseUse } from "@belljar/engine/internal";
import type { EncryptedProfileStore, RuntimeSession } from "@belljar/runtime";
import type { AuthenticatedApiKey, StoredGrantRecord } from "./actor-policy.ts";
import { openEffectStore } from "./effect-gate.ts";
import { type EffectStore, resolveEffectsDir } from "./effect-store.ts";
import * as LeaseFiles from "./lease-files.ts";
import { type ControlParams, handleControl, ownedLease } from "./lease-grants.ts";
import * as Lease from "./lease-model.ts";
import { captureLeaseFingerprint } from "./lease-profile.ts";
import { DaemonHttpError } from "./ops.ts";

/**
 * Grant- and key-scoped surfaces on a live lease: status, control grants, ops, live view, CDP, and files.
 * Every entry point re-verifies the caller against the current lease generation before acting.
 */
export class LeaseAccess {
  #effects: EffectStore | undefined;
  /** Opened on the first durable action so a daemon that never runs one never touches the effects dir. */
  readonly effectStore = (): EffectStore => {
    this.#effects ??= openEffectStore(resolveEffectsDir());
    return this.#effects;
  };

  constructor(
    private readonly ctx: Lease.LeaseContext,
    private readonly profileStore: EncryptedProfileStore | undefined,
  ) {}

  verifyGrant(
    rawToken: string | undefined,
    leaseId: string,
    scopes: readonly Contracts.GrantScope[],
    generation?: number,
  ): StoredGrantRecord {
    const verified = this.ctx.auth.verifyGrant(rawToken, {
      leaseId,
      scopes,
      ...(generation !== undefined ? { generation } : {}),
    });
    if (!verified.ok) {
      this.#refuseExpired(leaseId, verified);
      const status = scopes[0] === "live_view" && verified.status === 403 ? 401 : verified.status;
      throw Lease.grantHttpError(status, verified.reason, verified);
    }
    return verified.grant;
  }

  /**
   * The lease's grants went with it, so say that its clock ended it, and which one, not that a token is unknown.
   * As from the agent of session owners, the lease id is all this answer asks for: it opens nothing.
   */
  #refuseExpired(
    leaseId: string,
    { reason, ...caller }: { reason: string; principalId?: string; credentialId?: string },
  ): void {
    if (!["unknown_grant", "grant_revoked", "grant_expired"].includes(reason)) return;
    const { leases, journal, journalClosed, backend } = this.ctx;
    const managed = leases.get(leaseId);
    let ended: Contracts.RetirementReason | undefined;
    if (managed?.state.kind === "reaped") ended = managed.state.receipt.reason;
    else if (managed) {
      const due = backend.provider.endsAt?.(leaseId);
      if (due && due.atMs <= Date.now()) ended = due.reason;
    } else if (!journalClosed) ended = journal.getLeaseRecord(leaseId)?.retirement?.reason;
    const message = expiryMessage(ended);
    if (message)
      throw new DaemonHttpError(
        410,
        "lease_expired",
        ended,
        undefined,
        { retryable: false, ...caller },
        message,
      );
  }

  private activeGrant(leaseId: string, rawToken: string | undefined, use: "ops" | "live" | "cdp" | "files") {
    const scopes = {
      ops: ["session"],
      live: ["live_view"],
      cdp: ["cdp_owner", "cdp_observer"],
      files: ["owner_bootstrap", "session"],
    } as const;
    const grant = this.verifyGrant(rawToken, leaseId, scopes[use]);
    const identity = { principalId: grant.principalId, credentialId: grant.grantId };
    const managed =
      use === "ops" ? ownedLease(this.ctx, leaseId, grant.principalId) : this.ctx.leases.get(leaseId);
    if (!managed || managed.principalId !== grant.principalId) {
      if (use === "live") throw Lease.grantHttpError(401, "lease_not_found", identity);
      throw new DaemonHttpError(404, "not_found", "lease_not_found", undefined, identity);
    }
    if (
      grant.scope === "cdp_owner" &&
      (grant.capability !== "full" || managed.capabilityCeiling !== "full")
    ) {
      throw Lease.grantHttpError(403, "capability_requires_full", identity);
    }
    if (use !== "ops" && Lease.isLeaseEndedOrEnding(managed)) {
      throw Lease.grantHttpError(410, "lease_ended", identity);
    }
    if (!managed.readyLease || !managed.runtime || (use === "ops" && !managed.readySettled)) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    const currentGen = this.ctx.generationOf(managed);
    if (grant.generation !== currentGen) {
      if (use === "live") throw Lease.grantHttpError(401, "stale_generation", identity);
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }
    leaseUse(managed.runtime.control).touch();
    return { managed, runtime: managed.runtime, currentGen, grant };
  }

  retirement(leaseId: string): Contracts.RetirementReceipt | undefined {
    const state = this.ctx.leases.get(leaseId)?.state;
    return state?.kind === "reaped" ? state.receipt : undefined;
  }

  async getLeaseStatus(params: {
    leaseId: string;
    apiKey?: AuthenticatedApiKey;
    grant?: StoredGrantRecord;
    waitMs: number;
    includeOwner: boolean;
    signal?: AbortSignal;
  }): Promise<Contracts.LeaseStatus> {
    const { leaseId, apiKey, grant, waitMs, includeOwner, signal } = params;
    const managed = this.ctx.leases.get(leaseId);
    if (managed) {
      if (apiKey) {
        if (managed.principalId !== apiKey.principalId) {
          throw new DaemonHttpError(404, "not_found", "lease_not_found", undefined, {
            retryable: false,
            principalId: apiKey.principalId,
            credentialId: apiKey.keyId,
          });
        }
      } else if (grant) {
        if (grant.leaseId !== leaseId || grant.principalId !== managed.principalId) {
          throw new DaemonHttpError(404, "not_found", "lease_not_found", undefined, {
            retryable: false,
            principalId: grant.principalId,
            credentialId: grant.grantId,
          });
        }
        if (includeOwner) {
          throw new DaemonHttpError(403, "forbidden", "include_owner_requires_creating_api_key", undefined, {
            retryable: false,
            principalId: grant.principalId,
            credentialId: grant.grantId,
          });
        }
      } else {
        throw new DaemonHttpError(401, "unauthorized", "missing_credentials");
      }

      await Lease.waitForReadinessOrChange(managed, waitMs, signal);
      return this.ctx.buildLeaseStatus(managed, {
        includeOwner: includeOwner && Boolean(apiKey),
        callerKeyId: apiKey?.keyId,
      });
    }

    // Not in live memory: check durable journal for retired or lost tombstones.
    const record = this.ctx.journal.getLeaseRecord(leaseId);
    if (!record) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    const callerPrincipal = apiKey?.principalId ?? grant?.principalId;
    if (!callerPrincipal || record.principalId !== callerPrincipal) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    if (record.state === "retired" && record.retirement) {
      return {
        leaseId,
        generation: record.retirement.generation,
        state: "reaped",
        deadlineMs: record.retirement.reapedAtMs,
        retirement: record.retirement,
      };
    }
    throw new DaemonHttpError(410, "lease_lost", "owner_boot_lost");
  }

  onTicketIssued?: (hash: string, expiresAtMs: number) => void;

  async handleControl(params: ControlParams) {
    const result = await handleControl(this.ctx, params);
    if (result.status === 201 && result.reply.ticket && this.onTicketIssued) {
      const { token, expiresAtMs } = result.reply.ticket;
      this.onTicketIssued(hashScopedToken(token), expiresAtMs);
    }
    const issued = result.status === 204 ? undefined : result.reply.grant;
    const revoked = params.request.op === "revoke" ? params.request.grantId : undefined;
    this.ctx.audit?.record({
      event: issued ? "auth.grant_issued" : "auth.grant_revoked",
      principalId: params.grant.principalId,
      credentialId: params.grant.grantId,
      leaseId: params.leaseId,
      resourceId: issued?.grantId ?? revoked ?? "",
      outcome: "ok",
      ...(issued ? { meta: { scope: issued.scope, capability: issued.capability } } : {}),
    });
    return result;
  }
  async dispatchOp(params: {
    leaseId: string;
    generation: number;
    rawToken: string;
    request: Contracts.OpRequest;
    idempotencyKey?: string;
    clientVersion?: string;
    omitState?: boolean;
    auditLog?: Contracts.AccessAuditLog;
    /** Run stream named by `x-belljar-effect-run`; with an idempotency key it makes `act` durable. */
    effectRun?: string;
  }): Promise<Contracts.OpReply> {
    const { leaseId, generation, rawToken, request, idempotencyKey, clientVersion, omitState, auditLog } =
      params;
    if (params.effectRun !== undefined && (params.effectRun.length > 96 || !idempotencyKey)) {
      throw new DaemonHttpError(400, "invalid_argument", "effect_run_requires_idempotency_key");
    }
    const { grant, managed, runtime, currentGen } = this.activeGrant(leaseId, rawToken, "ops");
    if (generation !== currentGen) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }

    const assertAuthorized = () => {
      if (Lease.isLeaseEndedOrEnding(managed)) {
        throw new DaemonHttpError(410, "lease_expired", "lease_ended");
      }
      this.verifyGrant(rawToken, leaseId, ["session"], currentGen);
      const liveGen = this.ctx.backend.status(leaseId)?.generation ?? currentGen;
      if (liveGen !== generation) {
        throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
      }
    };

    const dropUse = leaseUse(runtime.control).hold();
    const dispatched = managed.opLane.dispatch({
      runtime,
      generation,
      grantId: grant.grantId,
      principalId: grant.principalId,
      capability: grant.capability,
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(clientVersion !== undefined ? { clientVersion } : {}),
      ...(omitState ? { omitState: true } : {}),
      ...(auditLog ? { auditLog } : {}),
      ...(params.effectRun
        ? {
            durable: {
              store: this.effectStore,
              project: grant.principalId ?? "local",
              run: params.effectRun,
              writer: { writer: `daemon:${this.ctx.bootId}`, inc: generation },
            },
          }
        : {}),
      assertAuthorized,
    });
    dispatched.then(dropUse, dropUse);
    const audit = this.ctx.audit;
    if (!audit) return dispatched;
    return dispatched.then(
      (reply) => {
        audit.opSettled(managed, request, reply);
        return reply;
      },
      (error: unknown) => {
        audit.observeEgress(managed);
        throw error;
      },
    );
  }

  /**
   * Re-verifies a live-view grant on every request: token hash (timing-safe), scope, expiry,
   * revocation, lease liveness, and generation. Failures surface as 401, or 410 once the lease ended.
   */
  authorizeLiveView(
    leaseId: string,
    rawToken: string | undefined,
  ): {
    runtime: RuntimeSession;
    grantId: string;
    mode: Contracts.LiveViewMode;
    expiresAtMs: number;
    fps?: number;
  } {
    const { grant, managed, runtime } = this.activeGrant(leaseId, rawToken, "live");
    const fps = managed.liveViewFps.get(grant.grantId);
    return {
      runtime,
      grantId: grant.grantId,
      mode: grant.capability === "read" ? "watch" : "interactive",
      expiresAtMs: grant.expiresAtMs,
      ...(fps !== undefined ? { fps } : {}),
    };
  }

  async getOrCreateCdpGatewayByTicket(
    leaseId: string,
    rawTicket: string,
  ): Promise<{ gateway: CdpGateway; grant: StoredGrantRecord }> {
    const verified = this.ctx.auth.verifyCdpTicket(rawTicket, { leaseId });
    if (!verified.ok) throw Lease.grantHttpError(verified.status, verified.reason, verified);
    return this.getOrCreateCdpGateway(leaseId, verified.grantToken);
  }

  async getOrCreateCdpGateway(
    leaseId: string,
    rawToken: string,
  ): Promise<{ gateway: CdpGateway; grant: StoredGrantRecord }> {
    const { grant, managed, currentGen } = this.activeGrant(leaseId, rawToken, "cdp");
    if (!managed.control) throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    const existing = managed.cdpGateways.get(grant.grantId);
    if (existing) {
      if (!existing.isClosed) {
        return { gateway: existing, grant };
      }
      managed.cdpGateways.delete(grant.grantId);
    }

    const recheck = () =>
      this.ctx.auth.verifyGrant(rawToken, { leaseId, generation: currentGen, scopes: [grant.scope] });
    const closeCodeFor = (status: 401 | 403 | 410) =>
      status === 410 ? WS_CLOSE_CODES.LEASE_ENDED : WS_CLOSE_CODES.SCOPE_OR_REVOKED;

    // Single-flight CdpGateway construction: store the promise synchronously BEFORE the first await
    // so concurrent WS upgrade + discovery requests await the exact same gateway instance.
    let pending = managed.cdpGatewayInFlight.get(grant.grantId);
    if (!pending) {
      const role = grant.scope === "cdp_observer" ? "observer" : "owner";
      const allowedDownloadDir =
        managed.runtime?.downloadDirectory ??
        (role === "owner" ? LeaseFiles.leaseFilesDir(managed) : managed.downloadDir);
      const creationPromise: Promise<CdpGateway> = createCdpGateway({
        control: managed.control,
        leaseId,
        generation: currentGen,
        role,
        allowRawRuntimeEnable: grant.scope === "cdp_owner" && grant.compatibility === "playwright",
        writerId: grant.grantId,
        ...(grant.issuerGrantId ? { writerIssuer: grant.issuerGrantId } : {}),
        ...(allowedDownloadDir ? { allowedDownloadDir } : {}),
        verifyActive: () => {
          if (Lease.isLeaseEndedOrEnding(managed)) {
            return { ok: false, closeCode: WS_CLOSE_CODES.LEASE_ENDED, reason: "lease_ended" };
          }
          const check = recheck();
          return check.ok
            ? { ok: true }
            : { ok: false, closeCode: closeCodeFor(check.status), reason: check.reason };
        },
      })
        .then((created) => {
          if (Lease.isLeaseEndedOrEnding(managed)) {
            created.close(WS_CLOSE_CODES.LEASE_ENDED, "lease_ended");
            throw new DaemonHttpError(410, "lease_expired", "lease_ended");
          }
          const postCheck = recheck();
          if (!postCheck.ok) {
            created.close(closeCodeFor(postCheck.status), postCheck.reason);
            throw Lease.grantHttpError(postCheck.status, postCheck.reason, postCheck);
          }
          managed.cdpGateways.set(grant.grantId, created);
          return created;
        })
        .finally(() => {
          if (managed.cdpGatewayInFlight.get(grant.grantId) === creationPromise) {
            managed.cdpGatewayInFlight.delete(grant.grantId);
          }
        });
      managed.cdpGatewayInFlight.set(grant.grantId, creationPromise);
      pending = creationPromise;
    }

    const gw = await pending;
    if (Lease.isLeaseEndedOrEnding(managed) || gw.isClosed) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    const postAwaitCheck = recheck();
    if (!postAwaitCheck.ok) {
      throw Lease.grantHttpError(postAwaitCheck.status, postAwaitCheck.reason, postAwaitCheck);
    }
    return { gateway: gw, grant };
  }

  /** Owner-bootstrap or attached-session grant for this lease; `full` additionally requires full capability. */
  authorizeLeaseFiles(
    leaseId: string,
    rawToken: string | undefined,
    need: "read" | "full",
  ): { managed: Lease.ManagedLease; runtime: RuntimeSession } {
    const { grant, managed, runtime } = this.activeGrant(leaseId, rawToken, "files");
    if (need === "full" && (grant.capability !== "full" || managed.capabilityCeiling !== "full")) {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }
    return { managed, runtime };
  }

  /** The live lease's files for its owning principal (API key auth), or undefined once it is ending. */
  ownedLeaseFiles(leaseId: string, principalId: string) {
    const managed = this.ctx.leases.get(leaseId);
    if (!managed?.runtime || managed.principalId !== principalId || Lease.isLeaseEndedOrEnding(managed)) {
      return undefined;
    }
    return { managed, runtime: managed.runtime };
  }

  writeUpload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
    content: string | { body: ReadableStream<Uint8Array> | null; declaredBytes?: number },
  ): Promise<LeaseFiles.LeaseUploadReceipt> {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "full");
    const written =
      typeof content === "string"
        ? LeaseFiles.writeLeaseUpload(managed, runtime, filename, content)
        : LeaseFiles.streamLeaseUpload(managed, runtime, filename, content.body, content.declaredBytes);
    return written.then((receipt) => {
      const meta = { bytes: receipt.bytes };
      this.ctx.audit?.resource("file.uploaded", managed.principalId, receipt.filename, { leaseId, meta });
      return receipt;
    });
  }

  async saveProfile(
    leaseId: string,
    rawToken: string | undefined,
    request: Lease.LeaseProfileRequest & { expectedVersion?: number; includeFingerprint?: boolean },
  ): Promise<Contracts.EncryptedProfileMetadata> {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "full");
    const store = this.profileStore;
    if (!store) {
      throw new DaemonHttpError(400, "bad_request", "profile_store_unavailable");
    }
    try {
      const captured = await runtime.captureProfileData(request.allowedOrigins);
      const data =
        request.includeFingerprint === false
          ? captured.data
          : { ...captured.data, fingerprint: captureLeaseFingerprint(managed) };
      const saved = await store.saveAsync({
        principalId: managed.principalId,
        profileId: request.profileId,
        data,
        allowedOrigins: captured.allowedOrigins,
        ...(request.expectedVersion !== undefined ? { expectedVersion: request.expectedVersion } : {}),
      });
      this.ctx.audit?.resource("profile.saved", managed.principalId, request.profileId, { leaseId });
      return saved;
    } catch (error) {
      throw Lease.profileHttpError(error);
    }
  }
}
