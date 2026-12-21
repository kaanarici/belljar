// SPDX-License-Identifier: Apache-2.0
// Durable control-plane records: webhook subscriptions, the delivery queue and DLQ, graduated-read plans.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { AuditSqlClient } from "./audit-types.ts";

export const WEBHOOK_EVENTS = [
  "lease.created",
  "lease.ended",
  "lease.lost",
  "handoff.paused",
  "handoff.resumed",
  "challenge.detected",
  "challenge.solved",
  "challenge.failed",
  "challenge.handoff_required",
  "recording.ready",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export interface CreateWebhook {
  url: string;
  events: readonly WebhookEvent[];
  secret?: string;
}
export interface Webhook extends Omit<CreateWebhook, "secret"> {
  id: string;
  createdAtMs: number;
}
export interface RegisteredWebhook {
  webhook: Webhook;
  secret: string;
}
export interface WebhookPayload {
  event: WebhookEvent;
  deliveryId: string;
  occurredAtMs: number;
  leaseId: string;
}

/** Transaction-scoped advisory lock key serializing Postgres schema setup (audit uses ...293). */
export const CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY = 1_885_693_294;

/** A persisted subscription. `secret` is plaintext in memory; SQL stores encrypt it when given a key. */
export interface StoredWebhookRecord {
  readonly id: string;
  readonly principalId: string;
  readonly url: string;
  readonly events: readonly WebhookEvent[];
  readonly secret: string;
  readonly createdAtMs: number;
}
/** Metadata-only view of a persisted subscription; listing never touches or decrypts secrets. */
export type StoredWebhookMeta = Omit<StoredWebhookRecord, "secret">;
export interface WebhookQuotaLimits {
  readonly maxPerTenant: number;
  readonly maxTotal: number;
}
export interface EnqueueDeliveryLimits {
  readonly maxPendingPerTenant?: number;
  readonly maxPendingTotal?: number;
}
export interface SaveGraduatedPlanResult {
  readonly inserted: boolean;
  readonly record: StoredGraduatedPlanRecord;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "dead_letter";

/** One queued delivery. `payloadJson` is the exact signed body; claim columns stay inside the store. */
export interface StoredWebhookDelivery {
  readonly deliveryId: string;
  readonly webhookId: string;
  readonly principalId: string;
  readonly event: WebhookEvent;
  readonly leaseId: string;
  readonly occurredAtMs: number;
  readonly payloadJson: string;
  readonly status: WebhookDeliveryStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAtMs: number;
  readonly lastError?: string;
  readonly lastStatus?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Public, tenant-scoped view of a failed delivery: no secret and no principal. */
export type WebhookDeadLetter = Omit<StoredWebhookDelivery, "principalId" | "payloadJson">;
export const toWebhookDeadLetter = ({
  principalId: _principal,
  payloadJson: _body,
  ...letter
}: StoredWebhookDelivery): WebhookDeadLetter => letter;

/** A registered graduated-read plan. `planJson` is the sealed plan; `hits` only grows. */
export interface StoredGraduatedPlanRecord {
  readonly principalId: string;
  readonly planId: string;
  readonly planJson: string;
  readonly planDigest: string;
  readonly auditEveryN: number;
  readonly hits: number;
  readonly quarantineReason?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ClaimDueDeliveriesOptions {
  readonly nowMs: number;
  readonly limit: number;
  /** Replica identity. A claim expires after `claimTtlMs`, so a crashed replica's work is reclaimed. */
  readonly claimOwner: string;
  readonly claimTtlMs: number;
}
export interface RescheduleDeliveryUpdate {
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly lastError: string;
  readonly lastStatus?: number;
  readonly nowMs?: number;
  readonly claimOwner?: string;
}
export interface DeadLetterUpdate {
  readonly attempts: number;
  readonly lastError: string;
  readonly lastStatus?: number;
  readonly nowMs?: number;
  readonly claimOwner?: string;
}
export interface ListDeadLettersOptions {
  readonly webhookId?: string;
  /** Default 50, clamped to 1..200. */
  readonly limit?: number;
}

export interface ControlStore {
  readonly kind: "memory" | "sqlite" | "postgres";
  /** Upsert by `id`; a row owned by another principal is never overwritten. */
  saveWebhook(record: StoredWebhookRecord): Promise<void>;
  /** Atomically checks per-tenant and global caps before inserting; returns `false` when full. */
  saveWebhookIfUnderQuota(record: StoredWebhookRecord, limits: WebhookQuotaLimits): Promise<boolean>;
  /** `undefined` lists every principal (decrypts secrets). Ordered by `createdAtMs`. */
  listWebhooks(principalId?: string): Promise<readonly StoredWebhookRecord[]>;
  /** Metadata-only listing without decrypting secrets; safe for startup, GET, quota checks and enqueue. */
  listWebhookMetas(principalId?: string): Promise<readonly StoredWebhookMeta[]>;
  getWebhook(principalId: string, webhookId: string): Promise<StoredWebhookRecord | null>;
  /** Also deletes every delivery (pending or dead-lettered) of that webhook. */
  deleteWebhook(principalId: string, webhookId: string): Promise<boolean>;

  /** Insert if under optional pending caps; existing `deliveryId` is idempotent. Returns `false` if capped. */
  enqueueDelivery(job: StoredWebhookDelivery, limits?: EnqueueDeliveryLimits): Promise<boolean>;
  /** Atomically claims pending rows due at `nowMs` whose claim is absent or expired. */
  claimDueDeliveries(options: ClaimDueDeliveriesOptions): Promise<readonly StoredWebhookDelivery[]>;
  markDeliverySucceeded(deliveryId: string, claimOwner?: string): Promise<void>;
  rescheduleDelivery(deliveryId: string, update: RescheduleDeliveryUpdate): Promise<void>;
  moveDeliveryToDlq(deliveryId: string, update: DeadLetterUpdate): Promise<void>;
  /** Newest first, strictly scoped to `principalId`. */
  listDeadLetters(
    principalId: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly WebhookDeadLetter[]>;
  /** Back to `pending` with `attempts = 0`, due at `nowMs`, claim cleared; `null` when not this tenant's DLQ row. */
  retryDeadLetter(principalId: string, deliveryId: string, nowMs?: number): Promise<WebhookDeadLetter | null>;
  deleteDeadLetter(principalId: string, deliveryId: string): Promise<boolean>;

  /** Insert-if-absent by `(principalId, planId)`; returns `{ inserted, record }` without wiping hits/quarantine. */
  saveGraduatedPlan(record: StoredGraduatedPlanRecord): Promise<SaveGraduatedPlanResult>;
  listGraduatedPlans(principalId?: string): Promise<readonly StoredGraduatedPlanRecord[]>;
  getGraduatedPlan(principalId: string, planId: string): Promise<StoredGraduatedPlanRecord | null>;
  deleteGraduatedPlan(principalId: string, planId: string): Promise<boolean>;
  /** Atomic increment; returns the new `hits`, or `0` when the plan does not exist. */
  recordGraduatedPlanHit(principalId: string, planId: string, nowMs?: number): Promise<number>;
  quarantineGraduatedPlan(principalId: string, planId: string, reason: string, nowMs?: number): Promise<void>;

  close(): Promise<void>;
}

export type ControlStoreConfig =
  | { readonly kind: "memory" }
  | { readonly kind: "sqlite"; readonly path: string; readonly encryptionKey?: Uint8Array }
  | {
      readonly kind: "postgres";
      readonly client: AuditSqlClient;
      readonly encryptionKey?: Uint8Array;
      readonly tablePrefix?: string;
      /** Whether `close()` closes `client` (default `false`, preserving shared pools). */
      readonly ownsClient?: boolean;
    };

export const MAX_DEAD_LETTERS_PER_TENANT = 100;
export const DEAD_LETTER_DEFAULT_LIMIT = 50;
export const DEAD_LETTER_MAX_LIMIT = 200;
export const deadLetterLimit = (limit: number | undefined): number =>
  Math.min(DEAD_LETTER_MAX_LIMIT, Math.max(1, Math.trunc(limit ?? DEAD_LETTER_DEFAULT_LIMIT) || 1));

// Row codecs shared by the SQLite and Postgres stores.
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));

export function rowToDelivery(r: Readonly<Record<string, unknown>>): StoredWebhookDelivery {
  const lastError = str(r.last_error);
  const lastStatus = num(r.last_status);
  return {
    deliveryId: String(r.delivery_id),
    webhookId: String(r.webhook_id),
    principalId: String(r.principal_id),
    event: String(r.event) as WebhookEvent,
    leaseId: String(r.lease_id),
    occurredAtMs: Number(r.occurred_at_ms),
    payloadJson: String(r.payload_json),
    status: String(r.status) as StoredWebhookDelivery["status"],
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    nextAttemptAtMs: Number(r.next_attempt_at_ms),
    ...(lastError !== undefined ? { lastError } : {}),
    ...(lastStatus !== undefined ? { lastStatus } : {}),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function rowToPlan(r: Readonly<Record<string, unknown>>): StoredGraduatedPlanRecord {
  const quarantineReason = str(r.quarantine_reason);
  return {
    principalId: String(r.principal_id),
    planId: String(r.plan_id),
    planJson: String(r.plan_json),
    planDigest: String(r.plan_digest),
    auditEveryN: Number(r.audit_every_n),
    hits: Number(r.hits),
    ...(quarantineReason !== undefined ? { quarantineReason } : {}),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export interface SecretCipher {
  seal(plain: string, aad: string): { secret: string; iv: string };
  open(secret: string, iv: string, aad: string): string;
}

export const secretAad = (principalId: string, webhookId: string) =>
  `belljar:webhook-secret:v1:${principalId}:${webhookId}`;

export function secretCipher(key: Uint8Array | undefined): SecretCipher | undefined {
  if (!key) return undefined;
  if (key.byteLength !== 32) throw new TypeError("control_store_encryption_key_must_be_32_bytes");
  const k = Buffer.from(key);
  return {
    seal(plain, aad) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", k, iv).setAAD(Buffer.from(aad));
      const sealed = Buffer.concat([c.update(plain, "utf8"), c.final(), c.getAuthTag()]);
      return { secret: sealed.toString("base64"), iv: iv.toString("base64") };
    },
    open(secret, iv, aad) {
      const ivBuf = Buffer.from(iv, "base64");
      const sealed = Buffer.from(secret, "base64");
      if (ivBuf.byteLength !== 12 || sealed.byteLength < 16) {
        throw new Error("control_store_secret_decrypt_failed");
      }
      try {
        const d = createDecipheriv("aes-256-gcm", k, ivBuf).setAAD(Buffer.from(aad));
        d.setAuthTag(sealed.subarray(sealed.length - 16));
        return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]).toString("utf8");
      } catch (error) {
        throw new Error("control_store_secret_decrypt_failed", { cause: error });
      }
    },
  };
}
