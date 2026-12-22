// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  AccessAuditLog,
  type AccessAuditRecord,
  ANON_DENIAL_BUCKET_MS,
  CatalogOpError,
  classifyAnonDenialReason,
  decodeOpRequest,
} from "../src/index.ts";

describe("page reads: one field table for HTTP, CLI and MCP", () => {
  const bad = (op: string, args: object) => decodeOpRequest({ op, args });

  test("accepts listed fields inside their bounds and names what it refuses", () => {
    expect(bad("snapshot", { maxNodes: 2500, interactive: true, includeProvenance: true }).ok).toBe(true);
    expect(bad("watch", { after: 0, limit: 20, waitMs: 500, interactive: true }).ok).toBe(true);
    expect(bad("snapshot", { bogus: 1 })).toEqual({ ok: false, reason: "unknown_field:bogus" });
    expect(bad("snapshot", { maxNodes: 99_999 })).toEqual({ ok: false, reason: "invalid_maxNodes" });
    expect(bad("snapshot", { maxNodes: "5" })).toEqual({ ok: false, reason: "invalid_maxNodes" });
    expect(bad("watch", { after: -1 })).toEqual({ ok: false, reason: "invalid_after" });
    expect(bad("watch", { cursor: 0 })).toEqual({ ok: false, reason: "unknown_field:cursor" });
  });

  test("CatalogOpError carries the HTTP status and whether a retry may help", () => {
    expect(new CatalogOpError("invalid_argument", "invalid_after")).toMatchObject({
      status: 400,
      retryable: false,
    });
    expect(new CatalogOpError("operation_busy")).toMatchObject({ status: 429, retryable: true });
  });
});

describe("I06 AccessAuditLog: 10,000 anonymous denials coalesce into <=1 aggregate write per 10s bucket", () => {
  test("exact reason totals, 0 per-request appends, <=1 aggregate write per bucket, raw ids discarded", () => {
    const emitted: AccessAuditRecord[] = [];
    const log = new AccessAuditLog({ nodeId: "node-a", sink: (r) => emitted.push(r) });
    const baseMs = 1_760_000_000_000;

    // Flood 10,000 anonymous denials across random ids inside one aligned 10 s bucket.
    for (let i = 0; i < 10_000; i++) {
      const ts = baseMs + (i % 9_999);
      const rawReason =
        i % 4 === 0
          ? `unknown_grant:rand_${i}`
          : i % 4 === 1
            ? `invalid_or_expired_handle:h_${i}`
            : i % 4 === 2
              ? "origin_not_allowed"
              : "missing_credentials";
      log.recordAnonymousDenial(classifyAnonDenialReason(rawReason), ts);
    }

    // Zero per-request appends while inside the bucket!
    expect(emitted).toHaveLength(0);
    expect(log.sinkWrites).toBe(0);
    expect(log.anonymousDenials).toBe(10_000);

    // Flush at end of the 10 s bucket -> exactly 1 aggregate write!
    expect(log.flush(baseMs + ANON_DENIAL_BUCKET_MS)).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(log.sinkWrites).toBe(1);
    const bucket = emitted[0];
    expect(bucket).toEqual({
      kind: "anon_deny_bucket",
      nodeId: "node-a",
      bucketStartMs: baseMs,
      bucketEndMs: baseMs + ANON_DENIAL_BUCKET_MS,
      total: 10_000,
      reasons: {
        unknown_grant: 2_500,
        invalid_handle: 2_500,
        invalid_origin: 2_500,
        missing_credentials: 2_500,
      },
    });
    expect(JSON.stringify(bucket)).not.toContain("rand_");
    expect(JSON.stringify(bucket)).not.toContain("h_");
  });
});
