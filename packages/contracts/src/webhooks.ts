// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ControlStore,
  type CreateWebhook,
  WEBHOOK_EVENTS as events,
  type RegisteredWebhook,
  type StoredWebhookMeta,
  type Webhook,
  type WebhookEvent,
  type WebhookPayload,
} from "./control-store-types.ts";
import { isLoopbackHost, readBoundedJson } from "./http-security.ts";
import {
  boundedDnsLookup,
  DurableWebhookQueue,
  handleDeadLetterRoute,
  MemoryDeadLetters,
  webhookDeliveryId,
} from "./webhook-dlq.ts";

export interface WebhookOptions {
  allowLoopbackWebhooks?: boolean;
  webhookTimeoutMs?: number;
  /** Called after a registration is created or deleted (audit hook); gets the URL origin, never the secret. */
  onMutation?: (
    event: "webhook.created" | "webhook.deleted",
    info: { principalId: string; webhookId: string; url?: string },
  ) => void;
  /** Persist subscriptions and deliveries; deliveries survive restarts and are claimed once across replicas. */
  controlStore?: ControlStore;
  /** Durable tuning: due-retry poll (250 ms), attempts before the DLQ (3), first retry delay, doubling (1 s). */
  dlqPollIntervalMs?: number;
  maxAttempts?: number;
  retryBackoffMs?: number;
  /** Replica identity recorded on claims (default a random UUID). */
  claimOwner?: string;
}
/** A validated destination: `url` dials the pinned address literal, `authority` and `serverName` keep the name. */
export interface ResolvedWebhookTarget {
  readonly url: string;
  readonly authority: string;
  readonly serverName: string;
}

function digest(body: string | Uint8Array, secret: string, t: number) {
  return createHmac("sha256", secret).update(`${t}.`).update(body).digest();
}

export function signWebhookPayload(
  rawBody: string | Uint8Array,
  secret: string,
  t = Math.floor(Date.now() / 1000),
): string {
  return `t=${t},v1=${digest(rawBody, secret, t).toString("hex")}`;
}

/** Verify the unmodified request bytes before parsing JSON. Deduplicate by the signed deliveryId. */
export function verifyWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
  { maxSkewSec = 300 }: { maxSkewSec?: number } = {},
): boolean {
  const match = /^t=(0|[1-9]\d{0,11}),v1=([0-9a-f]{64})$/.exec(signatureHeader ?? "");
  if (!match?.[2] || !Number.isFinite(maxSkewSec)) return false;
  const t = Number(match[1]);
  return (
    Math.abs(Math.floor(Date.now() / 1000) - t) <= maxSkewSec &&
    timingSafeEqual(digest(rawBody, secret, t), Buffer.from(match[2], "hex"))
  );
}

export function decodeCreateWebhook(
  input: unknown,
): { ok: true; value: CreateWebhook } | { ok: false; reason: string } {
  const bad = { ok: false, reason: "invalid_webhook" } as const;
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !["url", "events", "secret"].includes(k))
  )
    return bad;
  const { url, events: requested, secret } = input as Record<string, unknown>;
  if (typeof url !== "string" || url.length > 2048 || !/^https?:\/\//i.test(url) || /[\s\\#]/.test(url))
    return bad;
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password) return bad;
  if (
    !Array.isArray(requested) ||
    !requested.length ||
    requested.length > events.length ||
    new Set(requested).size !== requested.length ||
    !requested.every((x) => events.includes(x))
  )
    return bad;
  if (
    secret !== undefined &&
    (typeof secret !== "string" ||
      !secret.isWellFormed() ||
      [...secret].length < 16 ||
      [...secret].length > 256)
  )
    return bad;
  return { ok: true, value: { url, events: [...requested], secret } };
}

