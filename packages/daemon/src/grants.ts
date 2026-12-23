// SPDX-License-Identifier: Apache-2.0
// Tokens for one lease. A token is its grant's id and a MAC only this process can make, so nothing stored
// here can be used as one, and a retried request gets the same token back.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  type CdpCompatibilityMode,
  type ControlCapability,
  constantTimeEqualUtf8,
  type GrantScope,
  type GrantWire,
  HttpError,
  MAX_CDP_TICKET_TTL_MS,
  MIN_CDP_TICKET_TTL_MS,
} from "@belljar/contracts";

export interface Grant {
  readonly grantId: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly scope: GrantScope;
  readonly capability: ControlCapability;
  expiresAtMs: number;
  readonly compatibility?: CdpCompatibilityMode;
  /** The grant this one was issued with. */
  readonly issuerGrantId?: string;
  /** The most frames a second a live view gets. */
  readonly fps?: number;
  ended?: "revoked" | "expired";
  lostTo?: string;
}

interface Ticket {
  readonly grantId: string;
  readonly expiresAtMs: number;
}

/** An ended grant answers "expired" or "revoked" this long after it would have ended anyway. */
const REMEMBER_MS = 10 * 60_000;
const GRANT = /^belljar_g1_(gr_[0-9a-f]{20})_/;
const TICKET = /^belljar_t1_(tk_[0-9a-f]{20})_/;

const makeId = () => randomUUID().replaceAll("-", "").slice(0, 20);

function refusal(status: 401 | 403 | 410, reason: string, grant?: Grant): HttpError {
  const code = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "lease_expired";
  const who = grant && { principalId: grant.principalId, credentialId: grant.grantId };
  return new HttpError(status, code, reason, undefined, { retryable: false, ...who });
}

export class Grants {
  readonly #secret = randomBytes(32);
  readonly #grants = new Map<string, Grant>();
  readonly #tickets = new Map<string, Ticket>();

  /** `onEnd` closes whatever the grant had opened. */
  constructor(private readonly onEnd: (grant: Grant) => void) {}

  #tokenOf(prefix: "belljar_g1" | "belljar_t1", id: string): string {
    return `${prefix}_${id}_${createHmac("sha256", this.#secret).update(id).digest("base64url")}`;
  }

  issue(details: Omit<Grant, "grantId">): Grant {
    const grant: Grant = { grantId: `gr_${makeId()}`, ...details };
    this.#grants.set(grant.grantId, grant);
    this.#expireLater(grant);
    return grant;
  }

  #expireLater(grant: Grant): void {
    const expire = () => {
      // It may have been given more time.
      if (Date.now() < grant.expiresAtMs) this.#expireLater(grant);
      else this.#end(grant, "expired");
    };
    setTimeout(expire, Math.max(0, grant.expiresAtMs - Date.now())).unref();
  }

  toWire({ grantId, generation, scope, capability, expiresAtMs }: Grant): GrantWire {
    return {
      grantId,
      token: this.#tokenOf("belljar_g1", grantId),
      generation,
      scope,
      capability,
      expiresAtMs,
    };
  }

  /** The grant, while it works. */
  live(grantId: string | undefined): Grant | undefined {
    const grant = this.#grants.get(grantId ?? "");
    return grant && !grant.ended && Date.now() <= grant.expiresAtMs ? grant : undefined;
  }

  #check(grant: Grant, leaseId: string, scopes: readonly GrantScope[]): Grant {
    if (grant.lostTo) throw refusal(410, grant.lostTo, grant);
    if (grant.ended === "revoked") throw refusal(403, "grant_revoked", grant);
    if (!this.live(grant.grantId)) throw refusal(410, "grant_expired", grant);
    if (grant.leaseId !== leaseId) throw refusal(403, "grant_lease_mismatch", grant);
    if (!scopes.includes(grant.scope)) throw refusal(403, "insufficient_scope", grant);
    return grant;
  }

  verify(token: string | undefined, leaseId: string, scopes: readonly GrantScope[]): Grant {
    if (!token) throw refusal(401, "missing_bearer");
    const grantId = GRANT.exec(token)?.[1];
    if (!grantId) throw refusal(401, "invalid_bearer_format");
    const grant = this.#grants.get(grantId);
    if (!grant) throw refusal(401, "unknown_grant");
    if (!constantTimeEqualUtf8(token, this.#tokenOf("belljar_g1", grantId)))
      throw refusal(401, "invalid_grant_token");
    return this.#check(grant, leaseId, scopes);
  }

  /** A short-lived stand-in for a CDP grant, for drivers that can only be given a URL. */
  issueTicket(grant: Grant, ttlMs: number): { token: string; expiresAtMs: number } {
    const ticketId = `tk_${makeId()}`;
    const ttl = Math.min(MAX_CDP_TICKET_TTL_MS, Math.max(MIN_CDP_TICKET_TTL_MS, Math.floor(ttlMs)));
    const expiresAtMs = Math.min(grant.expiresAtMs, Date.now() + ttl);
    this.#tickets.set(ticketId, { grantId: grant.grantId, expiresAtMs });
    return { token: this.#tokenOf("belljar_t1", ticketId), expiresAtMs };
  }

  verifyTicket(token: string, leaseId: string): Grant {
    if (token.startsWith("belljar_sk_")) throw refusal(401, "api_key_in_url_forbidden");
    const ticketId = TICKET.exec(token)?.[1];
    if (!ticketId) throw refusal(401, "invalid_ticket_format");
    const ticket = this.#tickets.get(ticketId);
    const grant = this.#grants.get(ticket?.grantId ?? "");
    if (!ticket || !grant) throw refusal(401, "unknown_ticket");
    if (!constantTimeEqualUtf8(token, this.#tokenOf("belljar_t1", ticketId)))
      throw refusal(401, "invalid_ticket");
    if (Date.now() > ticket.expiresAtMs) throw refusal(410, "ticket_expired", grant);
    return this.#check(grant, leaseId, ["cdp_owner", "cdp_observer"]);
  }

  #end(grant: Grant, how: "revoked" | "expired"): void {
    if (grant.ended) return;
    grant.ended = how;
    this.onEnd(grant);
  }

  /** False when the lease has no such grant. */
  revoke(leaseId: string, grantId: string): boolean {
    const grant = this.#grants.get(grantId);
    if (grant?.leaseId !== leaseId) return false;
    this.#end(grant, "revoked");
    return true;
  }

  /** `lostTo` is for whoever still uses them: why the session is gone though nobody ended it. */
  revokeAll(leaseId: string, lostTo?: string): void {
    for (const grant of this.#grants.values()) {
      if (grant.leaseId !== leaseId) continue;
      grant.lostTo = lostTo;
      this.#end(grant, "revoked");
    }
  }

  sweep(now = Date.now()): void {
    for (const [id, { expiresAtMs }] of this.#tickets) if (now > expiresAtMs) this.#tickets.delete(id);
    for (const [id, { expiresAtMs }] of this.#grants)
      if (now > expiresAtMs + REMEMBER_MS) this.#grants.delete(id);
  }
}
