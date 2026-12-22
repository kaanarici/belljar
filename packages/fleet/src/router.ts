// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { debuglog } from "node:util";
import { type AccessAuditLog, type CreateLease, WIRE_LIMITS } from "@belljar/contracts";
import { AuditService, PostgresAuditStore } from "@belljar/contracts/audit";
import { type ControlStore, PostgresControlStore } from "@belljar/contracts/control-store";
import type { GraduatedReadTarget } from "./graduated-reads.ts";
import { createIngressAuthenticator } from "./ingress-auth.ts";
import type { CreateIntentStore } from "./intent-rules.ts";
import { SqliteCreateIntentStore } from "./intents.ts";
import { LeasePlacement } from "./lease-placement.ts";
import {
  type AuthenticatedPrincipal,
  assertNodeTransportSecurity,
  NodeClient,
  type PlaceResult,
} from "./node-client.ts";
import { NodePlacementPool } from "./placement.ts";
import * as Reconciler from "./reconciler.ts";
import * as RouteToken from "./route-token.ts";
import type { FleetRouterOptions, RoutedOwner } from "./router-config.ts";
import {
  type FleetRouterMetricsSnapshot,
  type RouterServeOptions,
  serveFleetRouter,
} from "./router-server.ts";
import { type FleetWebhookOptions, FleetWebhooks } from "./webhook-route.ts";

