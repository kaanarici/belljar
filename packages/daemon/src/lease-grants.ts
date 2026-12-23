// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  canonicalWireJson,
  HTTP_V1_ROUTES,
  isLoopbackHost,
  ReviewTooLongError,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { leaseUse } from "@belljar/engine/internal";
import { capabilityExceeds, minCapability, type StoredGrantRecord } from "./actor-policy.ts";
import * as Lease from "./lease-model.ts";
import { DaemonHttpError } from "./ops.ts";

function checkIssueScope(
  request: Extract<Contracts.ControlRequest, { op: "issue" }>,
  grant: StoredGrantRecord,
  managed: Lease.ManagedLease,
  publicOrigin: string,
) {
  if (
    request.scope === "cdp_owner" &&
    (grant.capability !== "full" || managed.capabilityCeiling !== "full")
  ) {
    throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
  }
  if (request.scope === "cdp_owner" && request.extensions && request.extensions.length > 0) {
    throw new DaemonHttpError(403, "forbidden", "extension_confinement_unavailable", undefined, {
      retryable: false,
      principalId: grant.principalId,
      credentialId: grant.grantId,
    });
  }
  if (
    (request.scope === "cdp_owner" || request.scope === "cdp_observer") &&
    request.ticketTtlMs !== undefined
  ) {
    let host = "";
    try {
      host = new URL(publicOrigin).hostname;
    } catch {
      host = "";
    }
    if (!isLoopbackHost(host)) {
      throw new DaemonHttpError(403, "forbidden", "loopback_ticket_requires_loopback", undefined, {
        retryable: false,
        principalId: grant.principalId,
        credentialId: grant.grantId,
      });
    }
  }
  const liveMode: Contracts.LiveViewMode | undefined =
    request.scope === "live_view" ? (request.mode ?? "watch") : undefined;
  if (liveMode === "interactive" && (grant.capability === "read" || managed.capabilityCeiling === "read")) {
    throw new DaemonHttpError(403, "forbidden", "interactive_requires_interact");
  }
  return liveMode;
}

function buildLoopbackTicket(
  auth: Lease.LeaseContext["auth"],
  leaseId: string,
  grantId: string,
  publicOrigin: string,
  ticketTtlMs: number,
): Contracts.LoopbackCdpTicket | undefined {
  const minted = auth.issueCdpTicket(grantId, ticketTtlMs);
  if (!minted) return undefined;
  const wsOrigin = publicOrigin.replace(/^http/i, "ws");
  const qs = `?ticket=${encodeURIComponent(minted.token)}`;
  return {
    token: minted.token,
    expiresAtMs: minted.expiresAtMs,
    discoveryUrl: `${publicOrigin}${HTTP_V1_ROUTES.leaseCdpBase(leaseId)}${qs}`,
    wsUrl: `${wsOrigin}${HTTP_V1_ROUTES.leaseCdpWs(leaseId)}${qs}`,
  };
}

/** Keeps the lease alive for the whole review; refuses one that would outlast the longest session. */
function extendForReview(ctx: Lease.LeaseContext, managed: Lease.ManagedLease, untilMs: number): void {
  const { acquired, leaseId, maxTtlMs, readyLease } = managed;
  const before = acquired.deadlineMs;
  if (untilMs <= before) return;
  let deadlineMs: number | undefined;
  try {
    deadlineMs = ctx.backend.provider.extendForReview?.(
      leaseId,
      ctx.generationOf(managed),
      untilMs,
      maxTtlMs,
    );
  } catch (error) {
    if (error instanceof ReviewTooLongError)
      throw new DaemonHttpError(400, "bad_request", error.reason, undefined, undefined, error.message);
    throw error;
  }
  if (deadlineMs === undefined) return;
  acquired.deadlineMs = deadlineMs;
  if (readyLease) readyLease.deadlineMs = deadlineMs;
  ctx.auth.extendLeaseGrants(leaseId, before, deadlineMs);
}

const failedOnce = new Set<string>();
/** Test-only fault injection named in `BELLJAR_TEST_FAILPOINTS`; each fires once per daemon process. */
function failOnce(name: string): boolean {
  if (!(process.env.BELLJAR_TEST_FAILPOINTS ?? "").split(",").includes(name) || failedOnce.has(name))
    return false;
  failedOnce.add(name);
  return true;
}

export type ControlReply =
  | { status: 200; reply: Contracts.ControlAttachReply }
  | { status: 201; reply: Contracts.ControlIssueReply }
  | { status: 204 };

