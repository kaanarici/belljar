// SPDX-License-Identifier: Apache-2.0
import { type WebhookOptions, WebhookRegistry } from "@belljar/contracts";
import type { AuthenticatedPrincipal, PlaceResult } from "./node-client.ts";
import { extractBearer, makeRouterError } from "./proxy.ts";

type Owner = { principal: string; handle: string; terminal: boolean };

/** Observe only this router's placements. A handle by itself does not authenticate the caller. */
export class FleetWebhooks extends WebhookRegistry {
  private readonly owners = new Map<string, Owner>();
  private readonly intents = new Map<string, Owner>();

  constructor(options: WebhookOptions) {
    super({
      allowLoopbackWebhooks: options.allowLoopbackWebhooks,
      webhookTimeoutMs: options.webhookTimeoutMs,
    });
  }

  route(
    req: Request,
    requestId: string,
    authenticate: (token: string | undefined) => AuthenticatedPrincipal | null,
  ) {
    const actor = authenticate(extractBearer(req));
    if (!actor) return makeRouterError(401, "unauthorized", requestId, { reason: "invalid_api_key" });
    return this.handle(req, actor.principalId, requestId);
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
    if (this.intents.size >= 4096) {
      const oldest = this.intents.entries().next().value;
      if (oldest) {
        this.intents.delete(oldest[0]);
        this.owners.delete(oldest[1].handle);
      }
    }
    const owner = { principal, handle, terminal: false };
    this.intents.set(intent, owner);
    this.owners.set(handle, owner);
    if (acquired.deadlineMs <= Date.now() || (status.retirement && !status.failureCode)) {
      owner.terminal = true;
      return;
    }
    this.emit(principal, "lease.created", handle);
    if (status.failureCode) this.finish(owner, "lease.lost");
  }

  private finish(owner: Owner, event: "lease.ended" | "lease.lost") {
    if (owner.terminal) return;
    owner.terminal = true;
    this.emit(owner.principal, event, owner.handle);
  }

  // Consume only the daemon's transition header. Never buffer or parse the op body.
  observeOps(handle: string, path: string, send: typeof fetch): typeof fetch {
    const owner = this.owners.get(handle);
    if (!owner || owner.terminal || path !== "/ops") return send;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      const event = response.headers.get("x-belljar-handoff-event");
      if (response.ok && (event === "handoff.paused" || event === "handoff.resumed"))
        this.emit(owner.principal, event, handle);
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