// Only global unicast. Deny transition ranges (including mapped IPv4, NAT64 and 6to4),
// documentation, benchmarking, shared space and cloud infrastructure addresses.
function publicAddress(address: string) {
  if (isIP(address) === 6) {
    const ip = new URL(`http://[${address}]`).hostname.slice(1, -1);
    return (
      /^[23][0-9a-f]{3}:/.test(ip) &&
      !/^(2001:(:|[0-9a-f]{1,2}:|1[0-9a-f]{2}:|db8:)|2002:|3ff[0-9a-f]:)/.test(ip)
    );
  }
  if (isIP(address) !== 4) return false;
  const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    address === "168.63.129.16"
  );
}

/**
 * Resolves `raw` and returns a target pinned to one validated address, or `undefined` when any resolved
 * address is private, link-local, metadata or otherwise non-public (loopback only with `allowLoopback`).
 */
export async function resolveSafeWebhookTarget(
  raw: string,
  allowLoopback: boolean,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ResolvedWebhookTarget | undefined> {
  if (raw.length > 2048 || /[\s\\#]/.test(raw)) return;
  const target = URL.parse(raw);
  if (!target || target.username || target.password) return;
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const local = allowLoopback && isLoopbackHost(host);
  if (target.protocol !== "https:" && !(local && target.protocol === "http:")) return;
  const addresses = isIP(host) ? [{ address: host }] : await boundedDnsLookup(host, options);
  if (
    !addresses.length ||
    !addresses.every(({ address }) => (local ? isLoopbackHost(address) : publicAddress(address)))
  )
    return;
  const address = addresses.find((row) => isIP(row.address) === 4)?.address ?? addresses[0]?.address;
  if (!address) return;
  // Dial exactly the validated literal. Never pass a DNS name back to the transport.
  const authority = target.host;
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  if (isIP(target.hostname.replace(/^\[|\]$/g, "")) === 0) return;
  return { url: target.href, authority, serverName: host };
}

type Subscription = RegisteredWebhook & { target: ResolvedWebhookTarget; cancellation: AbortController };
type Delivery = { subscription: Subscription; payload: WebhookPayload };

export interface SignedWebhookDelivery {
  readonly target: ResolvedWebhookTarget;
  readonly secret: string;
  readonly body: string;
  readonly event: string;
  readonly deliveryId: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
  /** HTTP attempts before throwing (default 3). */
  readonly attempts?: number;
}

/**
 * POSTs a signed JSON body to the pinned address: `attempts` (default 3) tries with 100 ms, 200 ms, ...
 * backoff on network errors, 408, 429 and 5xx; other non-2xx statuses throw at once. Returns quietly when
 * `signal` aborts.
 */
export async function deliverSignedWebhook(delivery: SignedWebhookDelivery): Promise<void> {
  const { target, secret, body, signal } = delivery;
  const send = delivery.fetch ?? fetch;
  const last = Math.max(1, delivery.attempts ?? 3) - 1;
  for (let attempt = 0; attempt <= last; attempt++) {
    if (attempt) {
      try {
        await delay(100 * 2 ** (attempt - 1), undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    }
    if (signal.aborted) return;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), delivery.timeoutMs);
    let response: Response;
    try {
      response = await send(target.url, {
        method: "POST",
        redirect: "error",
        proxy: false,
        keepalive: false,
        tls: { serverName: target.serverName, rejectUnauthorized: true },
        signal: AbortSignal.any([timeout.signal, signal]),
        headers: {
          host: target.authority,
          "content-type": "application/json",
          "x-belljar-event": delivery.event,
          "x-belljar-delivery-id": delivery.deliveryId,
          "x-belljar-signature-256": signWebhookPayload(body, secret),
        },
        body,
      });
      await response.body?.cancel();
    } catch (error) {
      if (signal.aborted) return;
      if (attempt === last) throw error;
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) return;
    if (attempt === last || (response.status < 500 && response.status !== 429 && response.status !== 408))
      throw new Error(`webhook_rejected:${response.status}`);
  }
}

function deliver({ subscription, payload }: Delivery, timeoutMs: number) {
  return deliverSignedWebhook({
    target: subscription.target,
    secret: subscription.secret,
    body: JSON.stringify(payload),
    event: payload.event,
    deliveryId: payload.deliveryId,
    timeoutMs,
    signal: subscription.cancellation.signal,
  });
}

const MAX_WEBHOOKS = 4096;
const MAX_WEBHOOKS_PER_TENANT = 16;
const MAX_ACTIVE = 4;
const MAX_ACTIVE_PER_TENANT = 1;
const MAX_QUEUED_PER_TENANT = 32;
const MAX_QUEUED = 4096;
const metaToWebhook = ({ principalId: _p, ...webhook }: StoredWebhookMeta): Webhook => webhook;

/**
 * Without a `controlStore`, process-local: the registration pins an address for its lifetime, including every
 * retry, and deliveries queue per tenant, pumped round-robin so one slow tenant holds at most one slot.
 * With one, subscriptions and deliveries persist (see `DurableWebhookQueue`); call `hydrate()` at startup.
 */
export class WebhookRegistry {
  private readonly tenants = new Map<string, Map<string, Subscription>>();
  /** Insertion order is the round-robin order; a tenant moves to the back after each dispatch. */
  private readonly queues = new Map<string, Delivery[]>();
  private readonly activeByTenant = new Map<string, number>();
  private queued = 0;
  private readonly active = new Set<Promise<void>>();
  private closed = false;
  private size = 0;
  private resolving = 0;
  private readonly memoryDlq = new MemoryDeadLetters<Delivery>();
  private readonly durable: DurableWebhookQueue | undefined;
  private readonly known = new Set<string>();
  private readonly targets = new Map<string, { url: string; target: ResolvedWebhookTarget }>();
  dropped = 0;
  failed = 0;

  constructor(private readonly options: WebhookOptions = {}) {
    const store = options.controlStore;
    const timeoutMs = options.webhookTimeoutMs ?? 5000;
    this.durable =
      store &&
      new DurableWebhookQueue(store, {
        maxAttempts: Math.max(1, options.maxAttempts ?? 3),
        retryBackoffMs: options.retryBackoffMs ?? 1000,
        timeoutMs,
        pollIntervalMs: options.dlqPollIntervalMs ?? 250,
        claimOwner: options.claimOwner ?? randomUUID(),
        onFailure: (kind) => (kind === "dropped" ? this.dropped++ : this.failed++),
        send: async (hook, { deliveryId, event, payloadJson: body }, signal) => {
          const cached = this.targets.get(hook.id);
          let target = cached?.url === hook.url ? cached.target : undefined;
          if (!target) {
            // Resolved lazily, so one receiver's DNS outage never blocks startup; refusal dead-letters.
            target = await resolveSafeWebhookTarget(hook.url, options.allowLoopbackWebhooks === true, {
              signal,
              timeoutMs,
            }).catch((cause: unknown) => {
              if (signal.aborted) return undefined;
              return Promise.reject(new Error("webhook_resolution_failed", { cause }));
            });
            if (signal.aborted) return;
            if (!target) throw new Error("webhook_destination_refused");
            this.targets.set(hook.id, { url: hook.url, target });
          }
          const delivery = { target, secret: hook.secret, body, event, deliveryId, timeoutMs, signal };
          await deliverSignedWebhook({ ...delivery, attempts: 1 });
        },
      });
  }

  protected subscribed(principal: string) {
    return this.tenants.has(principal) || this.known.has(principal);
  }

  get outstanding() {
    return this.queued + this.active.size + (this.durable?.outstanding ?? 0);
  }

  /** Loads persisted subscription metadata and resumes pending deliveries. Returns the subscription count. */
  async hydrate(): Promise<number> {
    const hooks = (await this.options.controlStore?.listWebhookMetas()) ?? [];
    for (const hook of hooks) this.known.add(hook.principalId);
    this.durable?.kick();
    return hooks.length;
  }

  private requeue(principal: string, job: Delivery) {
    if (job.subscription.cancellation.signal.aborted || this.closed) return false;
    this.queues.set(principal, [...(this.queues.get(principal) ?? []), job]);
    this.queued++;
    this.pump();
    return true;
  }

  async handle(req: Request, principal: string, requestId: string, permits?: (url: URL) => boolean) {
    const path = new URL(req.url).pathname;
    const headers = { "cache-control": "no-store", "x-request-id": requestId };
    const error = (status: number, code: string, reason: string) =>
      Response.json({ error: { code, reason, requestId } }, { status, headers });
    const ops = this.durable?.deadLetterOps() ?? this.memoryDlq.ops((p, job) => this.requeue(p, job));
    const dlq = await handleDeadLetterRoute(req, principal, headers, error, ops);
    if (dlq) return dlq;
    const missing = () => error(404, "not_found", "webhook_not_found");
    const records = this.tenants.get(principal);
    const store = this.options.controlStore;
    if (req.method === "DELETE") {
      const id = /^\/v1\/webhooks\/([^/]+)$/.exec(path)?.[1];
      const entry = id && records?.get(id);
      if (!id || !(entry || (store && (await store.deleteWebhook(principal, id))))) return missing();
      this.targets.delete(id);
      if (entry && records) {
        records.delete(id);
        if (!records.size) this.tenants.delete(principal);
        this.size--;
        entry.cancellation.abort();
        const queue = this.queues.get(principal) ?? [];
        const kept = queue.filter((job) => job.subscription !== entry);
        this.queued -= queue.length - kept.length;
        if (kept.length) this.queues.set(principal, kept);
        else this.queues.delete(principal);
        this.memoryDlq.drop((e) => e.job.subscription === entry);
      }
      this.options.onMutation?.("webhook.deleted", { principalId: principal, webhookId: id });
      return new Response(null, { status: 204, headers });
    }
    if (path !== "/v1/webhooks") return missing();
    if (req.method === "GET") {
      const live = Array.from(records?.values() ?? [], (x) => x.webhook);
      const webhooks = store ? (await store.listWebhookMetas(principal)).map(metaToWebhook) : live;
      return Response.json({ webhooks }, { headers });
    }
    if (req.method !== "POST") return missing();
    if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return error(415, "unsupported_media_type", "expected_application_json");
    const input = await readBoundedJson(req, 8192);
    if (!input.ok)
      return error(input.reason === "payload_too_large" ? 413 : 400, "bad_request", input.reason);
    const decoded = decodeCreateWebhook(input.value);
    if (!decoded.ok) return error(400, "bad_request", decoded.reason);
    const { url, events, secret = randomBytes(32).toString("hex") } = decoded.value;
    if (permits && !permits(new URL(url))) return error(403, "forbidden", "webhook_origin_forbidden");
    const full = async () =>
      store
        ? (await store.listWebhookMetas(principal)).length >= MAX_WEBHOOKS_PER_TENANT ||
          (await store.listWebhookMetas()).length >= MAX_WEBHOOKS
        : this.size >= MAX_WEBHOOKS || (records?.size ?? 0) >= MAX_WEBHOOKS_PER_TENANT;
    const limited = () => error(429, "capacity_refused", "webhook_limit");
    if ((await full()) || this.resolving >= 32) return limited();
    this.resolving++;
    let target: Subscription["target"] | undefined;
    try {
      target = await resolveSafeWebhookTarget(url, this.options.allowLoopbackWebhooks === true, {
        signal: req.signal,
        timeoutMs: this.options.webhookTimeoutMs ?? 5000,
      });
    } catch {
      return error(400, "bad_request", "webhook_resolution_failed");
    } finally {
      this.resolving--;
    }
    if (!target) return error(400, "bad_request", "webhook_destination_refused");
    if (this.closed || req.signal.aborted) return error(503, "service_unavailable", "webhooks_closed");
    const webhook = { id: randomUUID(), url, events, createdAtMs: Date.now() };
    if (store) {
      const saved = await store.saveWebhookIfUnderQuota(
        { ...webhook, principalId: principal, secret },
        { maxPerTenant: MAX_WEBHOOKS_PER_TENANT, maxTotal: MAX_WEBHOOKS },
      );
      if (!saved) return limited();
      this.targets.set(webhook.id, { url, target });
      this.known.add(principal);
    } else {
      if (this.size >= MAX_WEBHOOKS || (this.tenants.get(principal)?.size ?? 0) >= MAX_WEBHOOKS_PER_TENANT)
        return limited();
      const tenant = this.tenants.get(principal) ?? new Map<string, Subscription>();
      tenant.set(webhook.id, { webhook, secret, target, cancellation: new AbortController() });
      this.tenants.set(principal, tenant);
      this.size++;
    }
    // Origin only: webhook paths and queries often carry the receiver's own secret (Slack, Teams).
    const info = { principalId: principal, webhookId: webhook.id, url: new URL(url).origin };
    this.options.onMutation?.("webhook.created", info);
    return Response.json({ webhook, secret }, { status: 201, headers });
  }

  /** Pass `eventId` when another replica may report the same event; it fixes the `deliveryId`. */
  emit(principal: string, event: WebhookEvent, leaseId: string, eventId?: string) {
    if (this.durable)
      return this.closed ? undefined : this.durable.enqueue(principal, event, leaseId, eventId);
    const records = this.tenants.get(principal);
    if (!records) return;
    const occurredAtMs = Date.now();
    for (const subscription of records.values()) {
      if (!subscription.webhook.events.includes(event)) continue;
      const queue = this.queues.get(principal) ?? [];
      if (queue.length >= MAX_QUEUED_PER_TENANT || this.queued >= MAX_QUEUED) {
        this.dropped++;
        continue;
      }
      const deliveryId = webhookDeliveryId(subscription.webhook.id, eventId);
      queue.push({ subscription, payload: { event, leaseId, occurredAtMs, deliveryId } });
      this.queues.set(principal, queue);
      this.queued++;
    }
    this.pump();
  }

  /** The first tenant in round-robin order with queued work and a free per-tenant slot. */
  private nextJob(): { principal: string; job: Delivery } | undefined {
    for (const [principal, queue] of this.queues) {
      if ((this.activeByTenant.get(principal) ?? 0) >= MAX_ACTIVE_PER_TENANT) continue;
      const job = queue.shift();
      this.queues.delete(principal);
      if (!job) continue;
      if (queue.length) this.queues.set(principal, queue);
      this.queued--;
      return { principal, job };
    }
    return undefined;
  }

  private pump() {
    while (this.active.size < MAX_ACTIVE) {
      const next = this.nextJob();
      if (!next) return;
      const { principal, job } = next;
      this.activeByTenant.set(principal, (this.activeByTenant.get(principal) ?? 0) + 1);
      const task = Promise.resolve()
        .then(() => deliver(job, this.options.webhookTimeoutMs ?? 5000))
        .catch((error: unknown) => {
          if (job.subscription.cancellation.signal.aborted) return;
          this.failed++;
          this.memoryDlq.fail(principal, job.subscription.webhook.id, job.payload, error, job);
        })
        .finally(() => {
          const left = (this.activeByTenant.get(principal) ?? 1) - 1;
          if (left > 0) this.activeByTenant.set(principal, left);
          else this.activeByTenant.delete(principal);
          this.active.delete(task);
          this.pump();
        });
      this.active.add(task);
    }
  }

  async close() {
    this.closed = true;
    this.queues.clear();
    this.queued = 0;
    for (const records of this.tenants.values())
      for (const entry of records.values()) entry.cancellation.abort();
    this.tenants.clear();
    this.memoryDlq.drop(() => true);
    this.size = 0;
    await this.durable?.close();
    await Promise.all(this.active);
  }
}
