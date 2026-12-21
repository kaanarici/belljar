import type { ArtifactStore } from "@belljar/contracts";
import type { AuditService, AuditSqlClient } from "@belljar/contracts/audit";
import type { ControlStore } from "@belljar/contracts/control-store";
import type { CreateIntentStore, CreateIntentStoreOptions } from "./intent-rules.ts";
import type { FleetNodeConfig } from "./placement.ts";
import type { RouteTokenKeyring } from "./route-token.ts";
export interface RoutedOwner {
  readonly nodeId: string;
  readonly bootId: string;
  readonly leaseId: string;
  readonly origin: URL;
}

export interface FleetRouterOptions {
  nodes: readonly FleetNodeConfig[];
  keyring?: RouteTokenKeyring;
  routeSecret?: string;
  intentStore?: CreateIntentStore;
  intentsDbPath?: string;
  intentStoreOptions?: CreateIntentStoreOptions;
  /**
   * Optional service token used by the router to authenticate to daemons with an
   * HMAC-signed `X-Belljar-Principal` header instead of forwarding raw client API keys.
   */
  nodeServiceToken?: string;
  /**
   * Explicit opt-in allowing plaintext `http://` to non-loopback node origins.
   * Disabled by default (only `https://` or loopback `http://` is permitted).
   */
  allowInsecureNodeTransport?: boolean;
  pollIntervalMs?: number;
  staleAfterMs?: number;
  probeTimeoutMs?: number;
  createTimeoutMs?: number;
  maxSpilloverHosts?: number;
  handleHorizonMs?: number;
  /** Unique identifier for this router replica (used as reconciler `claimOwner`). */
  routerId?: string;
  /**
   * Periodic stale-pending reconciliation interval in milliseconds.
   * Enabled automatically (`DEFAULT_RECONCILE_INTERVAL_MS`) when `intentStore`
   * supports `claimStalePendingIntents`. Pass `0` to disable.
   */
  reconcileIntervalMs?: number;
  /** Age in milliseconds before an untouched `pending` intent is reclaimed. */
  reconcileStaleAfterMs?: number;
  /** Duration in milliseconds of a reconciler's durable fenced claim lease. */
  reconcileClaimTtlMs?: number;
  /** Max stale pending intents claimed per reconciliation pass. */
  reconcileBatchSize?: number;
  fetch?: typeof globalThis.fetch;
  /** Optional audit service; defaults to an owned `AuditService` (backed by Postgres when `postgresClient` is set). */
  auditService?: AuditService;
  /** Optional Postgres client backing the default `AuditService` when `auditService` is omitted. */
  postgresClient?: AuditSqlClient;
  /** Optional artifact store forwarded to the default `AuditService` for audit export. */
  artifactStore?: ArtifactStore;
  /** Optional durable control store for webhooks, DLQ and graduated-read plans. */
  controlStore?: ControlStore;
  /** Optional 32-byte AES-256-GCM key forwarded when defaulting to `PostgresControlStore`. */
  controlEncryptionKey?: Uint8Array;
}
