// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isLoopbackHost, readBoundedJson } from "./http-security.ts";

const events = ["lease.created", "lease.ended", "lease.lost", "handoff.paused", "handoff.resumed"] as const;
export type WebhookEvent = (typeof events)[number];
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
export interface WebhookOptions {
  allowLoopbackWebhooks?: boolean;
  webhookTimeoutMs?: number;
  /** Called after a registration is created or deleted (audit hook); gets the URL origin, never the secret. */
  onMutation?: (
    event: "webhook.created" | "webhook.deleted",
    info: { principalId: string; webhookId: string; url?: string },
  ) => void;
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
): Promise<ResolvedWebhookTarget | undefined> {
  if (raw.length > 2048 || /[\s\\#]/.test(raw)) return;
  const target = URL.parse(raw);
  if (!target || target.username || target.password) return;
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const local = allowLoopback && isLoopbackHost(host);
  if (target.protocol !== "https:" && !(local && target.protocol === "http:")) return;
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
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
}

/**
 * POSTs a signed JSON body to the pinned address: 3 attempts with 100 ms / 200 ms backoff on network
 * errors, 408, 429 and 5xx; other non-2xx statuses throw at once. Returns quietly when `signal` aborts.
 */
export async function deliverSignedWebhook(delivery: SignedWebhookDelivery): Promise<void> {
  const { target, secret, body, signal } = delivery;
  const send = delivery.fetch ?? fetch;
  for (let attempt = 0; attempt < 3; attempt++) {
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
      if (attempt === 2) throw error;
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) return;
    if (attempt === 2 || (response.status < 500 && response.status !== 429 && response.status !== 408))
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

/**
 * Process-local. The registration pins an address for its lifetime, including every retry.
 * Deliveries queue per tenant and are pumped round-robin, so one slow tenant holds at most one slot.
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
  dropped = 0;
  failed = 0;

  constructor(private readonly options: WebhookOptions = {}) {}

  protected subscribed(principal: string) {
    return this.tenants.has(principal);
  }

  get outstanding() {
    return this.queued + this.active.size;
  }

  async handle(req: Request, principal: string, requestId: string, permits?: (url: URL) => boolean) {
    const path = new URL(req.url).pathname;
    const headers = { "cache-control": "no-store", "x-request-id": requestId };
    const error = (status: number, code: string, reason: string) =>
      Response.json({ error: { code, reason, requestId } }, { status, headers });
    const missing = () => error(404, "not_found", "webhook_not_found");
    const records = this.tenants.get(principal);
    if (req.method === "DELETE") {
      const id = /^\/v1\/webhooks\/([^/]+)$/.exec(path)?.[1];
      const entry = id && records?.get(id);
      if (!entry || !records) return missing();
      records.delete(entry.webhook.id);
      if (!records.size) this.tenants.delete(principal);
      this.size--;
      entry.cancellation.abort();
      const queue = this.queues.get(principal) ?? [];
      const kept = queue.filter((job) => job.subscription !== entry);
      this.queued -= queue.length - kept.length;
      if (kept.length) this.queues.set(principal, kept);
      else this.queues.delete(principal);
      this.options.onMutation?.("webhook.deleted", { principalId: principal, webhookId: entry.webhook.id });
      return new Response(null, { status: 204, headers });
    }
    if (path !== "/v1/webhooks") return missing();
    if (req.method === "GET")
      return Response.json({ webhooks: Array.from(records?.values() ?? [], (x) => x.webhook) }, { headers });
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
    const full = () =>
      this.size >= MAX_WEBHOOKS || (this.tenants.get(principal)?.size ?? 0) >= MAX_WEBHOOKS_PER_TENANT;
    const limited = () => error(429, "capacity_refused", "webhook_limit");
    if (full() || this.resolving >= 32) return limited();
    this.resolving++;
    let target: Subscription["target"] | undefined;
    try {
      target = await resolveSafeWebhookTarget(url, this.options.allowLoopbackWebhooks === true);
    } catch {
      return error(400, "bad_request", "webhook_resolution_failed");
    } finally {
      this.resolving--;
    }
    if (!target) return error(400, "bad_request", "webhook_destination_refused");
    if (this.closed || req.signal.aborted) return error(503, "service_unavailable", "webhooks_closed");
    if (full()) return limited();
    const webhook = { id: randomUUID(), url, events, createdAtMs: Date.now() };
    const tenant = this.tenants.get(principal) ?? new Map<string, Subscription>();
    tenant.set(webhook.id, { webhook, secret, target, cancellation: new AbortController() });
    this.tenants.set(principal, tenant);
    this.size++;
    // Origin only: webhook paths and queries often carry the receiver's own secret (Slack, Teams).
    const origin = new URL(url).origin;
    this.options.onMutation?.("webhook.created", {
      principalId: principal,
      webhookId: webhook.id,
      url: origin,
    });
    return Response.json({ webhook, secret }, { status: 201, headers });
  }

  emit(principal: string, event: WebhookEvent, leaseId: string) {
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
      queue.push({ subscription, payload: { event, leaseId, occurredAtMs, deliveryId: randomUUID() } });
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
        .catch(() => {
          if (!job.subscription.cancellation.signal.aborted) this.failed++;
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
    this.size = 0;
    await Promise.all(this.active);
  }
}
