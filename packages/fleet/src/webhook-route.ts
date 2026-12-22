// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { debuglog } from "node:util";
import { isLoopbackHost, type WebhookEvent, type WebhookOptions, WebhookRegistry } from "@belljar/contracts";
import type { CreateIntentStore, PlacedLease } from "./intent-rules.ts";
import type { AuthenticatedPrincipal, PlaceResult } from "./node-client.ts";
import { extractBearer, makeRouterError } from "./proxy.ts";

type Owner = {
  intent: string;
  principal: string;
  credentialId?: string;
  handle: string;
  leaseId: string;
  terminal: boolean;
};

/**
 * One identity per lease transition, whichever replica reports it. `ended` and `lost` share one, so a
 * lease has a single terminal event: the first reported.
 */
const leaseEventId = (kind: "created" | "terminal", { principal, leaseId }: Owner) =>
  createHash("sha256")
    .update(JSON.stringify([kind, principal, leaseId]))
    .digest("hex")
    .slice(0, 32);

/** The same egress fields a daemon API key carries; webhook URLs must pass them like any other egress. */
export interface FleetWebhookPolicy {
  readonly allowPublicInternet: boolean;
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly allowLoopbackOrigins?: ReadonlySet<string>;
  readonly allowAnyLoopback?: boolean;
}

export interface FleetWebhookOptions extends WebhookOptions {
  /**
   * The caller's egress policy. The router cannot see node-side key policy, so without this hook
   * every registration is refused rather than letting a barred key reach any public host.
   */
  readonly webhookPolicy?: (actor: AuthenticatedPrincipal) => FleetWebhookPolicy | undefined;
  /** Placement intents tracked for terminal events (default 4,096). */
  readonly maxTrackedIntents?: number;
  /** Called on lease lifecycle transitions (audit hook), even when no webhooks are registered. */
  readonly onLeaseEvent?: (
    event: "lease.created" | "lease.ended" | "lease.lost",
    info: { eventId: string; principalId: string; credentialId?: string; leaseId: string },
  ) => void;
  /** Names the owner of a lease this router never saw, so its loss is still reported. */
  readonly findLeaseOwner?: CreateIntentStore["findLeaseOwner"];
}

/** Mirrors the daemon's webhook route check. */
export function webhookPermits(policy: FleetWebhookPolicy) {
  return ({ hostname, origin }: URL): boolean => {
    if (isLoopbackHost(hostname))
      return (
        policy.allowAnyLoopback === true ||
        (policy.allowLoopbackOrigins?.has(origin) ?? policy.allowPublicInternet)
      );
    return policy.allowedOrigins?.has(origin) ?? policy.allowPublicInternet;
  };
}

/**
 * Lease events seen by this router. Replicas share no memory: each event carries a stable id and the
 * shared stores drop repeats. A handle by itself does not authenticate the caller.
 */
export class FleetWebhooks extends WebhookRegistry {
  private readonly owners = new Map<string, Owner>();
  private readonly intents = new Map<string, Owner>();
  private readonly policy: FleetWebhookOptions["webhookPolicy"];
  private readonly maxIntents: number;
  private readonly onLeaseEvent: FleetWebhookOptions["onLeaseEvent"];
  private readonly findLeaseOwner: FleetWebhookOptions["findLeaseOwner"];
  /** Losses already looked up, so a client polling a lost lease costs one query. */
  private readonly lossLookups = new Set<string>();
  private readonly hasControlStore: boolean;
  private hydration?: Promise<number>;
  /** Intents dropped at the cap; `evictedLive` counts those whose terminal event can no longer fire. */
  evictions = 0;
  evictedLive = 0;

  constructor(options: FleetWebhookOptions) {
    super({
      allowLoopbackWebhooks: options.allowLoopbackWebhooks,
      webhookTimeoutMs: options.webhookTimeoutMs,
      onMutation: options.onMutation,
      controlStore: options.controlStore,
      dlqPollIntervalMs: options.dlqPollIntervalMs,
      maxAttempts: options.maxAttempts,
      retryBackoffMs: options.retryBackoffMs,
      claimOwner: options.claimOwner,
    });
    this.policy = options.webhookPolicy;
    this.maxIntents = options.maxTrackedIntents ?? 4096;
    this.onLeaseEvent = options.onLeaseEvent;
    this.findLeaseOwner = options.findLeaseOwner;
    this.hasControlStore = options.controlStore !== undefined;
  }

  override hydrate(): Promise<number> {
    this.hydration ??= super.hydrate().catch((error: unknown) => {
      this.hydration = undefined;
      throw error;
    });
    return this.hydration;
  }

  override emit(principal: string, event: WebhookEvent, leaseId: string, eventId?: string): void {
    if (this.hasControlStore && !this.hydration) {
      void this.hydrate().catch((error: unknown) => {
        debuglog("belljar")(`webhooks: lazy hydrate failed: ${String(error)}`);
      });
    }
    super.emit(principal, event, leaseId, eventId);
  }

  isTracked(handle: string): boolean {
    return this.owners.has(handle);
  }

  async route(
    req: Request,
    requestId: string,
    authenticate: (token: string | undefined) => AuthenticatedPrincipal | null,
  ) {
    const actor = authenticate(extractBearer(req));
    if (!actor) return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
    const policy = this.policy?.(actor);
    if (req.method === "POST" && new URL(req.url).pathname === "/v1/webhooks" && !policy)
      return makeRouterError(403, "forbidden", requestId, { reason: "webhook_egress_policy_required" });
    if (this.hasControlStore) await this.hydrate();
    return this.handle(req, actor.principalId, requestId, policy ? webhookPermits(policy) : () => false);
  }

