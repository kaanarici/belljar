// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { AUDIT_EVENT_TYPES, isAuditEventType } from "../src/audit-types.ts";
import { describeSessionCapabilities, MemoryArtifactStore } from "../src/index.ts";
import {
  type ArchivedTracesIndex,
  decodeStartLeaseTraceRequest,
  decodeTracePubKeyHeader,
  encodeTracePubKeyHeader,
  isValidTraceId,
  leaseTraceFileKey,
  leaseTraceIndexKey,
  serveArchivedTraces,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
  TRACE_V1_ROUTES,
} from "../src/traces.ts";

describe("Phase 4A trace wire contracts", () => {
  test("route builders, traceId validation, and audit event types", () => {
    expect(TRACE_V1_ROUTES.leaseTraces("lease/1")).toBe("/v1/leases/lease%2F1/traces");
    expect(TRACE_V1_ROUTES.leaseTraceStart("l1")).toBe("/v1/leases/l1/traces/start");
    expect(TRACE_V1_ROUTES.leaseTraceStop("l1")).toBe("/v1/leases/l1/traces/stop");
    expect(TRACE_V1_ROUTES.leaseTrace("l1", "trace-01.a")).toBe("/v1/leases/l1/traces/trace-01.a");
    expect(isValidTraceId("trace_1-a.b")).toBe(true);
    expect(isValidTraceId("../escape")).toBe(false);
    expect(isValidTraceId("-dash")).toBe(false);
    expect(isValidTraceId("")).toBe(false);
    expect(isValidTraceId("start")).toBe(false);
    expect(isValidTraceId("stop")).toBe(false);
    expect(isAuditEventType("trace.started")).toBe(true);
    expect(isAuditEventType("trace.stopped")).toBe(true);
    expect(isAuditEventType("trace.downloaded")).toBe(true);
    expect(AUDIT_EVENT_TYPES).toContain("trace.stopped");
  });

  test("strictly decodes trace start requests and refuses signing keys or unknown fields", () => {
    expect(decodeStartLeaseTraceRequest(undefined)).toEqual({ ok: true, value: {} });
    expect(decodeStartLeaseTraceRequest({ traceId: "run_01", recordCredentialedGets: true })).toEqual({
      ok: true,
      value: { traceId: "run_01", recordCredentialedGets: true },
    });
    expect(decodeStartLeaseTraceRequest({ privateKeyPem: "bad" })).toEqual({
      ok: false,
      reason: "unknown_field:privateKeyPem",
    });
    expect(decodeStartLeaseTraceRequest({ traceId: "../bad" })).toEqual({
      ok: false,
      reason: "invalid_trace_id",
    });
    expect(decodeStartLeaseTraceRequest({ recordCredentialedGets: "yes" })).toEqual({
      ok: false,
      reason: "invalid_recordCredentialedGets",
    });
  });

  test("round-trips PEM public keys through base64url HTTP header encoding", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const encoded = encodeTracePubKeyHeader(pem);
    expect(encoded).not.toContain("\n");
    expect(decodeTracePubKeyHeader(encoded)).toBe(pem);
    expect(decodeTracePubKeyHeader("not valid!!")).toBeNull();
    expect(decodeTracePubKeyHeader(Buffer.from("plain text").toString("base64url"))).toBeNull();
  });

  test("serveArchivedTraces enforces principal isolation and returns digest + pubkey headers", async () => {
    const store = new MemoryArtifactStore();
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const ndjson = '{"kind":"header","traceId":"t1"}\n';
    const index: ArchivedTracesIndex = {
      leaseId: "lease-1",
      traces: [
        {
          traceId: "t1",
          sha256: "a".repeat(64),
          bytes: Buffer.byteLength(ndjson),
          entryCount: 1,
          publicKeyPem: pem,
          droppedExchanges: 0,
          droppedEntries: 0,
          startedAtMs: 1000,
          stoppedAtMs: 2000,
          archivedAtMs: 2001,
        },
      ],
    };
    await store.put(
      leaseTraceIndexKey("tenant-a", "lease-1"),
      new TextEncoder().encode(JSON.stringify(index)),
      {
        contentType: "application/json",
      },
    );
    await store.put(leaseTraceFileKey("tenant-a", "lease-1", "t1"), new TextEncoder().encode(ndjson), {
      contentType: "application/x-ndjson",
    });

    const listRes = await serveArchivedTraces(store, "tenant-a", "lease-1", undefined, "req-1");
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      archived: true,
      traces: [{ traceId: "t1", archived: true }],
    });

    const fileRes = await serveArchivedTraces(store, "tenant-a", "lease-1", "t1", "req-2");
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get(TRACE_SHA256_HEADER)).toBe("a".repeat(64));
    expect(decodeTracePubKeyHeader(fileRes.headers.get(TRACE_PUBKEY_HEADER))).toBe(pem);
    expect(await fileRes.text()).toBe(ndjson);

    // Cross-tenant isolation: tenant-b gets 404.
    const foreign = await serveArchivedTraces(store, "tenant-b", "lease-1", "t1", "req-3");
    expect(foreign.status).toBe(404);
  });

  test("session capability matrix advertises traceRecording across SDK/CLI/MCP with full on remote", () => {
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "full" }).features
        .traceRecording,
    ).toEqual({ supported: true });
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "interact" }).features
        .traceRecording,
    ).toEqual({ supported: false, reason: "full_capability_required" });
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "full", surface: "cli" })
        .features.traceRecording,
    ).toEqual({ supported: true });
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "full", surface: "mcp" })
        .features.traceRecording,
    ).toEqual({ supported: true });
  });
});
