// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { type CdpGateway, createCdpGateway } from "@belljar/bridge";
import {
  type ControlAttachReply,
  type ControlCapability,
  type ControlEndpoint,
  type ControlIssueReply,
  type ControlRequest,
  canonicalWireJson,
  type EncryptedProfileMetadata,
  type GrantScope,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  type LiveViewMode,
  type OpReply,
  type OpRequest,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import type { EncryptedProfileStore, RuntimeSession } from "@belljar/runtime";
import {
  type AuthenticatedApiKey,
  capabilityExceeds,
  minCapability,
  type StoredGrantRecord,
} from "./auth.ts";
import {
  type LeaseDownloadEntry,
  type LeaseUploadReceipt,
  leaseFilesDir,
  listLeaseDownloads,
  resolveLeaseDownload,
  writeLeaseUpload,
} from "./lease-files.ts";
import {
  grantHttpError,
  isLeaseEndedOrEnding,
  type LeaseContext,
  type LeaseProfileRequest,
  type ManagedLease,
  profileHttpError,
  waitForReadinessOrChange,
} from "./lease-model.ts";
import { DaemonHttpError } from "./ops.ts";

function assertCdpAvailable(scope: GrantScope, runtime: RuntimeSession) {
  if (scope === "cdp_owner" && runtime.handoff().state !== "active") {
    throw new DaemonHttpError(409, "bad_request", "action_refused:controller_busy");
  }
}

export function guardOwnerGateway(gateway: CdpGateway, runtime: RuntimeSession) {
  const handoff = runtime.handoff();
  const { handleMessage, attachSocket } = gateway;
  gateway.attachSocket = (socket, role) =>
    handoff.state === "active"
      ? attachSocket(socket, role)
      : { ok: false, code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "controller_busy" };
  gateway.handleMessage = async (socket, text) => {
    if (handoff.state !== "active") {
      gateway.detachSocket(socket);
      socket.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "controller_busy");
      return;
    }
    using _input = handoff.beginInput();
    await handleMessage(socket, text);
  };
}

export type ControlReply =
  | { status: 200; reply: ControlAttachReply }
  | { status: 201; reply: ControlIssueReply }
  | { status: 204 };

/**
 * Grant- and key-scoped surfaces on a live lease: status, control grants, ops, live view, CDP, and files.
 * Every entry point re-verifies the caller against the current lease generation before acting.
 */
export class LeaseAccess {
  constructor(
    private readonly ctx: LeaseContext,
    private readonly profileStore: EncryptedProfileStore | undefined,
  ) {}

