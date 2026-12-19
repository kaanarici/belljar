// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import {
  AccessAuditLog,
  type AccessAuditRecord,
  ANON_DENIAL_BUCKET_MS,
  CATALOG_CLI_SPECS,
  CATALOG_MCP_TOOLS,
  CATALOG_MIN_CLIENT_VERSION,
  CATALOG_VERSION,
  CatalogDispatcher,
  CatalogOpError,
  catalogRightsForControl,
  classifyAnonDenialReason,
  decodeOpRequest,
  negotiateCatalogVersion,
  parseCatalogCliInput,
  validateCatalogOpInput,
} from "../src/index.ts";

describe("generated operation catalog: version negotiation, validation, and dispatch", () => {
  test("negotiates 1.0..1.1 and rejects unsupported versions with version_unsupported (426)", () => {
    expect(negotiateCatalogVersion("1.0")).toEqual({ ok: true, version: "1.0" });
    expect(negotiateCatalogVersion("1.1")).toEqual({ ok: true, version: "1.1" });
    for (const bad of ["", "0.9", "1.2", "2.0", "1", "v1.1", "abc"]) {
      const res = negotiateCatalogVersion(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("version_unsupported");
    }
    expect(CATALOG_MIN_CLIENT_VERSION).toBe("1.0");
    expect(CATALOG_VERSION).toBe("1.1");
  });

  test("enforces per-field since versions and rejects unknown fields", () => {
    expect(validateCatalogOpInput("snapshot", { diff: false, includeProvenance: true }, "1.1").ok).toBe(true);
    const n1Snap = validateCatalogOpInput("snapshot", { diff: false, includeProvenance: true }, "1.0");
    expect(n1Snap).toEqual({
      ok: false,
      code: "invalid_argument",
      reason: "unknown_field:snapshot.includeProvenance",
    });

    expect(validateCatalogOpInput("watch", { after: 0, limit: 10, interactive: true }, "1.1").ok).toBe(true);
    const n1Watch = validateCatalogOpInput("watch", { after: 0, interactive: true }, "1.0");
    expect(n1Watch).toEqual({
      ok: false,
      code: "invalid_argument",
      reason: "unknown_field:watch.interactive",
    });

    expect(validateCatalogOpInput("snapshot", { bogus: 1 }, "1.1")).toEqual({
      ok: false,
      code: "invalid_argument",
      reason: "unknown_field:snapshot.bogus",
    });
    expect(validateCatalogOpInput("watch", { after: -1 }, "1.1")).toEqual({
      ok: false,
      code: "invalid_argument",
      reason: "watch.after_below_min",
    });
  });

  test("decodeOpRequest delegates snapshot and watch to generated validators", () => {
    expect(decodeOpRequest({ op: "snapshot", args: { maxNodes: 2500, interactive: true } }).ok).toBe(true);
    expect(decodeOpRequest({ op: "watch", args: { after: 0, limit: 20, waitMs: 500 } }).ok).toBe(true);
    expect(decodeOpRequest({ op: "watch", args: { cursor: 0 } })).toEqual({
      ok: false,
      reason: "unknown_field:watch.cursor",
    });
    expect(decodeOpRequest({ op: "snapshot", args: { maxNodes: 99_999 } })).toEqual({
      ok: false,
      reason: "snapshot.maxNodes_above_max",
    });
  });

  test("CLI flag parser and MCP tool table are generated from the same catalog", () => {
    expect(Object.keys(CATALOG_CLI_SPECS).sort()).toEqual(["snapshot", "watch"]);
    expect(CATALOG_MCP_TOOLS.map((t) => t.name)).toEqual(["browser_snapshot", "browser_watch"]);
    expect(parseCatalogCliInput("watch", { after: "5", "wait-ms": "250", interactive: true })).toEqual({
      ok: true,
      value: { after: 5, waitMs: 250, interactive: true },
    });
    expect(parseCatalogCliInput("watch", { after: "abc" })).toEqual({
      ok: false,
      reason: "invalid_flag:--after_must_be_integer",
    });
  });

  test("CatalogDispatcher enforces version -> auth -> rights -> schema and audits denials", async () => {
    const records: AccessAuditRecord[] = [];
    const auditLog = new AccessAuditLog({ nodeId: "unit-node", sink: (r) => records.push(r) });
    const dispatcher = new CatalogDispatcher<{ id: string }>({
      snapshot: async () => ({
        snapshotId: 1,
        url: "https://a.test/",
        title: "A",
        tree: 'page "A"',
        nodes: {},
        nodeCount: 1,
        interactiveCount: 0,
        diffMode: "full",
        estimatedTokens: 3,
        savedTokens: 0,
        webMcpTools: [],
        snapshotMs: 1,
        capturedAtMs: 1,
        cursor: 0,
      }),
      watch: async () => ({ cursor: 1, events: [], hasMore: false, truncated: false, droppedBefore: 0 }),
    });

    await expect(
      dispatcher.invoke(
        { id: "s1" },
        {
          op: "snapshot",
          args: {},
          clientVersion: "2.0",
          auth: { authenticated: true, principalId: "p1", rights: ["session:read"] },
          auditLog,
        },
      ),
    ).rejects.toMatchObject({ code: "version_unsupported", status: 426, retryable: false });

    await expect(
      dispatcher.invoke(
        { id: "s1" },
        {
          op: "watch",
          args: {},
          clientVersion: "1.1",
          auth: { authenticated: false, rights: [] },
          auditLog,
        },
      ),
    ).rejects.toMatchObject({ code: "unauthenticated", status: 401, retryable: false });

    await expect(
      dispatcher.invoke(
        { id: "s1" },
        {
          op: "snapshot",
          args: {},
          clientVersion: "1.1",
          auth: { authenticated: true, principalId: "p1", credentialId: "k1", rights: [] },
          auditLog,
        },
      ),
    ).rejects.toMatchObject({ code: "forbidden", status: 403, retryable: false });

    expect(catalogRightsForControl("observer", "read")).toEqual(["session:read"]);
    expect(catalogRightsForControl("owner", "full")).toEqual([
      "session:read",
      "session:write",
      "session:control",
    ]);

    const ok = await dispatcher.invoke(
      { id: "s1" },
      {
        op: "watch",
        args: { after: 0 },
        clientVersion: "1.1",
        auth: { authenticated: true, principalId: "p1", rights: ["session:read"] },
        auditLog,
      },
    );
    expect(ok.negotiatedVersion).toBe("1.1");
    expect(ok.value.cursor).toBe(1);
    expect(records.filter((r) => r.kind === "auth_deny")).toHaveLength(2);
    auditLog.flush(Date.now() + ANON_DENIAL_BUCKET_MS, true);
    expect(records.filter((r) => r.kind === "anon_deny_bucket")).toHaveLength(1);
  });

  test("CatalogOpError exposes stable HTTP status and retryable metadata", () => {
    const err = new CatalogOpError("version_unsupported", "client_2.0");
    expect(err.status).toBe(426);
    expect(err.retryable).toBe(false);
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
