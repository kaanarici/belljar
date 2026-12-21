// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import { isLoopbackHost, type WebhookEvent, type WebhookOptions, WebhookRegistry } from "@belljar/contracts";
import type { AuthenticatedPrincipal, PlaceResult } from "./node-client.ts";
import { extractBearer, makeRouterError } from "./proxy.ts";

type Owner = { principal: string; credentialId?: string; handle: string; terminal: boolean };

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
    info: { principalId: string; credentialId?: string; leaseId: string },
  ) => void;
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

/** Observe only this router's placements. A handle by itself does not authenticate the caller. */
export class FleetWebhooks extends WebhookRegistry {
  private readonly owners = new Map<string, Owner>();
  private readonly intents = new Map<string, Owner>();
  private readonly policy: FleetWebhookOptions["webhookPolicy"];
  private readonly maxIntents: number;
  private readonly onLeaseEvent: FleetWebhookOptions["onLeaseEvent"];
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
    this.hasControlStore = options.controlStore !== undefined;
  }

  override hydrate(): Promise<number> {
    this.hydration ??= super.hydrate().catch((error: unknown) => {
      this.hydration = undefined;
      throw error;
    });
    return this.hydration;
  }

  override emit(principal: string, event: WebhookEvent, leaseId: string): void {
    if (this.hasControlStore && !this.hydration) {
      void this.hydrate().catch((error: unknown) => {
        debuglog("belljar")(`webhooks: lazy hydrate failed: ${String(error)}`);
      });
    }
    super.emit(principal, event, leaseId);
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

  /** Terminal intents go first; a live one is evicted only when every tracked intent is live. */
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
    if (this.intents.size >= this.maxIntents) this.evictOne();
    const owner: Owner = { principal, credentialId: actor.credentialId, handle, terminal: false };
    this.intents.set(intent, owner);
    this.owners.set(handle, owner);
    if (acquired.deadlineMs <= Date.now() || (status.retirement && !status.failureCode)) {
      owner.terminal = true;
      return;
    }
    this.emit(principal, "lease.created", handle);
    this.onLeaseEvent?.("lease.created", {
      principalId: principal,
      credentialId: actor.credentialId,
      leaseId: handle,
    });
    if (status.failureCode) this.finish(owner, "lease.lost");
  }

  private finish(owner: Owner, event: "lease.ended" | "lease.lost") {
    if (owner.terminal) return;
    owner.terminal = true;
    this.emit(owner.principal, event, owner.handle);
    this.onLeaseEvent?.(event, {
      principalId: owner.principal,
      credentialId: owner.credentialId,
      leaseId: owner.handle,
    });
  }

  observeResponse(principal: string, handle: string, response: Response): void {
    if (response.ok && response.headers.get("x-belljar-recording-event") === "recording.ready") {
      this.emit(principal, "recording.ready", handle);
    }
  }

  // Consume only the daemon's transition headers. Never buffer or parse the response body.
  observeOps(handle: string, path: string, send: typeof fetch): typeof fetch {
    const owner = this.owners.get(handle);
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
  ) {
    const owner = this.owners.get(handle);
    if (!owner || owner.terminal || (actor && owner.principal !== actor.principalId)) return;
    if (deleted && response.ok) this.finish(owner, "lease.ended");
    // Grant expiry also returns 410. Only API-key status/delete or confirmed boot loss
    // can establish that the lease itself was lost.
    if (response.status === 410 && (actor || bootChanged)) this.finish(owner, "lease.lost");
  }

  override close() {
    this.owners.clear();
    this.intents.clear();
    return super.close();
  }
}