  /** Live lease owned by `principalId`; a journaled lost tombstone surfaces as 410 instead of 404. */
  private ownedLease(leaseId: string, principalId: string): ManagedLease {
    const managed = this.ctx.leases.get(leaseId);
    if (!managed) {
      const rec = this.ctx.journal.getLeaseRecord(leaseId);
      if (rec && rec.principalId === principalId && rec.state === "lost") {
        throw new DaemonHttpError(410, "lease_lost", "owner_boot_lost");
      }
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    if (managed.principalId !== principalId) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    return managed;
  }

  private verifyGrant(
    rawToken: string | undefined,
    leaseId: string,
    scopes: readonly GrantScope[],
    generation?: number,
  ): StoredGrantRecord {
    const verified = this.ctx.auth.verifyGrant(rawToken, {
      leaseId,
      scopes,
      ...(generation !== undefined ? { generation } : {}),
    });
    if (!verified.ok) throw grantHttpError(verified.status, verified.reason);
    return verified.grant;
  }

  async getLeaseStatus(params: {
    leaseId: string;
    apiKey?: AuthenticatedApiKey;
    grant?: StoredGrantRecord;
    waitMs: number;
    includeOwner: boolean;
    signal?: AbortSignal;
  }): Promise<LeaseStatus> {
    const { leaseId, apiKey, grant, waitMs, includeOwner, signal } = params;
    const managed = this.ctx.leases.get(leaseId);
    if (managed) {
      if (apiKey) {
        if (managed.principalId !== apiKey.principalId) {
          throw new DaemonHttpError(404, "not_found", "lease_not_found");
        }
      } else if (grant) {
        if (grant.leaseId !== leaseId || grant.principalId !== managed.principalId) {
          throw new DaemonHttpError(404, "not_found", "lease_not_found");
        }
        if (includeOwner) {
          throw new DaemonHttpError(403, "forbidden", "include_owner_requires_creating_api_key");
        }
      } else {
        throw new DaemonHttpError(401, "unauthorized", "missing_credentials");
      }

      await waitForReadinessOrChange(managed, waitMs, signal);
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

  async handleControl(params: {
    leaseId: string;
    generation: number;
    grant: StoredGrantRecord;
    request: ControlRequest;
    idempotencyKey?: string;
    /** Origin the live-view `url` is built on (the daemon's public origin). */
    publicOrigin: string;
  }): Promise<ControlReply> {
    const { leaseId, generation, grant, request, idempotencyKey, publicOrigin } = params;
    const managed = this.ownedLease(leaseId, grant.principalId);
    if (isLeaseEndedOrEnding(managed) || Date.now() > managed.acquired.deadlineMs) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    if (!managed.readySettled || !managed.readyLease || !managed.runtime) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    const currentGen = this.ctx.generationOf(managed);
    if (generation !== currentGen) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }
    const { auth } = this.ctx;

    if (request.op === "attach") {
      if (grant.scope !== "owner_bootstrap") {
        throw new DaemonHttpError(403, "forbidden", "attach_requires_owner_bootstrap_grant");
      }
      if (capabilityExceeds(request.capability, grant.capability)) {
        throw new DaemonHttpError(403, "forbidden", "capability_exceeds_ceiling");
      }
      if (managed.attachedSessionGrantId) {
        if (managed.attachedCapability !== request.capability) {
          throw new DaemonHttpError(409, "owner_conflict", "incompatible_reattach_capability");
        }
        const replayed = auth.replayGrant(managed.attachedSessionGrantId);
        if (!replayed) {
          throw new DaemonHttpError(403, "forbidden", "attached_grant_revoked");
        }
        return {
          status: 200,
          reply: { grant: replayed, meta: managed.opLane.buildMetaDelta(managed.runtime) },
        };
      }

      const sessionGrant = auth.issueGrant({
        leaseId,
        generation: currentGen,
        principalId: managed.principalId,
        scope: "session",
        capability: request.capability,
        expiresAtMs: Math.min(managed.acquired.deadlineMs, grant.expiresAtMs),
        creatorKeyId: managed.credentialId,
        creatorKeyVersion: managed.creatorKeyVersion,
      });
      managed.attachedSessionGrantId = sessionGrant.grantId;
      managed.attachedCapability = request.capability;
      return {
        status: 200,
        reply: { grant: sessionGrant, meta: managed.opLane.buildMetaDelta(managed.runtime) },
      };
    }

    if (grant.scope !== "session" || grant.grantId !== managed.attachedSessionGrantId) {
      throw new DaemonHttpError(403, "forbidden", "requires_attached_session_grant");
    }

    if (request.op === "issue") {
      if (
        request.scope === "cdp_owner" &&
        (grant.capability !== "full" || managed.capabilityCeiling !== "full")
      ) {
        throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
      }
      assertCdpAvailable(request.scope, managed.runtime);
      const liveMode: LiveViewMode | undefined =
        request.scope === "live_view" ? (request.mode ?? "watch") : undefined;
      if (
        liveMode === "interactive" &&
        (grant.capability === "read" || managed.capabilityCeiling === "read")
      ) {
        throw new DaemonHttpError(403, "forbidden", "interactive_requires_interact");
      }
      const argsHash = createHash("sha256").update(canonicalWireJson(request)).digest("hex");
      if (idempotencyKey) {
        const cached = managed.issuedByIdempotency.get(idempotencyKey);
        if (cached) {
          if (cached.argsHash !== argsHash) {
            throw new DaemonHttpError(409, "idempotency_conflict", "issue_args_mismatch");
          }
          const replayed = auth.replayGrant(cached.reply.grant.grantId);
          if (!replayed) {
            throw new DaemonHttpError(403, "forbidden", "grant_revoked");
          }
          return { status: 201, reply: { grant: replayed, endpoint: cached.reply.endpoint } };
        }
      }

      const now = Date.now();
      const maxExpiry = Math.min(managed.acquired.deadlineMs, grant.expiresAtMs);
      const expiresAtMs = request.ttlMs ? Math.min(maxExpiry, now + request.ttlMs) : maxExpiry;
      // Live-view mode is carried by the grant's capability: watch = read, interactive = interact.
      const issuedCapability: ControlCapability =
        request.scope === "cdp_observer" || liveMode === "watch"
          ? "read"
          : liveMode === "interactive"
            ? "interact"
            : minCapability(grant.capability, managed.capabilityCeiling);

      const issuedGrant = auth.issueGrant({
        leaseId,
        generation: currentGen,
        principalId: managed.principalId,
        scope: request.scope,
        capability: issuedCapability,
        expiresAtMs,
        creatorKeyId: managed.credentialId,
        creatorKeyVersion: managed.creatorKeyVersion,
        ...(request.scope === "cdp_owner" ? { compatibility: request.compatibility ?? "quiet" } : {}),
      });

      const endpoint: ControlEndpoint = liveMode
        ? {
            scope: "live_view",
            mode: liveMode,
            url: `${publicOrigin}${HTTP_V1_ROUTES.leaseLive(leaseId)}`,
            livePath: HTTP_V1_ROUTES.leaseLive(leaseId),
            streamPath: HTTP_V1_ROUTES.leaseLiveStream(leaseId),
            framePath: HTTP_V1_ROUTES.leaseLiveFrame(leaseId),
            inputPath: HTTP_V1_ROUTES.leaseLiveInput(leaseId),
          }
        : {
            scope: request.scope === "cdp_owner" ? "cdp_owner" : "cdp_observer",
            cdpBasePath: HTTP_V1_ROUTES.leaseCdpBase(leaseId),
            discoveryPath: HTTP_V1_ROUTES.leaseCdpVersion(leaseId),
            wsPath: HTTP_V1_ROUTES.leaseCdpWs(leaseId),
          };
      if (request.scope === "live_view" && request.fps !== undefined) {
        managed.liveViewFps.set(issuedGrant.grantId, request.fps);
      }

      const reply: ControlIssueReply = { grant: issuedGrant, endpoint };
      if (idempotencyKey) {
        managed.issuedByIdempotency.set(idempotencyKey, { argsHash, reply });
      }
      return { status: 201, reply };
    }

    // revoke
    const revoked = auth.revokeGrant(leaseId, request.grantId);
    managed.runtime.removeLiveViewers(request.grantId);
    managed.liveViewFps.delete(request.grantId);
    const gw = managed.cdpGateways.get(request.grantId);
    if (gw) {
      managed.cdpGateways.delete(request.grantId);
      gw.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "grant_revoked");
    }
    const inFlightGw = managed.cdpGatewayInFlight.get(request.grantId);
    if (inFlightGw) {
      void inFlightGw
        .then((created) => {
          managed.cdpGateways.delete(request.grantId);
          created.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "grant_revoked");
        })
        .catch(() => {});
    }
    if (!revoked) {
      throw new DaemonHttpError(404, "not_found", "grant_not_found");
    }
    return { status: 204 };
  }

