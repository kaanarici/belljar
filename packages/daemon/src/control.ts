// SPDX-License-Identifier: Apache-2.0
// What an owner's token is traded for: a session, a live view, a CDP endpoint. And taking those back.
import { CdpGateway } from "@belljar/bridge";
import type * as Contracts from "@belljar/contracts";
import {
  canonicalWireJson,
  HTTP_V1_ROUTES,
  HttpError,
  isLoopbackHost,
  ReviewTooLongError,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import { exceeds, forbidden, lower } from "./auth.ts";
import type { Grant } from "./grants.ts";
import type { Lease } from "./lease.ts";
import { type LeaseManager, staleGeneration } from "./leases.ts";

type Issue = Extract<Contracts.ControlRequest, { op: "issue" }>;
type Reply =
  | { readonly status: 200; readonly reply: Contracts.ControlAttachReply }
  | { readonly status: 201; readonly reply: Contracts.ControlIssueReply }
  | { readonly status: 204; readonly reply?: undefined };

/** Where this daemon is reached from outside. */
export interface Outside {
  readonly origin: string;
}

function attach(
  manager: LeaseManager,
  lease: Lease,
  by: Grant,
  capability: Contracts.ControlCapability,
): Reply {
  const { running } = lease;
  if (!running) throw new HttpError(409, "lease_not_ready", "lease_still_starting");
  if (by.scope !== "owner_bootstrap") throw forbidden("attach_requires_owner_bootstrap_grant");
  if (exceeds(capability, by.capability)) throw forbidden("capability_exceeds_ceiling");
  if (lease.session && lease.session.capability !== capability)
    throw new HttpError(409, "owner_conflict", "incompatible_reattach_capability");
  if (lease.session && !manager.grants.live(lease.session.grantId)) throw forbidden("attached_grant_revoked");
  const { leaseId, principalId, generation, expiresAtMs } = by;
  lease.session ??= manager.grants.issue({
    leaseId,
    generation,
    principalId,
    scope: "session",
    capability,
    expiresAtMs,
  });
  const reply = {
    grant: manager.grants.toWire(lease.session),
    meta: lease.ops.meta(running.runtime),
    secretsSupported: lease.browser.vault !== undefined,
  };
  return { status: 200, reply };
}

function endpointFor(request: Issue, leaseId: string, origin: string): Contracts.ControlEndpoint {
  const live = HTTP_V1_ROUTES.leaseLive(leaseId);
  return request.scope === "live_view"
    ? {
        scope: "live_view",
        mode: request.mode ?? "watch",
        url: `${origin}${live}`,
        livePath: live,
        streamPath: HTTP_V1_ROUTES.leaseLiveStream(leaseId),
        framePath: HTTP_V1_ROUTES.leaseLiveFrame(leaseId),
        inputPath: HTTP_V1_ROUTES.leaseLiveInput(leaseId),
      }
    : {
        scope: request.scope,
        cdpBasePath: HTTP_V1_ROUTES.leaseCdpBase(leaseId),
        discoveryPath: HTTP_V1_ROUTES.leaseCdpVersion(leaseId),
        wsPath: HTTP_V1_ROUTES.leaseCdpWs(leaseId),
      };
}

/** How much of the session the issued token is good for. */
function capabilityFor(request: Issue, by: Grant): Contracts.ControlCapability {
  if (request.scope === "cdp_observer") return "read";
  if (request.scope === "live_view") {
    if (request.mode !== "interactive") return "read";
    if (by.capability === "read") throw forbidden("interactive_requires_interact");
    return lower("interact", by.capability);
  }
  if (by.capability !== "full") throw forbidden("capability_requires_full");
  if (request.extensions?.length) throw forbidden("extension_confinement_unavailable");
  return "full";
}

/** Keeps the session, and the tokens that end with it, for the whole review. */
function extendForReview({ browser, maxTtlMs, owner, session }: Lease, untilMs: number): void {
  const { deadlineMs } = browser.spec;
  try {
    browser.extendForReview(untilMs, maxTtlMs);
  } catch (error) {
    if (!(error instanceof ReviewTooLongError)) throw error;
    const { reason, message } = error;
    throw new HttpError(400, "bad_request", reason, undefined, { message });
  }
  for (const grant of [owner, session])
    if (grant?.expiresAtMs === deadlineMs) grant.expiresAtMs = browser.spec.deadlineMs;
}

function issue(
  manager: LeaseManager,
  lease: Lease,
  by: Grant,
  request: Issue,
  idempotencyKey: string | undefined,
  { origin }: Outside,
): Reply {
  const { grants } = manager;
  const { leaseId, principalId, generation } = by;
  const ticketTtlMs = request.scope === "live_view" ? undefined : request.ticketTtlMs;
  // A ticket travels in a URL, so it only ever works on this machine.
  if (ticketTtlMs !== undefined && !isLoopbackHost(new URL(origin).hostname))
    throw forbidden("loopback_ticket_requires_loopback");
  const asked = canonicalWireJson(request);
  let issued = idempotencyKey ? lease.issued.get(idempotencyKey) : undefined;
  if (issued && issued.asked !== asked)
    throw new HttpError(409, "idempotency_conflict", "issue_args_mismatch");
  if (issued && !grants.live(issued.grant.grantId)) throw forbidden("grant_revoked");
  if (!issued) {
    const capability = capabilityFor(request, by);
    const isReview = request.scope === "live_view" && request.mode === "interactive";
    const { ttlMs = isReview ? WIRE_LIMITS.DEFAULT_REVIEW_MS : Number.POSITIVE_INFINITY } = request;
    const untilMs = Date.now() + ttlMs;
    if (isReview) extendForReview(lease, untilMs);
    const grant = grants.issue({
      leaseId,
      generation,
      principalId,
      scope: request.scope,
      capability,
      expiresAtMs: Math.min(by.expiresAtMs, untilMs),
      fps: request.scope === "live_view" ? request.fps : undefined,
      // The person was asked, and may still come.
      onOver:
        request.scope === "live_view" && request.mode === "interactive"
          ? lease.running?.control.use()
          : undefined,
      ...(request.scope === "cdp_owner"
        ? { compatibility: request.compatibility ?? "quiet", issuerGrantId: by.grantId }
        : {}),
    });
    issued = { asked, grant, endpoint: endpointFor(request, leaseId, origin) };
    if (idempotencyKey) lease.issued.set(idempotencyKey, issued);
  }
  const reply: Contracts.ControlIssueReply = {
    grant: grants.toWire(issued.grant),
    endpoint: issued.endpoint,
  };
  if (ticketTtlMs !== undefined) {
    const { token, expiresAtMs } = grants.issueTicket(issued.grant, ticketTtlMs);
    const query = `?ticket=${encodeURIComponent(token)}`;
    reply.ticket = {
      token,
      expiresAtMs,
      discoveryUrl: `${origin}${HTTP_V1_ROUTES.leaseCdpBase(leaseId)}${query}`,
      wsUrl: `${origin.replace(/^http/, "ws")}${HTTP_V1_ROUTES.leaseCdpWs(leaseId)}${query}`,
    };
  }
  return { status: 201, reply };
}

export function handleControl(
  manager: LeaseManager,
  by: Grant,
  generation: number,
  request: Contracts.ControlRequest,
  idempotencyKey: string | undefined,
  outside: Outside,
): Reply | Promise<Reply> {
  const { leaseId, principalId, grantId: credentialId } = by;
  const { managed: lease, runtime } = manager.running(leaseId, by);
  if (generation !== lease.browser.generation) throw staleGeneration();
  const record = (event: "auth.grant_issued" | "auth.grant_revoked", grant: Partial<Grant>) => {
    const meta = { scope: grant.scope, capability: grant.capability };
    const { grantId: resourceId } = grant;
    manager.options.audit.record({
      event,
      principalId,
      credentialId,
      leaseId,
      resourceId,
      outcome: "ok",
      meta,
    });
  };
  if (request.op === "attach") {
    const attached = attach(manager, lease, by, request.capability);
    record("auth.grant_issued", lease.session ?? {});
    return attached;
  }
  if (by.grantId !== lease.session?.grantId) throw forbidden("requires_attached_session_grant");
  if (request.op === "issue") {
    const issued = issue(manager, lease, by, request, idempotencyKey, outside);
    if (issued.reply) record("auth.grant_issued", issued.reply.grant);
    return issued;
  }
  const { grantId, takeBack = false } = request;
  const isBack = takeBack && runtime.writers.handBack(grantId);
  // Its time may have run out before whoever lent control asked for it.
  const wasLive = manager.grants.revoke(leaseId, grantId);
  if (!wasLive && !takeBack) throw new HttpError(404, "not_found", "grant_not_found");
  runtime.writers.revoke(grantId);
  if (wasLive) record("auth.grant_revoked", { grantId });
  if (isBack) return runtime.takeBack().then(() => ({ status: 204 }));
  return { status: 204 };
}

/** The CDP endpoint of a grant, opened on first use and shared by all its sockets. */
export async function gatewayFor(manager: LeaseManager, leaseId: string, grant: Grant): Promise<CdpGateway> {
  const { managed: lease, control, runtime } = manager.running(leaseId, grant);
  const isOwner = grant.scope === "cdp_owner";
  const refusal = () => {
    if (lease.isOver) return { code: WS_CLOSE_CODES.LEASE_ENDED, reason: "lease_ended" };
    if (manager.grants.live(grant.grantId)) return undefined;
    const code = grant.ended === "revoked" ? WS_CLOSE_CODES.SCOPE_OR_REVOKED : WS_CLOSE_CODES.LEASE_ENDED;
    return { code, reason: `grant_${grant.ended ?? "expired"}` };
  };
  let opening = lease.gateways.get(grant.grantId);
  if (!opening) {
    opening = CdpGateway.open({
      control,
      role: isOwner ? "owner" : "observer",
      allowRawRuntimeEnable: isOwner && grant.compatibility === "playwright",
      writerId: grant.grantId,
      writerIssuer: grant.issuerGrantId,
      allowedDownloadDir: runtime.downloadDirectory ?? undefined,
      refusal,
    });
    lease.gateways.set(grant.grantId, opening);
    opening.catch(() => lease.gateways.delete(grant.grantId));
  }
  const gateway = await opening;
  const refused = refusal();
  if (!refused) return gateway;
  gateway.close(refused.code, refused.reason);
  throw new HttpError(410, "lease_expired", refused.reason);
}
