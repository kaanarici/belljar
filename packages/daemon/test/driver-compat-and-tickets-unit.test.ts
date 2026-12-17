// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  AccessAuditLog,
  type AccessAuditRecord,
  decodeControlRequest,
  matchCdpDiscoveryPath,
} from "@belljar/contracts";
import { DaemonAuthStore } from "../src/auth.ts";

describe("Slice 06: discovery normalizer, control decoder, loopback tickets, and I06 audit", () => {
  test("matchCdpDiscoveryPath normalizes optional trailing slash without duplicate logic", () => {
    expect(matchCdpDiscoveryPath("/json/version")).toBe("version");
    expect(matchCdpDiscoveryPath("/json/version/")).toBe("version");
    expect(matchCdpDiscoveryPath("/json/list")).toBe("list");
    expect(matchCdpDiscoveryPath("/json/list/")).toBe("list");
    expect(matchCdpDiscoveryPath("/json")).toBe("list");
    expect(matchCdpDiscoveryPath("/json/")).toBe("list");
    expect(matchCdpDiscoveryPath("/json/version//")).toBeNull();
    expect(matchCdpDiscoveryPath("/cdp/json/version", "/cdp")).toBe("version");
    expect(matchCdpDiscoveryPath("/cdp/json/version/", "/cdp")).toBe("version");
    expect(matchCdpDiscoveryPath("/cdp/json/list/", "/cdp")).toBe("list");
    expect(matchCdpDiscoveryPath("/cdp/json/", "/cdp")).toBe("list");
    expect(matchCdpDiscoveryPath("/cdp/ws", "/cdp")).toBeNull();
  });

  test("decodeControlRequest validates extensions and ticketTtlMs scopes strictly", () => {
    expect(
      decodeControlRequest({
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        extensions: ["stagehand-v4"],
      }),
    ).toEqual({
      ok: true,
      value: {
        op: "issue",
        scope: "cdp_owner",
        compatibility: "playwright",
        extensions: ["stagehand-v4"],
      },
    });
    expect(
      decodeControlRequest({ op: "issue", scope: "cdp_observer", extensions: ["stagehand-v4"] }),
    ).toEqual({
      ok: false,
      reason: "extensions_requires_cdp_owner",
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", extensions: [] })).toEqual({
      ok: false,
      reason: "invalid_extensions",
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", ticketTtlMs: 15_000 })).toEqual({
      ok: true,
      value: { op: "issue", scope: "cdp_owner", ticketTtlMs: 15_000 },
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_observer", ticketTtlMs: 5_000 })).toEqual({
      ok: true,
      value: { op: "issue", scope: "cdp_observer", ticketTtlMs: 5_000 },
    });
    expect(decodeControlRequest({ op: "issue", scope: "live_view", ticketTtlMs: 5_000 })).toEqual({
      ok: false,
      reason: "ticket_requires_cdp_scope",
    });
    expect(decodeControlRequest({ op: "issue", scope: "cdp_owner", ticketTtlMs: 120_000 })).toEqual({
      ok: false,
      reason: "invalid_ticketTtlMs",
    });
  });

  test("DaemonAuthStore loopback tickets enforce lease scope, expiry, revocation, and API-key ban", () => {
    const auth = new DaemonAuthStore({
      apiKeys: [
        {
          keyId: "k1",
          key: "belljar_sk_test_key_1",
          principalId: "proj-a",
          capabilityCeiling: "full",
        },
      ],
    });
    const now = 1_700_000_000_000;
    const ownerGrant = auth.issueGrant({
      leaseId: "lease-a",
      generation: 1,
      principalId: "proj-a",
      scope: "cdp_owner",
      capability: "full",
      expiresAtMs: now + 60_000,
      creatorKeyId: "k1",
      creatorKeyVersion: 1,
      compatibility: "playwright",
    });

    const ticket = auth.issueCdpTicket(ownerGrant.grantId, 1_000, now);
    expect(ticket).not.toBeNull();
    expect(ticket!.token.startsWith("belljar_t1_")).toBe(true);
    expect(ticket!.expiresAtMs).toBe(now + 1_000);

    // Valid on matching lease before expiry
    const ok = auth.verifyCdpTicket(ticket!.token, { leaseId: "lease-a", nowMs: now + 500 });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.grant.grantId).toBe(ownerGrant.grantId);
      expect(ok.grantToken).toBe(ownerGrant.token);
    }

    // Wrong lease refused with authenticated denial metadata
    const wrongLease = auth.verifyCdpTicket(ticket!.token, { leaseId: "lease-b", nowMs: now + 500 });
    expect(wrongLease.ok).toBe(false);
    if (!wrongLease.ok) {
      expect(wrongLease.status).toBe(403);
      expect(wrongLease.reason).toBe("ticket_lease_mismatch");
      expect(wrongLease.principalId).toBe("proj-a");
      expect(wrongLease.credentialId).toBe(ticket!.ticketId);
    }

    // API key or grant token passed as ticket rejected
    const apiKeyErr = auth.verifyCdpTicket("belljar_sk_test_key_1", { leaseId: "lease-a", nowMs: now + 500 });
    expect(apiKeyErr).toEqual({ ok: false, status: 401, reason: "api_key_in_url_forbidden" });
    const grantAsTicket = auth.verifyCdpTicket(ownerGrant.token, { leaseId: "lease-a", nowMs: now + 500 });
    expect(grantAsTicket).toEqual({ ok: false, status: 401, reason: "invalid_ticket_format" });

    // Expired ticket refused with 410
    const expired = auth.verifyCdpTicket(ticket!.token, { leaseId: "lease-a", nowMs: now + 1_500 });
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.status).toBe(410);
      expect(expired.reason).toBe("ticket_expired");
      expect(expired.principalId).toBe("proj-a");
    }

    // Revoking grant immediately invalidates tickets minted for it with authenticated 403
    const ticket2 = auth.issueCdpTicket(ownerGrant.grantId, 10_000, now)!;
    expect(auth.revokeGrant("lease-a", ownerGrant.grantId)).toBe(true);
    const revoked = auth.verifyCdpTicket(ticket2.token, { leaseId: "lease-a", nowMs: now + 100 });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) {
      expect(revoked.status).toBe(403);
      expect(revoked.reason).toBe("grant_revoked");
      expect(revoked.principalId).toBe("proj-a");
    }
  });

  test("I06: 10,000 anonymous ticket denials coalesce into <=1 aggregate write with zero credential leakage", () => {
    const records: AccessAuditRecord[] = [];
    const audit = new AccessAuditLog({
      nodeId: "node-i06",
      sink: (r) => records.push(r),
    });
    const bucketBase = 1_700_000_000_000;
    for (let i = 0; i < 10_000; i++) {
      audit.recordAnonymousDenial("invalid_token", bucketBase + (i % 9_000));
    }
    expect(records.length).toBe(0);
    expect(audit.flush(bucketBase + 10_000)).toBe(true);
    expect(records.length).toBe(1);
    const bucket = records[0]!;
    expect(bucket.kind).toBe("anon_deny_bucket");
    if (bucket.kind === "anon_deny_bucket") {
      expect(bucket.total).toBe(10_000);
      expect(bucket.reasons.invalid_token).toBe(10_000);
    }
  });
});
