import { type CdpGateway, createCdpGateway } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import { hashScopedToken, WS_CLOSE_CODES } from "@belljar/contracts";
import type { EncryptedProfileStore, RuntimeSession } from "@belljar/runtime";
import type { AuthenticatedApiKey, StoredGrantRecord } from "./actor-policy.ts";
import { openEffectStore } from "./effect-gate.ts";
import { type EffectStore, resolveEffectsDir } from "./effect-store.ts";
import * as LeaseFiles from "./lease-files.ts";
import { type ControlParams, handleControl, ownedLease } from "./lease-grants.ts";
import * as Lease from "./lease-model.ts";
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

  private verifyGrant(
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
      throw Lease.grantHttpError(verified.status, verified.reason, {
        ...(verified.principalId ? { principalId: verified.principalId } : {}),
        ...(verified.credentialId ? { credentialId: verified.credentialId } : {}),
      });
    }
    return verified.grant;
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
    const grant = this.verifyGrant(rawToken, leaseId, ["session"]);
    const managed = ownedLease(this.ctx, leaseId, grant.principalId);
    if (!managed.readySettled || !managed.readyLease || !managed.runtime) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    const currentGen = this.ctx.generationOf(managed);
    if (generation !== currentGen || grant.generation !== currentGen) {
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

    return managed.opLane.dispatch({
      runtime: managed.runtime,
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
    const verified = this.ctx.auth.verifyGrant(rawToken, { leaseId, scopes: ["live_view"] });
    if (!verified.ok) {
      throw verified.status === 410
        ? new DaemonHttpError(410, "lease_expired", verified.reason)
        : new DaemonHttpError(401, "unauthorized", verified.reason);
    }
    const { grant } = verified;
    const managed = this.ctx.leases.get(leaseId);
    if (!managed || managed.principalId !== grant.principalId) {
      throw new DaemonHttpError(401, "unauthorized", "lease_not_found");
    }
    if (Lease.isLeaseEndedOrEnding(managed)) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    if (!managed.runtime || !managed.readyLease) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    if (grant.generation !== this.ctx.generationOf(managed)) {
      throw new DaemonHttpError(401, "unauthorized", "stale_generation");
    }
    const fps = managed.liveViewFps.get(grant.grantId);
    return {
      runtime: managed.runtime,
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
    if (!verified.ok) {
      throw Lease.grantHttpError(verified.status, verified.reason, {
        ...(verified.principalId ? { principalId: verified.principalId } : {}),
        ...(verified.credentialId ? { credentialId: verified.credentialId } : {}),
      });
    }
    return this.getOrCreateCdpGateway(leaseId, verified.grantToken);
  }

  async getOrCreateCdpGateway(
    leaseId: string,
    rawToken: string,
  ): Promise<{ gateway: CdpGateway; grant: StoredGrantRecord }> {
    const grant = this.verifyGrant(rawToken, leaseId, ["cdp_owner", "cdp_observer"]);
    const managed = this.ctx.leases.get(leaseId);
    if (!managed || managed.principalId !== grant.principalId) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    if (
      grant.scope === "cdp_owner" &&
      (grant.capability !== "full" || managed.capabilityCeiling !== "full")
    ) {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }
    if (Lease.isLeaseEndedOrEnding(managed)) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    const runtime = managed.runtime;
    if (!managed.control || !managed.readyLease || !runtime) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    const currentGen = this.ctx.generationOf(managed);
    if (grant.generation !== currentGen) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }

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
            throw Lease.grantHttpError(postCheck.status, postCheck.reason);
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
      throw Lease.grantHttpError(postAwaitCheck.status, postAwaitCheck.reason);
    }
    return { gateway: gw, grant };
  }

  /** Owner-bootstrap or attached-session grant for this lease; `full` additionally requires full capability. */
  authorizeLeaseFiles(
    leaseId: string,
    rawToken: string | undefined,
    need: "read" | "full",
  ): { managed: Lease.ManagedLease; runtime: RuntimeSession } {
    const grant = this.verifyGrant(rawToken, leaseId, ["owner_bootstrap", "session"]);
    const managed = this.ctx.leases.get(leaseId);
    if (!managed || managed.principalId !== grant.principalId) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    if (Lease.isLeaseEndedOrEnding(managed)) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    if (!managed.runtime || !managed.readyLease) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    if (grant.generation !== this.ctx.generationOf(managed)) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }
    if (need === "full" && (grant.capability !== "full" || managed.capabilityCeiling !== "full")) {
      throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
    }
    return { managed, runtime: managed.runtime };
  }

  listDownloads(leaseId: string, rawToken: string | undefined): LeaseFiles.LeaseDownloadEntry[] {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "read");
    return LeaseFiles.listLeaseDownloads(managed, runtime);
  }

  resolveDownload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
  ): { path: string; bytes: number } {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "read");
    return LeaseFiles.resolveLeaseDownload(managed, runtime, filename);
  }

  writeUpload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
    contentBase64: string,
  ): LeaseFiles.LeaseUploadReceipt {
    const { managed } = this.authorizeLeaseFiles(leaseId, rawToken, "full");
    return LeaseFiles.writeLeaseUpload(managed, filename, contentBase64);
  }

  async saveProfile(
    leaseId: string,
    rawToken: string | undefined,
    request: Lease.LeaseProfileRequest & { expectedVersion?: number },
  ): Promise<Contracts.EncryptedProfileMetadata> {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "full");
    const store = this.profileStore;
    if (!store) {
      throw new DaemonHttpError(400, "bad_request", "profile_store_unavailable");
    }
    try {
      const captured = await runtime.captureProfileData(request.allowedOrigins);
      return store.save({
        principalId: managed.principalId,
        profileId: request.profileId,
        data: captured.data,
        allowedOrigins: captured.allowedOrigins,
        ...(request.expectedVersion !== undefined ? { expectedVersion: request.expectedVersion } : {}),
      });
    } catch (error) {
      throw Lease.profileHttpError(error);
    }
  }
}