/** Live lease owned by `principalId`; a journaled lost tombstone surfaces as 410 instead of 404. */
export function ownedLease(
  ctx: Lease.LeaseContext,
  leaseId: string,
  principalId: string,
): Lease.ManagedLease {
  const managed = ctx.leases.get(leaseId);
  if (!managed) {
    const rec = ctx.journal.getLeaseRecord(leaseId);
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

export interface ControlParams {
  leaseId: string;
  generation: number;
  grant: StoredGrantRecord;
  request: Contracts.ControlRequest;
  idempotencyKey?: string;
  /** Origin the live-view `url` is built on (the daemon's public origin). */
  publicOrigin: string;
}
function handleIssue(
  ctx: Lease.LeaseContext,
  managed: Lease.ManagedLease,
  currentGen: number,
  params: ControlParams & { request: Extract<Contracts.ControlRequest, { op: "issue" }> },
): ControlReply {
  const { leaseId, grant, request, idempotencyKey, publicOrigin } = params;
  const { auth } = ctx;
  const liveMode = checkIssueScope(request, grant, managed, publicOrigin);
  const ticketTtlMs =
    request.scope === "cdp_owner" || request.scope === "cdp_observer" ? request.ticketTtlMs : undefined;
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
      const replayedTicket =
        ticketTtlMs !== undefined
          ? buildLoopbackTicket(auth, leaseId, replayed.grantId, publicOrigin, ticketTtlMs)
          : undefined;
      return {
        status: 201,
        reply: {
          grant: replayed,
          endpoint: cached.reply.endpoint,
          ...(replayedTicket ? { ticket: replayedTicket } : {}),
        },
      };
    }
  }

  const now = Date.now();
  Lease.pruneExpiredLeaseGrants(managed, auth, now);
  const ttlMs = request.ttlMs ?? (liveMode === "interactive" ? WIRE_LIMITS.DEFAULT_REVIEW_MS : undefined);
  if (liveMode === "interactive" && ttlMs) extendForReview(ctx, managed, now + ttlMs);
  const maxExpiry = Math.min(managed.acquired.deadlineMs, grant.expiresAtMs);
  const expiresAtMs = ttlMs ? Math.min(maxExpiry, now + ttlMs) : maxExpiry;
  const issuedCapability: Contracts.ControlCapability =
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
    ...(request.scope === "cdp_owner"
      ? { compatibility: request.compatibility ?? "quiet", issuerGrantId: grant.grantId }
      : {}),
  });

  const endpoint: Contracts.ControlEndpoint = liveMode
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
  if (liveMode === "interactive" && managed.control)
    managed.reviews.set(issuedGrant.grantId, leaseUse(managed.control).hold(expiresAtMs));
  if (request.scope === "live_view" && request.fps !== undefined) {
    managed.liveViewFps.set(issuedGrant.grantId, request.fps);
  }

  const ticket =
    ticketTtlMs !== undefined
      ? buildLoopbackTicket(auth, leaseId, issuedGrant.grantId, publicOrigin, ticketTtlMs)
      : undefined;
  const reply: Contracts.ControlIssueReply = {
    grant: issuedGrant,
    endpoint,
    ...(ticket ? { ticket } : {}),
  };
  if (idempotencyKey) {
    managed.issuedByIdempotency.set(idempotencyKey, { argsHash, reply });
  }
  return { status: 201, reply };
}

export async function handleControl(ctx: Lease.LeaseContext, params: ControlParams): Promise<ControlReply> {
  const { leaseId, generation, grant, request } = params;
  const managed = ownedLease(ctx, leaseId, grant.principalId);
  if (Lease.isLeaseEndedOrEnding(managed) || Date.now() > managed.acquired.deadlineMs) {
    throw new DaemonHttpError(410, "lease_expired", "lease_ended");
  }
  if (!managed.readySettled || !managed.readyLease || !managed.runtime) {
    throw new DaemonHttpError(409, "lease_not_ready", "lease_still_starting");
  }
  const currentGen = ctx.generationOf(managed);
  if (generation !== currentGen) {
    throw new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  const { auth } = ctx;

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
        reply: {
          grant: replayed,
          meta: managed.opLane.buildMetaDelta(managed.runtime),
          secretsSupported: Boolean(ctx.backend.leaseSecrets),
        },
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
      reply: {
        grant: sessionGrant,
        meta: managed.opLane.buildMetaDelta(managed.runtime),
        secretsSupported: Boolean(ctx.backend.leaseSecrets),
      },
    };
  }

  if (grant.scope !== "session" || grant.grantId !== managed.attachedSessionGrantId) {
    throw new DaemonHttpError(403, "forbidden", "requires_attached_session_grant");
  }

  if (request.op === "issue") {
    return handleIssue(ctx, managed, currentGen, { ...params, request });
  }

  // revoke: fence the grant's writes first, then close its channels. If closing fails the fence holds, the
  // session stays paused and the same call can be repeated.
  const { writers } = managed.runtime;
  writers.fence(request.grantId);
  try {
    if (failOnce("revoke_error")) throw new Error("injected revoke failure");
    writers.revoke(request.grantId);
  } catch {
    throw new DaemonHttpError(503, "service_unavailable", "revoke_incomplete", 250, { retryable: true });
  }
  const revoked = auth.revokeGrant(leaseId, request.grantId);
  Lease.evictLeaseGrant(managed, request.grantId, "revoked");
  if (!revoked) {
    throw new DaemonHttpError(404, "not_found", "grant_not_found");
  }
  return { status: 204 };
}
