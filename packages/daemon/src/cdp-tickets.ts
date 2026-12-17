// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomUUID } from "node:crypto";
import {
  constantTimeEqualUtf8,
  hashScopedToken,
  MAX_CDP_TICKET_TTL_MS,
  MIN_CDP_TICKET_TTL_MS,
} from "@belljar/contracts";
import type * as ActorPolicy from "./actor-policy.ts";

interface StoredCdpTicket {
  readonly ticketId: string;
  readonly tokenHash: string;
  readonly grantId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: "cdp_owner" | "cdp_observer";
  readonly expiresAtMs: number;
  revoked: boolean;
}

export type VerifyCdpTicketResult =
  | { ok: true; grant: ActorPolicy.StoredGrantRecord; ticketId: string; grantToken: string }
  | {
      ok: false;
      status: 401 | 403 | 410;
      reason: string;
      principalId?: string;
      credentialId?: string;
    };

/** Short-lived, lease- and grant-scoped loopback URL tickets for headerless CDP drivers. */
export class CdpTicketStore {
  private readonly ticketsById = new Map<string, StoredCdpTicket>();

  constructor(private readonly bootSecret: Buffer) {}

  issue(
    grant: ActorPolicy.StoredGrantRecord,
    ttlMs = 30_000,
    nowMs = Date.now(),
  ): { ticketId: string; token: string; expiresAtMs: number } | null {
    if (grant.revoked || nowMs > grant.expiresAtMs) return null;
    if (grant.scope !== "cdp_owner" && grant.scope !== "cdp_observer") return null;
    const clampedTtl = Math.min(MAX_CDP_TICKET_TTL_MS, Math.max(MIN_CDP_TICKET_TTL_MS, Math.floor(ttlMs)));
    const expiresAtMs = Math.min(grant.expiresAtMs, nowMs + clampedTtl);
    const ticketId = `tk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const mac = createHmac("sha256", this.bootSecret)
      .update(
        `belljar-cdp-ticket-v1|${ticketId}|${grant.grantId}|${grant.leaseId}|${grant.generation}|${grant.principalId}|${grant.scope}|${expiresAtMs}`,
      )
      .digest("base64url");
    const token = `belljar_t1_${ticketId}_${mac}`;
    this.ticketsById.set(ticketId, {
      ticketId,
      tokenHash: hashScopedToken(token),
      grantId: grant.grantId,
      leaseId: grant.leaseId,
      generation: grant.generation,
      principalId: grant.principalId,
      scope: grant.scope,
      expiresAtMs,
      revoked: false,
    });
    return { ticketId, token, expiresAtMs };
  }

  verify(
    rawTicket: string | undefined,
    expected: { leaseId?: string; nowMs?: number },
    resolveGrant: (grantId: string) => {
      grant: ActorPolicy.StoredGrantRecord | undefined;
      creatorRevoked: boolean;
      deriveToken: (g: ActorPolicy.StoredGrantRecord) => string;
      onGrantExpired: (g: ActorPolicy.StoredGrantRecord) => void;
    },
  ): VerifyCdpTicketResult {
    if (!rawTicket) return { ok: false, status: 401, reason: "missing_ticket" };
    if (rawTicket.startsWith("belljar_sk_")) {
      return { ok: false, status: 401, reason: "api_key_in_url_forbidden" };
    }
    const prefix = "belljar_t1_";
    if (!rawTicket.startsWith(prefix)) {
      return { ok: false, status: 401, reason: "invalid_ticket_format" };
    }
    const rest = rawTicket.slice(prefix.length);
    const sep = rest.indexOf("_", 3);
    if (sep <= 0) return { ok: false, status: 401, reason: "invalid_ticket_format" };
    const ticketId = rest.slice(0, sep);
    const ticket = this.ticketsById.get(ticketId);
    if (!ticket) return { ok: false, status: 401, reason: "unknown_ticket" };
    if (!constantTimeEqualUtf8(ticket.tokenHash, hashScopedToken(rawTicket))) {
      return { ok: false, status: 401, reason: "invalid_ticket" };
    }
    const authMeta = { principalId: ticket.principalId, credentialId: ticket.ticketId };
    if (ticket.revoked) {
      return { ok: false, status: 403, reason: "grant_revoked", ...authMeta };
    }
    const nowMs = expected.nowMs ?? Date.now();
    if (nowMs > ticket.expiresAtMs) {
      this.ticketsById.delete(ticketId);
      return { ok: false, status: 410, reason: "ticket_expired", ...authMeta };
    }
    if (expected.leaseId !== undefined && ticket.leaseId !== expected.leaseId) {
      return { ok: false, status: 403, reason: "ticket_lease_mismatch", ...authMeta };
    }
    const { grant, creatorRevoked, deriveToken, onGrantExpired } = resolveGrant(ticket.grantId);
    if (!grant || grant.revoked) {
      ticket.revoked = true;
      return { ok: false, status: 403, reason: "grant_revoked", ...authMeta };
    }
    if (creatorRevoked) {
      return { ok: false, status: 403, reason: "creator_key_revoked", ...authMeta };
    }
    if (nowMs > grant.expiresAtMs) {
      onGrantExpired(grant);
      return { ok: false, status: 410, reason: "grant_expired", ...authMeta };
    }
    if (grant.generation !== ticket.generation) {
      return { ok: false, status: 403, reason: "ticket_generation_mismatch", ...authMeta };
    }
    return { ok: true, grant, ticketId, grantToken: deriveToken(grant) };
  }

  revokeForGrant(grantId: string): void {
    for (const ticket of this.ticketsById.values()) {
      if (ticket.grantId === grantId) ticket.revoked = true;
    }
  }

  purgeForGrant(grantId: string): void {
    for (const [id, ticket] of this.ticketsById) {
      if (ticket.grantId === grantId) this.ticketsById.delete(id);
    }
  }

  compactExpired(nowMs: number): void {
    for (const [id, ticket] of this.ticketsById) {
      if (ticket.revoked || nowMs > ticket.expiresAtMs) this.ticketsById.delete(id);
    }
  }
}