  async dispatchOp(params: {
    leaseId: string;
    generation: number;
    rawToken: string;
    request: OpRequest;
    idempotencyKey?: string;
  }): Promise<OpReply> {
    const { leaseId, generation, rawToken, request, idempotencyKey } = params;
    const grant = this.verifyGrant(rawToken, leaseId, ["session"]);
    const managed = this.ownedLease(leaseId, grant.principalId);
    if (!managed.readySettled || !managed.readyLease || !managed.runtime) {
      throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
    }
    const currentGen = this.ctx.generationOf(managed);
    if (generation !== currentGen || grant.generation !== currentGen) {
      throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
    }

    const assertAuthorized = () => {
      if (isLeaseEndedOrEnding(managed)) {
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
      capability: grant.capability,
      request,
      ...(idempotencyKey ? { idempotencyKey } : {}),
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
  ): { runtime: RuntimeSession; grantId: string; mode: LiveViewMode; expiresAtMs: number; fps?: number } {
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
    if (isLeaseEndedOrEnding(managed)) {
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
    if (isLeaseEndedOrEnding(managed)) {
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

    assertCdpAvailable(grant.scope, runtime);
    const existing = managed.cdpGateways.get(grant.grantId);
    if (existing && !existing.isClosed) {
      return { gateway: existing, grant };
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
        (role === "owner" ? leaseFilesDir(managed) : managed.downloadDir);
      const creationPromise: Promise<CdpGateway> = createCdpGateway({
        control: managed.control,
        leaseId,
        generation: currentGen,
        role,
        allowRawRuntimeEnable: grant.scope === "cdp_owner" && grant.compatibility === "playwright",
        ...(allowedDownloadDir ? { allowedDownloadDir } : {}),
        verifyActive: () => {
          if (isLeaseEndedOrEnding(managed)) {
            return { ok: false, closeCode: WS_CLOSE_CODES.LEASE_ENDED, reason: "lease_ended" };
          }
          const check = recheck();
          return check.ok
            ? { ok: true }
            : { ok: false, closeCode: closeCodeFor(check.status), reason: check.reason };
        },
      })
        .then((created) => {
          if (isLeaseEndedOrEnding(managed)) {
            created.close(WS_CLOSE_CODES.LEASE_ENDED, "lease_ended");
            throw new DaemonHttpError(410, "lease_expired", "lease_ended");
          }
          const postCheck = recheck();
          if (!postCheck.ok) {
            created.close(closeCodeFor(postCheck.status), postCheck.reason);
            throw grantHttpError(postCheck.status, postCheck.reason);
          }
          if (role === "owner") guardOwnerGateway(created, runtime);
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
    if (isLeaseEndedOrEnding(managed) || gw.isClosed) {
      throw new DaemonHttpError(410, "lease_expired", "lease_ended");
    }
    const postAwaitCheck = recheck();
    if (!postAwaitCheck.ok) {
      throw grantHttpError(postAwaitCheck.status, postAwaitCheck.reason);
    }
    assertCdpAvailable(grant.scope, runtime);
    return { gateway: gw, grant };
  }

  /** Owner-bootstrap or attached-session grant for this lease; `full` additionally requires full capability. */
  authorizeLeaseFiles(
    leaseId: string,
    rawToken: string | undefined,
    need: "read" | "full",
  ): { managed: ManagedLease; runtime: RuntimeSession } {
    const grant = this.verifyGrant(rawToken, leaseId, ["owner_bootstrap", "session"]);
    const managed = this.ctx.leases.get(leaseId);
    if (!managed || managed.principalId !== grant.principalId) {
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    }
    if (isLeaseEndedOrEnding(managed)) {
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

  listDownloads(leaseId: string, rawToken: string | undefined): LeaseDownloadEntry[] {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "read");
    return listLeaseDownloads(managed, runtime);
  }

  resolveDownload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
  ): { path: string; bytes: number } {
    const { managed, runtime } = this.authorizeLeaseFiles(leaseId, rawToken, "read");
    return resolveLeaseDownload(managed, runtime, filename);
  }

  writeUpload(
    leaseId: string,
    rawToken: string | undefined,
    filename: string,
    contentBase64: string,
  ): LeaseUploadReceipt {
    const { managed } = this.authorizeLeaseFiles(leaseId, rawToken, "full");
    return writeLeaseUpload(managed, filename, contentBase64);
  }

  async saveProfile(
    leaseId: string,
    rawToken: string | undefined,
    request: LeaseProfileRequest & { expectedVersion?: number },
  ): Promise<EncryptedProfileMetadata> {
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
      throw profileHttpError(error);
    }
  }
}
