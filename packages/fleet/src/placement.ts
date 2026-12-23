// SPDX-License-Identifier: Apache-2.0
// Finds a daemon for each new session. A daemon that said no is left for the next one; a daemon that may have
// said yes is asked again under the same key until it says which.

import { randomUUID } from "node:crypto";
import {
  type CreateLease,
  type CreateReply,
  canonicalWireJson,
  HTTP_V1_ROUTES,
  HttpError,
  ignored,
  inTurn,
  type LeaseStatus,
  type PendingLease,
  sha256Hex,
  type WireErrorBody,
} from "@belljar/contracts";
import type { Route } from "./handles.ts";
import type { Intent, IntentKey, Intents } from "./intents.ts";
import type { Node, Nodes } from "./nodes.ts";

const log = ignored("placement");

const MAX_NODES = 3;
const ANSWER_MS = 10_000;

export interface Placed {
  readonly status: number;
  readonly node: Node;
  readonly bootId: string;
  readonly reply: CreateReply;
}

/** A create that may have started a session. Asking again with the same key finds out. */
const unknown = () =>
  new HttpError(503, "placement_unknown", "node_create_uncertain", 1_000, { retryable: true });
export const leaseLost = () =>
  new HttpError(410, "lease_lost", "owner_boot_lost", undefined, { retryable: false });

export class Placement {
  readonly creates = { accepted: 0, replayed: 0, refused: 0, error: 0 };
  readonly refusals = new Map<string, number>();

  constructor(
    private readonly nodes: Nodes,
    private readonly intents: Intents,
    /** Writes a session down, before anyone hears of it. More than once if nobody knows whether it worked. */
    private readonly onPlaced: (route: Route, acquired: PendingLease) => Promise<unknown>,
    private readonly fetch: typeof globalThis.fetch,
  ) {}

  refused(reason: string, retryAfterMs = 1_000): HttpError {
    this.creates.refused += 1;
    this.refusals.set(reason, (this.refusals.get(reason) ?? 0) + 1);
    return new HttpError(429, "capacity_refused", reason, retryAfterMs);
  }

  create(
    key: IntentKey,
    asked: CreateLease,
    waitMs: number,
    headers: Readonly<Record<string, string>>,
    /** The daemon it has to be on, if only one will do. */
    only?: string,
  ): Promise<Placed> {
    const bodyHash = sha256Hex(canonicalWireJson(asked));
    return inTurn(`create ${JSON.stringify(key)}`, async () => {
      let intent: Intent | undefined = await this.intents.open(key, bodyHash);
      if (intent.bodyHash !== bodyHash)
        throw new HttpError(409, "idempotency_conflict", "create_body_mismatch");
      while (intent) {
        const step = await this.#advance(intent, asked, waitMs, headers, only);
        if (step && "reply" in step) return step;
        intent = step ?? (await this.intents.find(key));
      }
      throw unknown();
    });
  }

  /** The placed session, or the intent as it is after one step. Undefined: another router changed it. */
  async #advance(
    intent: Intent,
    asked: CreateLease,
    waitMs: number,
    headers: Readonly<Record<string, string>>,
    only?: string,
  ): Promise<Placed | Intent | undefined> {
    const { state, tried, reason = "capacity_refused", retryAfterMs } = intent;
    if (state === "refused") throw this.refused(reason, retryAfterMs);
    if (state === "lost") throw leaseLost();
    const node = intent.nodeId ? this.nodes.get(intent.nodeId) : undefined;
    if (state === "accepted") return this.#replay(intent, node, waitMs, headers);
    if (!intent.nodeId) {
      const next = tried.length < MAX_NODES ? this.nodes.pick(tried, only) : undefined;
      if (next)
        return this.intents.change(intent, { nodeId: next.nodeId, attemptId: `router-${randomUUID()}` });
      if (tried.length) return this.intents.change(intent, { state: "refused", reason, retryAfterMs });
      // No daemon was asked, so this says nothing about later: the key stays free.
      await this.intents.drop(intent);
      throw this.refused("no_eligible_nodes");
    }
    if (!node) return this.intents.change(intent, { state: "lost" });

    const { status, body } = await this.#send(node, intent, asked, waitMs, headers);
    if (status === 201 || status === 202) {
      const reply = body as CreateReply;
      const { acquired, bootId = "" } = reply;
      const route = { nodeId: node.nodeId, bootId, leaseId: acquired.leaseId, principalId: intent.tenantId };
      const change = { state: "accepted", bootId, acquired } as const;
      const isMine = await this.onPlaced(route, acquired)
        .then(() => this.intents.change(intent, change))
        .catch((error: unknown) => {
          // The session is there. Asking again with the same key finds it.
          log(error);
          throw unknown();
        });
      if (!isMine) return undefined;
      this.creates.accepted += 1;
      return { status, node, bootId, reply };
    }
    const { error } = body as WireErrorBody;
    if (status === 429 && error.code === "capacity_refused") {
      const refusal = { reason: error.reason, retryAfterMs: error.retryAfterMs };
      const next = { nodeId: undefined, attemptId: undefined, tried: [...tried, node.nodeId], ...refusal };
      return this.intents.change(intent, next);
    }
    if (status === 410) return this.intents.change(intent, { state: "lost" });
    // The request itself is refused, and would be anywhere else.
    await this.intents.drop(intent);
    const { message, retryable } = error;
    throw new HttpError(status, error.code, error.reason, error.retryAfterMs, { retryable, message });
  }

  async #send(
    node: Node,
    { attemptId = "" }: Intent,
    asked: CreateLease,
    waitMs: number,
    headers: Readonly<Record<string, string>>,
  ): Promise<{ status: number; body: CreateReply | WireErrorBody }> {
    node.sent += 1;
    try {
      const answer = await this.fetch(`${node.origin}${HTTP_V1_ROUTES.leases}?waitMs=${waitMs}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "idempotency-key": attemptId },
        body: JSON.stringify(asked),
        redirect: "error",
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      if (answer.status < 500) return { status: answer.status, body: (await answer.json()) as CreateReply };
      await answer.body?.cancel();
    } catch {
      // Not asked for new sessions again until it answers a poll.
      node.capacity = undefined;
    }
    this.creates.error += 1;
    throw unknown();
  }

  /** A session placed earlier, as its daemon describes it now, with the owner's token. */
  async #replay(
    { bootId = "", acquired }: Intent,
    node: Node | undefined,
    waitMs: number,
    headers: Readonly<Record<string, string>>,
  ): Promise<Placed> {
    if (!node || !acquired) throw leaseLost();
    const path = `${HTTP_V1_ROUTES.lease(acquired.leaseId)}?include=owner&waitMs=${waitMs}`;
    const signal = AbortSignal.timeout(ANSWER_MS);
    const answer = await this.fetch(`${node.origin}${path}`, { headers, signal }).catch(log);
    if (answer?.status === 404 || answer?.status === 410) throw leaseLost();
    if (!answer?.ok)
      throw new HttpError(503, "owner_unreachable", "accepted_replay_node_unreachable", 1_000, {
        retryable: true,
      });
    const status = (await answer.json()) as LeaseStatus;
    this.creates.replayed += 1;
    const reply = { handle: acquired.leaseId, bootId, acquired, status };
    return { status: status.ready || status.retirement ? 201 : 202, node, bootId, reply };
  }
}
