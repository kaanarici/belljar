// SPDX-License-Identifier: Apache-2.0
// Webhooks: tenants register URLs for lease events. Signed deliveries wait in SQL until they arrive, and
// stay there as dead letters when they cannot.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { debuglog } from "node:util";
import type { AuditLog } from "./audit.ts";
import { type Db, exclusively } from "./db.ts";
import { constantTimeEqualUtf8 } from "./http-security.ts";
import { badRequest, HttpError, jsonReply, readJson } from "./http-server.ts";
import {
  formatAuthorityHost,
  isIpLiteral,
  isLoopbackHost,
  isLoopbackIp,
  isPrivateOrReservedIp,
} from "./ip.ts";
import { decode, int, list, map, object, oneOf, text } from "./shape.ts";
import { inTurn } from "./turns.ts";

export const WEBHOOK_EVENTS = [
  "lease.created",
  "lease.ended",
  "lease.lost",
  "handoff.paused",
  "handoff.resumed",
  "recording.ready",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface CreateWebhook {
  url: string;
  events: readonly WebhookEvent[];
  /** 16 to 256 characters; made up when left out. */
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
/** The signed body. Deliveries can repeat: deduplicate on `deliveryId`. */
export interface WebhookPayload {
  event: WebhookEvent;
  deliveryId: string;
  occurredAtMs: number;
  leaseId: string;
}
export interface WebhookDeadLetter extends WebhookPayload {
  webhookId: string;
  status: "pending" | "dead_letter";
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  lastStatus?: number;
  updatedAtMs: number;
}

const MAX_WEBHOOKS_PER_TENANT = 16;
const MAX_WEBHOOKS = 4096;
const MAX_PENDING_PER_TENANT = 256;
const MAX_DEAD_LETTERS_PER_TENANT = 100;
const MAX_ATTEMPTS = 3;
const FIRST_RETRY_MS = 500;
const CONCURRENT_TENANTS = 16;
/** A crashed server's deliveries are free for another one after this long without an attempt. */
const CLAIM_MS = 30_000;
const SWEEP_MS = 5_000;

export const WEBHOOK_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_webhooks (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, url TEXT NOT NULL,
    events TEXT NOT NULL, secret TEXT NOT NULL, created_at_ms DOUBLE PRECISION NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS belljar_deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL,
    principal_id TEXT NOT NULL, event TEXT NOT NULL, lease_id TEXT NOT NULL, status TEXT NOT NULL,
    attempts INTEGER NOT NULL, last_error TEXT, last_status INTEGER, claimed_until_ms DOUBLE PRECISION NOT NULL,
    created_at_ms DOUBLE PRECISION NOT NULL, updated_at_ms DOUBLE PRECISION NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS belljar_deliveries_waiting ON belljar_deliveries (status, claimed_until_ms)",
];

interface WebhookRow {
  id: string;
  principal_id: string;
  url: string;
  events: string;
  secret: string;
  created_at_ms: number;
}
interface DeliveryRow {
  id: string;
  webhook_id: string;
  principal_id: string;
  event: WebhookEvent;
  lease_id: string;
  status: WebhookDeadLetter["status"];
  attempts: number;
  last_error: string | null;
  last_status: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

const toWebhook = ({ id, url, events, created_at_ms }: WebhookRow): Webhook => ({
  id,
  url,
  events: events.split(",") as WebhookEvent[],
  createdAtMs: created_at_ms,
});
const toPayload = ({ id, event, lease_id, created_at_ms }: DeliveryRow): WebhookPayload => ({
  event,
  leaseId: lease_id,
  occurredAtMs: created_at_ms,
  deliveryId: id,
});
const toDeadLetter = (row: DeliveryRow): WebhookDeadLetter => ({
  ...toPayload(row),
  webhookId: row.webhook_id,
  status: row.status,
  attempts: row.attempts,
  maxAttempts: MAX_ATTEMPTS,
  lastError: row.last_error ?? undefined,
  lastStatus: row.last_status ?? undefined,
  updatedAtMs: row.updated_at_ms,
});

const createWebhook = object<CreateWebhook>(
  {
    url: map(text(2048, /^https?:\/\/[^\s\\#]+$/i), (raw) => {
      const url = URL.parse(raw);
      return url && !url.username && !url.password ? raw : undefined;
    }),
    events: map(list(oneOf(...WEBHOOK_EVENTS), WEBHOOK_EVENTS.length, 1), (events) => [...new Set(events)]),
    secret: map(text(1024), (secret) => {
      const { length } = [...secret];
      return secret.isWellFormed() && length >= 16 && length <= 256 ? secret : undefined;
    }),
  },
  { required: ["url", "events"] },
);
const deadLetterQuery = object<{ webhookId?: string; limit?: number }>({
  webhookId: text(128, /^[A-Za-z0-9._-]+$/),
  limit: map(text(3, /^\d+$/), (digits) => int(1, 200)(Number(digits))),
});

const signature = (body: string | Uint8Array, secret: string, t: number) =>
  createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");

export const signWebhookPayload = (
  rawBody: string | Uint8Array,
  secret: string,
  t = Math.floor(Date.now() / 1000),
): string => `t=${t},v1=${signature(rawBody, secret, t)}`;

/** Verify the unmodified request bytes before parsing JSON. Deduplicate by the signed deliveryId. */
export function verifyWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
  { maxSkewSec = 300 }: { maxSkewSec?: number } = {},
): boolean {
  const [, t, sent] = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(signatureHeader ?? "") ?? [];
  if (!t || !sent) return false;
  const isRecent = Math.abs(Math.floor(Date.now() / 1000) - Number(t)) <= maxSkewSec;
  return isRecent && constantTimeEqualUtf8(sent, signature(rawBody, secret, Number(t)));
}

/** DNS that gives up with `signal`. */
const addressesOf = (host: string, signal: AbortSignal) =>
  new Promise<string[]>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    lookup(host, { all: true }).then((found) => resolve(found.map(({ address }) => address)), reject);
  });

/**
 * Where to connect for `raw`, or undefined when any address behind it is not public. The result names the
 * address itself, so DNS cannot point the connection somewhere else afterwards.
 */
async function resolveTarget(raw: string, allowLoopback: boolean, signal: AbortSignal) {
  const url = new URL(raw);
  const { host: authority, hostname } = url;
  const host = hostname.replace(/^\[|\]$/g, "");
  const isLocal = allowLoopback && isLoopbackHost(host);
  if (url.protocol !== "https:" && !isLocal) return undefined;
  const found = isIpLiteral(host) ? [host] : await addressesOf(host, signal);
  const isAllowed = (ip: string) => (isLocal ? isLoopbackIp(ip) : !isPrivateOrReservedIp(ip));
  const address = found.find(isIPv4) ?? found[0];
  if (!address || !found.every(isAllowed)) return undefined;
  url.hostname = formatAuthorityHost(address);
  return { url: url.href, authority, serverName: host };
}

export interface WebhookOptions {
  /** Receivers on this machine, over plain HTTP too. */
  readonly allowLoopback?: boolean;
  readonly timeoutMs?: number;
  /** 32 bytes that encrypt signing secrets at rest. */
  readonly encryptionKey?: Uint8Array;
  readonly audit?: AuditLog;
}
type Failure = { error: string; status?: number; isFinal?: boolean };

export class Webhooks {
  /** Events lost because a tenant had too many deliveries waiting. */
  dropped = 0;
  /** Deliveries given up on. */
  failed = 0;
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<boolean>>();
  /** Each tenant gets one delivery at a time, so a slow receiver holds up only its own. */
  readonly #busy = new Set<string>();
  readonly #sweep: ReturnType<typeof setInterval>;
  #claims: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Promise<Db>,
    private readonly options: WebhookOptions = {},
  ) {
    this.#sweep = setInterval(() => this.#deliverWaiting(), SWEEP_MS);
    this.#sweep.unref();
    this.#deliverWaiting();
  }

  /** Work that would be lost, or repeated, if the process ended now. */
  get outstanding(): number {
    return this.#work.size;
  }

  #timeout(signal = this.#stop.signal): AbortSignal {
    return AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? 5_000)]);
  }

  /** Whether it worked. */
  #track(what: string, work: Promise<void>): Promise<boolean> {
    const tracked = work
      .then(
        () => true,
        (error: unknown) => {
          debuglog("belljar")(`webhooks: ${what} failed: ${error}`);
          return false;
        },
      )
      .finally(() => {
        this.#work.delete(tracked);
        this.#deliverWaiting();
      });
    this.#work.add(tracked);
    return tracked;
  }

  /**
   * Queues `event` for every subscription, and says whether it is in the queue. Whoever reports the same event
   * again, or from another replica, passes the same `eventId`.
   */
  async emit(
    principalId: string,
    event: WebhookEvent,
    leaseId: string,
    eventId: string = randomUUID(),
  ): Promise<boolean> {
    if (this.#stop.signal.aborted) return false;
    return this.#track(
      "queueing",
      inTurn(`webhooks ${principalId}`, () => this.#queue(principalId, event, leaseId, eventId)),
    );
  }

  async #queue(principalId: string, event: WebhookEvent, leaseId: string, eventId: string): Promise<void> {
    const now = Date.now();
    const db = await this.db;
    const hooks: WebhookRow[] = await db`SELECT * FROM belljar_webhooks WHERE principal_id = ${principalId}`;
    const wanted = hooks.filter((hook) => toWebhook(hook).events.includes(event));
    if (!wanted.length) return;
    const [waiting] = await db`SELECT COUNT(*) AS n FROM belljar_deliveries
      WHERE principal_id = ${principalId} AND status = 'pending'`;
    const kept = wanted.slice(0, Math.max(0, MAX_PENDING_PER_TENANT - Number(waiting.n)));
    this.dropped += wanted.length - kept.length;
    for (const hook of kept) {
      const row = {
        id: createHash("sha256").update(`${hook.id}\0${eventId}`).digest("hex").slice(0, 32),
        webhook_id: hook.id,
        principal_id: principalId,
        event,
        lease_id: leaseId,
        status: "pending",
        attempts: 0,
        claimed_until_ms: 0,
        created_at_ms: now,
        updated_at_ms: now,
      };
      await db`INSERT INTO belljar_deliveries ${db(row)} ON CONFLICT (id) DO NOTHING`;
    }
  }

  #deliverWaiting(): void {
    this.#claims = this.#claims
      .then(async () => {
        while (!this.#stop.signal.aborted && this.#busy.size < CONCURRENT_TENANTS) {
          const delivery = await this.#claim();
          if (!delivery) return;
          this.#busy.add(delivery.principal_id);
          const free = () => this.#busy.delete(delivery.principal_id);
          this.#track("delivery", this.#deliver(delivery).finally(free));
        }
      })
      .catch((error: unknown) => debuglog("belljar")(`webhooks: could not read the queue: ${error}`));
  }

  async #claim(): Promise<DeliveryRow | undefined> {
    const now = Date.now();
    const db = await this.db;
    // The outer condition is checked again on the locked row, so two servers never claim the same one.
    const [row] = await db`UPDATE belljar_deliveries SET claimed_until_ms = ${now + CLAIM_MS}
      WHERE status = 'pending' AND claimed_until_ms <= ${now} AND id = (SELECT id FROM belljar_deliveries
        WHERE status = 'pending' AND claimed_until_ms <= ${now} AND principal_id NOT IN ${db(["", ...this.#busy])}
        ORDER BY created_at_ms, id LIMIT 1)
      RETURNING *`;
    return row;
  }

  async #deliver(delivery: DeliveryRow): Promise<void> {
    const { id, principal_id: principalId, webhook_id: webhookId } = delivery;
    const db = await this.db;
    for (let attempts = delivery.attempts + 1; ; attempts++) {
      const [hook]: WebhookRow[] = await db`SELECT * FROM belljar_webhooks WHERE id = ${webhookId}`;
      const failure = hook && (await this.#post(hook, delivery));
      // Left claimed: whoever runs next sends it again once the claim runs out.
      if (this.#stop.signal.aborted) return;
      if (!failure) {
        await db`DELETE FROM belljar_deliveries WHERE id = ${id}`;
        return;
      }
      const isOver = failure.isFinal || attempts >= MAX_ATTEMPTS;
      const now = Date.now();
      await db`UPDATE belljar_deliveries SET status = ${isOver ? "dead_letter" : "pending"}, attempts = ${attempts},
        last_error = ${failure.error}, last_status = ${failure.status ?? null},
        claimed_until_ms = ${isOver ? 0 : now + CLAIM_MS}, updated_at_ms = ${now} WHERE id = ${id}`;
      if (isOver) {
        this.failed++;
        await db`DELETE FROM belljar_deliveries WHERE principal_id = ${principalId} AND status = 'dead_letter'
          AND id NOT IN (SELECT id FROM belljar_deliveries WHERE principal_id = ${principalId}
            AND status = 'dead_letter' ORDER BY updated_at_ms DESC, id LIMIT ${MAX_DEAD_LETTERS_PER_TENANT})`;
        return;
      }
      await delay(FIRST_RETRY_MS * 2 ** (attempts - 1), undefined, { signal: this.#stop.signal });
    }
  }

  /** One signed attempt; undefined when the receiver took it. */
  async #post(hook: WebhookRow, delivery: DeliveryRow): Promise<Failure | undefined> {
    const signal = this.#timeout();
    let secret: string;
    try {
      secret = this.#unseal(hook);
    } catch {
      return { error: "secret_unreadable", isFinal: true };
    }
    let target: Awaited<ReturnType<typeof resolveTarget>>;
    try {
      target = await resolveTarget(hook.url, this.options.allowLoopback === true, signal);
    } catch {
      return { error: "webhook_resolution_failed" };
    }
    if (!target) return { error: "webhook_destination_refused", isFinal: true };
    const body = JSON.stringify(toPayload(delivery));
    try {
      const {
        ok,
        status,
        body: reply,
      } = await fetch(target.url, {
        method: "POST",
        redirect: "error",
        proxy: false,
        keepalive: false,
        tls: { serverName: target.serverName, rejectUnauthorized: true },
        signal,
        headers: {
          host: target.authority,
          "content-type": "application/json",
          "x-belljar-event": delivery.event,
          "x-belljar-delivery-id": delivery.id,
          "x-belljar-signature-256": signWebhookPayload(body, secret),
        },
        body,
      } as RequestInit);
      await reply?.cancel();
      const mayPass = status >= 500 || status === 408 || status === 429;
      return ok ? undefined : { error: `http_${status}`, status, isFinal: !mayPass };
    } catch {
      return { error: "transport_failed" };
    }
  }

  #seal(secret: string, id: string): string {
    const key = this.options.encryptionKey;
    if (!key) return `plain:${secret}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(id));
    const sealed = [iv, cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()];
    return `sealed:${Buffer.concat(sealed).toString("base64")}`;
  }

  #unseal({ id, secret }: WebhookRow): string {
    if (secret.startsWith("plain:")) return secret.slice("plain:".length);
    const sealed = Buffer.from(secret.slice("sealed:".length), "base64");
    const key = this.options.encryptionKey ?? Buffer.alloc(32);
    const cipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12)).setAAD(Buffer.from(id));
    cipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]).toString();
  }

  async list(principalId: string): Promise<Webhook[]> {
    const db = await this.db;
    const rows: WebhookRow[] = await db`SELECT * FROM belljar_webhooks WHERE principal_id = ${principalId}
      ORDER BY created_at_ms, id`;
    return rows.map(toWebhook);
  }

  async #register(
    req: Request,
    principalId: string,
    permits: (url: URL) => boolean,
  ): Promise<RegisteredWebhook> {
    const asked = decode(createWebhook, await readJson(req, 8_192));
    if (!asked.ok) throw badRequest(asked.reason);
    const { url, events, secret = randomBytes(32).toString("hex") } = asked.value;
    const { origin } = new URL(url);
    if (!permits(new URL(url))) throw new HttpError(403, "forbidden", "webhook_origin_forbidden");
    const target = await resolveTarget(
      url,
      this.options.allowLoopback === true,
      this.#timeout(req.signal),
    ).catch(() => {
      throw badRequest("webhook_resolution_failed");
    });
    if (!target) throw badRequest("webhook_destination_refused");
    const webhook: Webhook = { id: randomUUID(), url, events, createdAtMs: Date.now() };
    const isSaved = await exclusively(await this.db, async (tx) => {
      const [count] = await tx`SELECT COUNT(*) AS everyone,
        SUM(CASE WHEN principal_id = ${principalId} THEN 1 ELSE 0 END) AS mine FROM belljar_webhooks`;
      if (Number(count.everyone) >= MAX_WEBHOOKS || Number(count.mine) >= MAX_WEBHOOKS_PER_TENANT)
        return false;
      const row = {
        id: webhook.id,
        principal_id: principalId,
        url,
        events: events.join(","),
        secret: this.#seal(secret, webhook.id),
        created_at_ms: webhook.createdAtMs,
      };
      await tx`INSERT INTO belljar_webhooks ${tx(row)}`;
      return true;
    });
    if (!isSaved) throw new HttpError(429, "capacity_refused", "webhook_limit");
    // The origin only: paths and queries often carry the receiver's own secret.
    const change = { principalId, resourceId: webhook.id, outcome: "ok" } as const;
    this.options.audit?.record({ event: "webhook.created", ...change, meta: { origin } });
    return { webhook, secret };
  }

  async #remove(principalId: string, id: string): Promise<boolean> {
    const db = await this.db;
    const { count } =
      await db`DELETE FROM belljar_webhooks WHERE principal_id = ${principalId} AND id = ${id}`;
    if (!count) return false;
    await db`DELETE FROM belljar_deliveries WHERE webhook_id = ${id}`;
    this.options.audit?.record({ event: "webhook.deleted", principalId, resourceId: id, outcome: "ok" });
    return true;
  }

  async #deadLetters(principalId: string, params: URLSearchParams): Promise<WebhookDeadLetter[]> {
    const asked = decode(deadLetterQuery, Object.fromEntries(params));
    if (!asked.ok) throw badRequest(asked.reason);
    const { webhookId, limit = 50 } = asked.value;
    const db = await this.db;
    const rows: DeliveryRow[] = await db`SELECT * FROM belljar_deliveries
      WHERE principal_id = ${principalId} AND status = 'dead_letter'
      ${webhookId === undefined ? db`` : db`AND webhook_id = ${webhookId}`}
      ORDER BY updated_at_ms DESC, id LIMIT ${limit}`;
    return rows.map(toDeadLetter);
  }

  async #retry(principalId: string, id: string): Promise<WebhookDeadLetter | undefined> {
    const db = await this.db;
    const [row]: DeliveryRow[] = await db`UPDATE belljar_deliveries SET status = 'pending', attempts = 0,
      updated_at_ms = ${Date.now()} WHERE principal_id = ${principalId} AND id = ${id} AND status = 'dead_letter'
      RETURNING *`;
    this.#deliverWaiting();
    return row && toDeadLetter(row);
  }

  async #drop(principalId: string, id: string): Promise<boolean> {
    const db = await this.db;
    const { count } = await db`DELETE FROM belljar_deliveries
      WHERE principal_id = ${principalId} AND id = ${id} AND status = 'dead_letter'`;
    return count > 0;
  }

  /** `/v1/webhooks` and `/v1/webhooks/dlq`; another tenant's ids look missing. */
  async serve(
    req: Request,
    principalId: string,
    requestId: string,
    permits: (url: URL) => boolean,
  ): Promise<Response> {
    const { pathname, searchParams } = new URL(req.url);
    const [, hook, letter, retry] =
      /^\/v1\/webhooks(?:\/(?!dlq)([^/]+)|\/dlq(?:\/([^/]+)(\/retry)?)?)?$/.exec(pathname) ?? [];
    const isDlq = pathname.startsWith("/v1/webhooks/dlq");
    const reply = (status: number, payload: unknown) => jsonReply(status, payload, requestId);
    if (!hook && !isDlq && req.method === "GET")
      return reply(200, { webhooks: await this.list(principalId) });
    if (!hook && !isDlq && req.method === "POST")
      return reply(201, await this.#register(req, principalId, permits));
    if (isDlq && !letter && req.method === "GET")
      return reply(200, { deliveries: await this.#deadLetters(principalId, searchParams) });
    if (letter && retry && req.method === "POST") {
      const delivery = await this.#retry(principalId, letter);
      if (delivery) return reply(202, { ok: true, delivery });
    }
    const isDeleted =
      req.method === "DELETE" &&
      (hook
        ? await this.#remove(principalId, hook)
        : letter && !retry && (await this.#drop(principalId, letter)));
    if (!isDeleted)
      throw new HttpError(404, "not_found", isDlq ? "webhook_delivery_not_found" : "webhook_not_found");
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store", "x-request-id": requestId },
    });
  }

  /** Stops sending. What is still queued is sent by whoever opens the database next. */
  async close(): Promise<void> {
    clearInterval(this.#sweep);
    this.#stop.abort();
    await this.#claims;
    await Promise.all(this.#work);
  }
}