export type { FleetAuthTokenConfig } from "./ingress-auth.ts";
export {
  type AuthenticatedPrincipal,
  assertNodeTransportSecurity,
  isLoopbackNodeOrigin,
  type PlaceResult,
} from "./node-client.ts";
export {
  DEFAULT_RECONCILE_BATCH_SIZE,
  DEFAULT_RECONCILE_CLAIM_TTL_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_RECONCILE_STALE_AFTER_MS,
} from "./reconciler.ts";
export type { FleetRouterOptions, RoutedOwner } from "./router-config.ts";
export {
  DEFAULT_WS_CONNECT_TIMEOUT_MS,
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  DEFAULT_WS_MAX_PREOPEN_BYTES,
  DEFAULT_WS_MAX_PREOPEN_FRAMES,
  type FleetRouterMetricsSnapshot,
} from "./router-server.ts";
export function generateDefaultRouterId(): string {
  return `${osHostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
}
export class FleetRouter {
  readonly routerId: string;
  readonly pool: NodePlacementPool;
  readonly intentStore: CreateIntentStore;
  private readonly ownsIntentStore: boolean;
  private readonly keyring: RouteToken.RouteTokenKeyring;
  private readonly nodes: NodeClient;
  private readonly reconcileIntervalMs: number;
  private readonly reconcileStaleAfterMs: number;
  private readonly reconcileClaimTtlMs: number;
  private readonly reconcileBatchSize: number;
  private reconcileTimer?: ReturnType<typeof setTimeout>;
  private reconcilingPromise: Promise<number> | null = null;
  private closed = false;

  private readonly placement: LeasePlacement;
  private readonly handleHorizonMs: number;
  private readonly nodeIds: readonly string[];
  readonly auditService: AuditService;
  private readonly ownsAuditService: boolean;
  readonly controlStore?: ControlStore;
  readonly webhooks: FleetWebhooks;
  constructor(options: FleetRouterOptions & FleetWebhookOptions) {
    assertNodeTransportSecurity(options.nodes, Boolean(options.allowInsecureNodeTransport));

    if (options.keyring) {
      RouteToken.validateRouteKeyring(options.keyring);
      this.keyring = options.keyring;
    } else if (options.routeSecret !== undefined) {
      this.keyring = RouteToken.createRouteKeyring(options.routeSecret);
    } else {
      throw new Error(
        "FleetRouter requires an explicit keyring or routeSecret (at least 32 bytes); refusing implicit random key",
      );
    }

    if (options.intentStore) {
      this.intentStore = options.intentStore;
      this.ownsIntentStore = false;
    } else if (options.intentsDbPath && options.intentsDbPath.trim().length > 0) {
      this.intentStore = new SqliteCreateIntentStore(options.intentsDbPath, options.intentStoreOptions);
      this.ownsIntentStore = true;
    } else {
      throw new Error(
        "FleetRouter requires an explicit intentStore or intentsDbPath; refusing implicit per-process memory store",
      );
    }

    this.routerId = options.routerId?.trim() || generateDefaultRouterId();
    if (options.auditService) {
      this.auditService = options.auditService;
      this.ownsAuditService = false;
    } else {
      const store = options.postgresClient
        ? new PostgresAuditStore({ client: options.postgresClient })
        : undefined;
      this.auditService = new AuditService({
        nodeId: this.routerId,
        ...(store ? { store, ownsStore: false } : {}),
        ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
      });
      this.ownsAuditService = true;
    }
    if (options.controlStore) {
      this.controlStore = options.controlStore;
    } else if (options.postgresClient) {
      this.controlStore = new PostgresControlStore({
        client: options.postgresClient,
        ...(options.controlEncryptionKey ? { encryptionKey: options.controlEncryptionKey } : {}),
      });
    }
    this.webhooks = new FleetWebhooks({
      ...options,
      ...(this.controlStore ? { controlStore: this.controlStore } : {}),
      claimOwner: options.claimOwner ?? this.routerId,
      findLeaseOwner: (lease) => this.intentStore.findLeaseOwner?.(lease) ?? Promise.resolve(null),
      onMutation: (event, info) => {
        this.auditService.recordAsync({
          event,
          principalId: info.principalId,
          resourceId: info.webhookId,
          outcome: "ok",
          ...(info.url ? { meta: { origin: info.url } } : {}),
        });
        options.onMutation?.(event, info);
      },
      onLeaseEvent: (event, info) => {
        this.auditService.recordAsync({
          id: info.eventId,
          event,
          principalId: info.principalId,
          ...(info.credentialId ? { credentialId: info.credentialId } : {}),
          leaseId: info.leaseId,
          outcome: event === "lease.lost" ? "error" : "ok",
        });
        options.onLeaseEvent?.(event, info);
      },
    });
    const supportsReconcile = typeof this.intentStore.claimStalePendingIntents === "function";
    this.reconcileIntervalMs =
      options.reconcileIntervalMs !== undefined
        ? Math.max(0, Math.floor(options.reconcileIntervalMs))
        : supportsReconcile
          ? Reconciler.DEFAULT_RECONCILE_INTERVAL_MS
          : 0;
    this.reconcileStaleAfterMs = Math.max(
      1,
      Math.floor(options.reconcileStaleAfterMs ?? Reconciler.DEFAULT_RECONCILE_STALE_AFTER_MS),
    );
    this.reconcileClaimTtlMs = Math.max(
      100,
      Math.floor(options.reconcileClaimTtlMs ?? Reconciler.DEFAULT_RECONCILE_CLAIM_TTL_MS),
    );
    this.reconcileBatchSize = Math.max(
      1,
      Math.min(500, Math.floor(options.reconcileBatchSize ?? Reconciler.DEFAULT_RECONCILE_BATCH_SIZE)),
    );
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.handleHorizonMs = options.handleHorizonMs ?? WIRE_LIMITS.DEFAULT_DEDUP_HORIZON_MS;
    this.nodeIds = options.nodes.map((node) => node.nodeId);
    this.pool = new NodePlacementPool({
      nodes: options.nodes,
      pollIntervalMs: options.pollIntervalMs,
      staleAfterMs: options.staleAfterMs,
      probeTimeoutMs: options.probeTimeoutMs,
      fetch: fetchFn,
    });
    this.nodes = new NodeClient({
      pool: this.pool,
      fetch: fetchFn,
      createTimeoutMs: options.createTimeoutMs ?? 10_000,
      nodeServiceToken: options.nodeServiceToken?.trim(),
    });
    this.placement = new LeasePlacement(options, this.keyring, this.nodes, this.pool, this.intentStore);
  }

  start(): void {
    if (this.closed) return;
    this.pool.startPolling();
    this.startReconciler();
    if (this.controlStore) {
      void this.webhooks.hydrate().catch((error: unknown) => {
        debuglog("belljar")(`router: webhook hydrate failed: ${String(error)}`);
      });
    }
  }

  async ready(): Promise<void> {
    if (this.controlStore) await this.webhooks.hydrate();
  }

  private startReconciler(): void {
    if (
      this.closed ||
      this.reconcileTimer !== undefined ||
      this.reconcileIntervalMs <= 0 ||
      typeof this.intentStore.claimStalePendingIntents !== "function"
    ) {
      return;
    }
    const scheduleNext = () => {
      if (this.closed) return;
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = undefined;
        if (this.closed) return;
        void this.reconcileStalePendingOnce()
          .catch(() => 0)
          .finally(() => {
            scheduleNext();
          });
      }, this.reconcileIntervalMs);
      this.reconcileTimer.unref?.();
    };
    scheduleNext();
  }

  /**
   * Claims stale `pending` intents with `routerId` and resolves them fail-closed
   * using the mandatory `(incarnationId, claimOwner, claimToken)` fence.
   */
  async reconcileStalePendingOnce(nowMs = Date.now()): Promise<number> {
    if (
      this.closed ||
      this.placement.draining ||
      this.reconcilingPromise !== null ||
      typeof this.intentStore.claimStalePendingIntents !== "function"
    ) {
      return 0;
    }
    const run = Reconciler.reconcileStalePendingIntents(
      this.intentStore,
      {
        claimOwner: this.routerId,
        staleAfterMs: this.reconcileStaleAfterMs,
        claimTtlMs: this.reconcileClaimTtlMs,
        batchSize: this.reconcileBatchSize,
      },
      nowMs,
      () => this.closed,
    );
    this.reconcilingPromise = run;
    try {
      return await run;
    } finally {
      if (this.reconcilingPromise === run) {
        this.reconcilingPromise = null;
      }
    }
  }

  getMetricsSnapshot(): FleetRouterMetricsSnapshot {
    return this.placement.getMetricsSnapshot();
  }
  async place(
    actor: AuthenticatedPrincipal,
    idempotencyKey: string,
    spec: CreateLease,
    options: { bearerToken: string; waitMs?: number } = { bearerToken: "" },
  ): Promise<PlaceResult> {
    const result = await this.placement.place(actor, idempotencyKey, spec, options);
    this.webhooks.placed(actor, idempotencyKey, result);
    return result;
  }
  setDraining(draining: boolean): void {
    this.placement.draining = draining;
  }

  isDraining(): boolean {
    return this.placement.draining;
  }

  async isHealthy(): Promise<boolean> {
    if (this.placement.draining || !this.pool.reachedNode) return false;
    try {
      return await this.intentStore.isHealthy();
    } catch (error) {
      debuglog("belljar")(`router: intent store health check failed: ${String(error)}`);
      return false;
    }
  }

  /** Read-only: nodes whose last `/capacity` poll reported a live state and whose breaker is closed. */
  graduatedReadTargets(nowMs = Date.now()): GraduatedReadTarget[] {
    return this.nodeIds.flatMap((nodeId) => {
      const state = this.pool.getNodeCapacity(nodeId)?.state;
      const origin = this.pool.lookupNodeOrigin(nodeId);
      const live = state === "accepting" || state === "draining";
      return live && origin && !this.pool.isPlacementBreakerOpen(nodeId, nowMs) ? [{ nodeId, origin }] : [];
    });
  }

  /** Every configured node for the lease directory, including unhealthy and breaker-open ones. */
  directoryTargets(): { targets: GraduatedReadTarget[]; missing: string[] } {
    const targets: GraduatedReadTarget[] = [];
    const missing: string[] = [];
    for (const nodeId of this.nodeIds) {
      const origin = this.pool.lookupNodeOrigin(nodeId);
      if (origin) targets.push({ nodeId, origin });
      else missing.push(nodeId);
    }
    return { targets, missing };
  }

  directoryHandle(nodeId: string, bootId: string, leaseId: string, expiresAtMs: number) {
    return RouteToken.signRouteHandle(this.keyring, {
      nodeId,
      bootId,
      leaseId,
      exp: expiresAtMs + this.handleHorizonMs,
    });
  }

  buildDaemonAuthHeaders(actor: AuthenticatedPrincipal, rawClientBearer?: string): Record<string, string> {
    return this.nodes.authHeaders(actor, rawClientBearer);
  }

  /**
   * Verifies opaque HMAC-SHA256 route handle before allowlisted registry lookup.
   * Never trusts network addresses from tokens; no active session table is needed.
   */
  owner(handle: string, nowMs = Date.now()): RoutedOwner | null {
    const verified = RouteToken.verifyRouteHandle(this.keyring, handle, nowMs);
    if (!verified) return null;
    const origin = this.pool.lookupNodeOrigin(verified.nodeId);
    if (!origin) return null;
    return {
      nodeId: verified.nodeId,
      bootId: verified.bootId,
      leaseId: verified.leaseId,
      origin,
    };
  }

  private halt(): void {
    this.closed = true;
    if (this.reconcileTimer !== undefined) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.pool.stop();
  }

  stop(): void {
    this.halt();
    void this.webhooks.close();
    if (this.ownsAuditService) {
      void this.auditService.close();
    } else {
      void this.auditService.flush();
    }
    if (this.ownsIntentStore) {
      void this.intentStore.close();
    }
  }

  async close(): Promise<void> {
    this.halt();
    await this.webhooks.close();
    if (this.reconcilingPromise) {
      await this.reconcilingPromise.catch((error: unknown) => {
        debuglog("belljar")(`router: reconciler close failed: ${String(error)}`);
        return 0;
      });
    }
    if (this.ownsAuditService) {
      await this.auditService.close();
    } else {
      await this.auditService.flush();
    }
    if (this.ownsIntentStore) {
      await this.intentStore.close();
    }
  }
}

export interface FleetRouterServerOptions
  extends FleetRouterOptions,
    RouterServeOptions,
    FleetWebhookOptions {}

export interface FleetRouterServer {
  readonly router: FleetRouter;
  readonly auditService: AuditService;
  readonly auditLog: AccessAuditLog;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export function createFleetRouterServer(options: FleetRouterServerOptions): FleetRouterServer {
  // Fail-closed ingress auth is validated before the router opens its intent store or starts polling.
  const authenticateApiKey = createIngressAuthenticator(options);
  const router = new FleetRouter(options);
  router.start();
  return { router, ...serveFleetRouter(router, options, authenticateApiKey) };
}
