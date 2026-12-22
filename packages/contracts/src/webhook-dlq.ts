// SPDX-License-Identifier: Apache-2.0
// Webhook retries and dead letters: the durable claim queue, the in-memory ring and `/v1/webhooks/dlq` routes.
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { debuglog } from "node:util";
import {
  type ControlStore,
  DEAD_LETTER_MAX_LIMIT,
  deadLetterLimit,
  MAX_DEAD_LETTERS_PER_TENANT,
  type StoredWebhookDelivery,
  type StoredWebhookRecord,
  type WebhookDeadLetter,
  type WebhookEvent,
} from "./control-store-types.ts";

const log = debuglog("belljar");
/** Dead letters kept per tenant when no `ControlStore` is configured; the oldest is evicted first. */
export const MEMORY_DEAD_LETTERS_PER_TENANT = MAX_DEAD_LETTERS_PER_TENANT;
export const DURABLE_MAX_PENDING_PER_TENANT = 256;
export const DURABLE_MAX_PENDING_TOTAL = 8192;
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DURABLE_SLOTS = 4;

/** Races DNS `lookup` against `signal` and `timeoutMs` so a hanging resolver never pins a delivery slot. */
export async function boundedDnsLookup(
  host: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<readonly { address: string }[]> {
  const { signal, timeoutMs = 5_000 } = options;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const pending = lookup(host, { all: true });
  pending.catch((error: unknown) => log(`webhooks: dns lookup settled late for ${host}: ${String(error)}`));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("webhook_resolution_timeout")), timeoutMs);
      timer.unref?.();
      onAbort = () => reject(signal?.reason ?? new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([pending, guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

const SECRET_ERRORS = new Set([
  "control_store_secret_decrypt_failed",
  "control_store_encryption_key_required",
  "control_store_secret_not_encrypted",
]);

type DeliveryFailure = { retryable: boolean; lastError: string; lastStatus?: number };
/**
 * Network errors, 408, 429 and 5xx retry; other statuses, refused destinations, and unreadable secrets do not.
 * `lastError` is a stable code (`http_500`, `transport_failed`, `webhook_destination_refused`, `secret_unreadable`).
 */
export function classifyDeliveryFailure(error: unknown): DeliveryFailure {
  const message = error instanceof Error ? error.message : String(error);
  const status = /^webhook_rejected:(\d{3})$/.exec(message)?.[1];
  if (status) {
    const lastStatus = Number(status);
    const retryable = lastStatus >= 500 || lastStatus === 408 || lastStatus === 429;
    return { retryable, lastError: `http_${lastStatus}`, lastStatus };
  }
  if (message === "webhook_destination_refused") return { retryable: false, lastError: message };
  if (SECRET_ERRORS.has(message)) return { retryable: false, lastError: "secret_unreadable" };
  const lastError = message === "webhook_resolution_failed" ? message : "transport_failed";
  return { retryable: true, lastError };
}

/** Backoff after the `attempts`th failure: `baseMs`, `2 * baseMs`, ... capped at 5 minutes. */
export const webhookRetryDelayMs = (baseMs: number, attempts: number): number =>
  Math.min(300_000, baseMs * 2 ** Math.max(0, attempts - 1));

/** Replicas reporting the same `eventId` produce the same id per webhook, so receivers can drop repeats. */
export const webhookDeliveryId = (webhookId: string, eventId: string | undefined): string =>
  eventId === undefined
    ? randomUUID()
    : createHash("sha256").update(`${webhookId}\0${eventId}`).digest("hex").slice(0, 32);

type ListOptions = { webhookId?: string; limit?: number };
export interface DeadLetterOps {
  list(principal: string, options: ListOptions): Promise<readonly WebhookDeadLetter[]>;
  retry(principal: string, deliveryId: string): Promise<WebhookDeadLetter | null>;
  remove(principal: string, deliveryId: string): Promise<boolean>;
}
type DeliveryPayload = { deliveryId: string; event: WebhookEvent; leaseId: string; occurredAtMs: number };
type Entry<Job> = { principal: string; letter: WebhookDeadLetter; job: Job };

/** Process-local DLQ ring, so `/v1/webhooks/dlq` works without a `ControlStore`. */
export class MemoryDeadLetters<Job> {
  private entries: Entry<Job>[] = [];

  /** Records a job whose in-process retries (3 HTTP attempts) are spent. */
  fail(principal: string, webhookId: string, payload: DeliveryPayload, error: unknown, job: Job): void {
    const { lastError, lastStatus } = classifyDeliveryFailure(error);
    const nowMs = Date.now();
    const status = lastStatus === undefined ? {} : { lastStatus };
    const times = { nextAttemptAtMs: nowMs, createdAtMs: payload.occurredAtMs, updatedAtMs: nowMs };
    const letter = { ...payload, ...times, ...status, webhookId, lastError, attempts: 3, maxAttempts: 3 };
    this.entries.push({ principal, letter: { ...letter, status: "dead_letter" }, job });
    const mine = this.entries.filter((entry) => entry.principal === principal);
    if (mine.length > MEMORY_DEAD_LETTERS_PER_TENANT && mine[0]) this.drop((entry) => entry === mine[0]);
  }

  drop(match: (entry: Entry<Job>) => boolean): void {
    this.entries = this.entries.filter((entry) => !match(entry));
  }

  private take(principal: string, deliveryId: string): Entry<Job> | undefined {
    const at = this.entries.findIndex((e) => e.principal === principal && e.letter.deliveryId === deliveryId);
    return at < 0 ? undefined : this.entries.splice(at, 1)[0];
  }

  /** `requeue` returns false when the job can no longer run (its webhook was deleted). */
  ops(requeue: (principal: string, job: Job) => boolean): DeadLetterOps {
    return {
      list: async (principal, { webhookId, limit }) =>
        this.entries
          .filter(
            (e) => e.principal === principal && (webhookId === undefined || e.letter.webhookId === webhookId),
          )
          .map((entry) => entry.letter)
          .reverse()
          .slice(0, deadLetterLimit(limit)),
      retry: async (principal, deliveryId) => {
        const entry = this.take(principal, deliveryId);
        if (!entry || !requeue(principal, entry.job)) return null;
        const t = Date.now();
        return { ...entry.letter, status: "pending", attempts: 0, nextAttemptAtMs: t, updatedAtMs: t };
      },
      remove: async (principal, deliveryId) => this.take(principal, deliveryId) !== undefined,
    };
  }
}

type Send = (hook: StoredWebhookRecord, job: StoredWebhookDelivery, signal: AbortSignal) => Promise<void>;
export interface DurableQueueOptions {
  readonly maxAttempts: number;
  readonly retryBackoffMs: number;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly claimOwner: string;
  readonly maxPendingPerTenant?: number;
  readonly maxPendingTotal?: number;
  /** One signed HTTP attempt; throws on failure and returns quietly once `signal` aborts. */
  readonly send: Send;
  readonly onFailure: (kind: "dropped" | "dead_letter") => void;
}

/**
 * Deliveries persisted in a `ControlStore`: each claim is one attempt, failures back off and dead-letter
 * after `maxAttempts` or at once when not retryable. Claims expire, so a crashed process's work resumes.
 */
export class DurableWebhookQueue {
  private readonly pending = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;
  private claiming: Promise<void> | undefined;
  private inFlight = 0;
  private again = false;

  constructor(
    private readonly store: ControlStore,
    private readonly o: DurableQueueOptions,
  ) {
    const pollMs = Number.isFinite(o.pollIntervalMs) ? Math.max(10, Math.trunc(o.pollIntervalMs)) : 250;
    this.timer = setInterval(() => this.kick(), pollMs);
    this.timer.unref?.();
  }

  get outstanding(): number {
    return this.pending.size;
  }

  enqueue(principal: string, event: WebhookEvent, leaseId: string, eventId?: string): void {
    if (this.shutdown.signal.aborted) return;
    const occurredAtMs = Date.now();
    const base = {
      principalId: principal,
      status: "pending",
      attempts: 0,
      maxAttempts: this.o.maxAttempts,
    } as const;
    const times = { nextAttemptAtMs: occurredAtMs, createdAtMs: occurredAtMs, updatedAtMs: occurredAtMs };
    const limits = {
      maxPendingPerTenant: this.o.maxPendingPerTenant ?? DURABLE_MAX_PENDING_PER_TENANT,
      maxPendingTotal: this.o.maxPendingTotal ?? DURABLE_MAX_PENDING_TOTAL,
    };
    const work = (async () => {
      for (const hook of await this.store.listWebhookMetas(principal)) {
        if (!hook.events.includes(event)) continue;
        const payload = { event, leaseId, occurredAtMs, deliveryId: webhookDeliveryId(hook.id, eventId) };
        const payloadJson = JSON.stringify(payload);
        const queued = await this.store.enqueueDelivery(
          { ...payload, ...base, ...times, webhookId: hook.id, payloadJson },
          limits,
        );
        if (!queued) this.o.onFailure("dropped");
      }
    })().catch((e: unknown) => {
      this.o.onFailure("dropped");
      log(`webhooks: durable enqueue failed: ${e}`);
    });
    this.track(work);
  }

  /** Claims due deliveries into free slots; one claim runs at a time and repeats while work remains. */
  kick(): void {
    if (this.shutdown.signal.aborted) return;
    const limit = DURABLE_SLOTS - this.inFlight;
    if (this.claiming || limit <= 0) {
      this.again ||= Boolean(this.claiming);
      return;
    }
    this.again = false;
    const { claimOwner, timeoutMs } = this.o;
    this.claiming = this.store
      .claimDueDeliveries({ nowMs: Date.now(), limit, claimOwner, claimTtlMs: timeoutMs + 30_000 })
      .then((jobs) => {
        for (const job of jobs) {
          this.inFlight++;
          this.track(this.attempt(job).finally(() => this.inFlight--));
        }
        if (jobs.length === limit) this.again = true;
      })
      .catch((e: unknown) => log(`webhooks: durable claim failed: ${e}`))
      .finally(() => {
        this.claiming = undefined;
        if (this.again) this.kick();
      });
  }

  private track(work: Promise<void>): void {
    const task: Promise<void> = work
      .catch((e: unknown) => log(`webhooks: durable delivery bookkeeping failed: ${e}`))
      .finally(() => {
        this.pending.delete(task);
        this.kick();
      });
    this.pending.add(task);
  }

  private async attempt(job: StoredWebhookDelivery): Promise<void> {
    const { signal } = this.shutdown;
    const { claimOwner } = this.o;
    let shouldDelete = false;
    try {
      const hook = await this.store.getWebhook(job.principalId, job.webhookId);
      if (!hook) {
        shouldDelete = true;
      } else {
        await this.o.send(hook, job, signal);
        // Aborted on close: leave the claim to expire so the next process redelivers.
        shouldDelete = !signal.aborted;
      }
    } catch (error) {
      if (signal.aborted) return;
      const { retryable, lastError, lastStatus } = classifyDeliveryFailure(error);
      const status = lastStatus === undefined ? {} : { lastStatus };
      const update = { attempts: job.attempts + 1, lastError, nowMs: Date.now(), claimOwner, ...status };
      if (retryable && update.attempts < job.maxAttempts) {
        const nextAttemptAtMs = update.nowMs + webhookRetryDelayMs(this.o.retryBackoffMs, update.attempts);
        await this.store.rescheduleDelivery(job.deliveryId, { ...update, nextAttemptAtMs });
        return;
      }
      this.o.onFailure("dead_letter");
      await this.store.moveDeliveryToDlq(job.deliveryId, update);
      return;
    }
    if (shouldDelete) {
      try {
        await this.store.markDeliverySucceeded(job.deliveryId, claimOwner);
      } catch (error) {
        log(`webhooks: markDeliverySucceeded failed for ${job.deliveryId}: ${String(error)}`);
      }
    }
  }

  deadLetterOps(): DeadLetterOps {
    return {
      list: (principal, options) => this.store.listDeadLetters(principal, options),
      retry: async (principal, id) => {
        const letter = await this.store.retryDeadLetter(principal, id);
        if (letter) this.kick();
        return letter;
      },
      remove: (principal, id) => this.store.deleteDeadLetter(principal, id),
    };
  }

  /** Stops claiming and waits for in-flight work; unfinished claims expire and are redelivered later. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.claiming;
    await Promise.all(this.pending);
  }
}

function parseListQuery(params: URLSearchParams): ListOptions | string {
  if ([...params.keys()].some((key) => key !== "webhookId" && key !== "limit")) return "unknown_query_param";
  if (params.getAll("webhookId").length > 1 || params.getAll("limit").length > 1)
    return "duplicate_query_param";
  const webhookId = params.get("webhookId");
  const limit = params.get("limit");
  if (webhookId !== null && !ID_RE.test(webhookId)) return "invalid_webhookId";
  if (limit !== null && !(/^\d{1,3}$/.test(limit) && +limit >= 1 && +limit <= DEAD_LETTER_MAX_LIMIT))
    return "invalid_limit";
  return {
    ...(webhookId !== null ? { webhookId } : {}),
    ...(limit !== null ? { limit: Number(limit) } : {}),
  };
}

/** `GET /v1/webhooks/dlq`, `POST .../dlq/:id/retry`, `DELETE .../dlq/:id`; foreign ids look missing. */
export async function handleDeadLetterRoute(
  req: Request,
  principal: string,
  headers: Readonly<Record<string, string>>,
  error: (status: number, code: string, reason: string) => Response,
  ops: DeadLetterOps,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  if (!/^\/v1\/webhooks\/dlq(?:\/|$)/.test(url.pathname)) return undefined;
  const [id = "", action, ...rest] = url.pathname.split("/").slice(4);
  const missing = () => error(404, "not_found", "webhook_delivery_not_found");
  if (url.pathname === "/v1/webhooks/dlq") {
    if (req.method !== "GET") return missing();
    const query = parseListQuery(url.searchParams);
    if (typeof query === "string") return error(400, "bad_request", query);
    return Response.json({ deliveries: await ops.list(principal, query) }, { headers });
  }
  if (!ID_RE.test(id) || rest.length) return missing();
  if (req.method === "POST" && action === "retry") {
    const delivery = await ops.retry(principal, id);
    return delivery ? Response.json({ ok: true, delivery }, { status: 202, headers }) : missing();
  }
  if (req.method === "DELETE" && action === undefined)
    return (await ops.remove(principal, id)) ? new Response(null, { status: 204, headers }) : missing();
  return missing();
}