  /** The owner behind `handle`, moved to the back of the eviction order: a day-long session stays tracked in use. */
  private ownerOf(handle: string): Owner | undefined {
    const owner = this.owners.get(handle);
    if (owner && this.intents.get(owner.intent) === owner) {
      this.intents.delete(owner.intent);
      this.intents.set(owner.intent, owner);
    }
    return owner;
  }

  /** Terminal intents go first; a live one, the longest unused, only when every tracked intent is live. */
  private evictOne() {
    let victim: [string, Owner] | undefined;
    for (const entry of this.intents)
      if (entry[1].terminal) {
        victim = entry;
        break;
      }
    victim ??= this.intents.entries().next().value;
    if (!victim) return;
    this.intents.delete(victim[0]);
    if (this.owners.get(victim[1].handle) === victim[1]) this.owners.delete(victim[1].handle);
    this.evictions++;
    if (!victim[1].terminal) this.evictedLive++;
  }

  placed(actor: AuthenticatedPrincipal, key: string, result: PlaceResult) {
    const principal = actor.principalId;
    const intent = JSON.stringify([principal, actor.credentialId, key]);
    const previous = this.intents.get(intent);
    if (!result.ok) {
      if (previous && result.code === "lease_lost") this.finish(previous, "lease.lost");
      return;
    }
    const { handle, status, acquired } = result.reply;
    const known = this.owners.get(handle);
    if (known) {
      if (known.principal === principal && status.failureCode) this.finish(known, "lease.lost");
      return;
    }
    if (previous) this.owners.delete(previous.handle);
    const owner = this.track(intent, actor, handle, acquired.leaseId);
    if (acquired.deadlineMs <= Date.now() || (status.retirement && !status.failureCode)) {
      owner.terminal = true;
      return;
    }
    this.report(owner, "lease.created");
    if (status.failureCode) this.finish(owner, "lease.lost");
  }

  private track(intent: string, actor: AuthenticatedPrincipal, handle: string, leaseId: string): Owner {
    if (this.intents.size >= this.maxIntents) this.evictOne();
    const { principalId: principal, credentialId } = actor;
    const owner: Owner = { intent, principal, credentialId, handle, leaseId, terminal: false };
    this.intents.set(intent, owner);
    this.owners.set(handle, owner);
    return owner;
  }

  private report(owner: Owner, event: "lease.created" | "lease.ended" | "lease.lost") {
    const eventId = leaseEventId(event === "lease.created" ? "created" : "terminal", owner);
    this.emit(owner.principal, event, owner.handle, eventId);
    this.onLeaseEvent?.(event, {
      eventId,
      principalId: owner.principal,
      credentialId: owner.credentialId,
      leaseId: owner.leaseId,
    });
  }

  private finish(owner: Owner, event: "lease.ended" | "lease.lost") {
    if (owner.terminal) return;
    owner.terminal = true;
    this.report(owner, event);
  }

  observeResponse(principal: string, handle: string, response: Response): void {
    if (response.ok && response.headers.get("x-belljar-recording-event") === "recording.ready") {
      this.emit(principal, "recording.ready", handle);
    }
  }

  // Consume only the daemon's transition headers. Never buffer or parse the response body.
  observeOps(handle: string, path: string, send: typeof fetch): typeof fetch {
    const owner = this.ownerOf(handle);
    if (!owner || owner.terminal || (path !== "/ops" && path !== "/live/recording/stop")) return send;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      if (path === "/ops") {
        const event = response.headers.get("x-belljar-handoff-event");
        if (response.ok && (event === "handoff.paused" || event === "handoff.resumed"))
          this.emit(owner.principal, event, handle);
      } else {
        this.observeResponse(owner.principal, handle, response);
      }
      return response;
    }) as typeof fetch;
  }

  observed(
    handle: string,
    response: Response,
    deleted: boolean,
    actor: AuthenticatedPrincipal | null,
    bootChanged: boolean,
    lease: PlacedLease,
  ) {
    // Another replica, or this one before a restart, may have placed the lease. A 200 DELETE is the
    // daemon confirming that this actor owned it.
    const owner =
      this.ownerOf(handle) ??
      (deleted && response.ok && actor
        ? this.track(JSON.stringify([handle]), actor, handle, lease.leaseId)
        : undefined);
    // Grant expiry also returns 410. Only API-key status/delete or confirmed boot loss
    // can establish that the lease itself was lost.
    const lost = response.status === 410 && (actor !== null || bootChanged);
    if (!owner) {
      if (lost) void this.reportUnseenLoss(handle, actor, lease);
      return;
    }
    if (owner.terminal || (actor && owner.principal !== actor.principalId)) return;
    if (deleted && response.ok) this.finish(owner, "lease.ended");
    if (lost) this.finish(owner, "lease.lost");
  }

  /** A 410 does not say whose lease it was, and the caller may not own it: only the intent store decides. */
  private async reportUnseenLoss(handle: string, actor: AuthenticatedPrincipal | null, lease: PlacedLease) {
    const lookup = JSON.stringify([handle, actor?.principalId]);
    if (!this.findLeaseOwner || this.lossLookups.has(lookup)) return;
    if (this.lossLookups.size >= this.maxIntents) this.lossLookups.clear();
    this.lossLookups.add(lookup);
    try {
      const owner = await this.findLeaseOwner(lease);
      if (!owner || this.owners.has(handle) || (actor && actor.principalId !== owner.principalId)) return;
      this.finish(this.track(JSON.stringify([handle]), owner, handle, lease.leaseId), "lease.lost");
    } catch (error) {
      this.lossLookups.delete(lookup);
      debuglog("belljar")(`webhooks: could not look up the owner of a lost lease: ${String(error)}`);
    }
  }

  override close() {
    this.owners.clear();
    this.intents.clear();
    return super.close();
  }
}
