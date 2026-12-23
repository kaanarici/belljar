// SPDX-License-Identifier: Apache-2.0
// What a request may say, and what it is told when it says something else.
import { describe, expect, test } from "bun:test";
import {
  CatalogOpError,
  decodeCreateLease,
  decodeOpRequest,
  decodeRegisterLeaseSecretRequest,
  decodeStartLeaseTraceRequest,
  describeSessionCapabilities,
  isValidSecretName,
  isValidTraceId,
  MAX_SECRET_VALUE_BYTES,
} from "../src/index.ts";

describe("page reads", () => {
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

describe("secrets", () => {
  const base = { name: "ok", value: "abcdef", allowedOrigins: ["https://example.com"] };
  const decoded = (change: object) => decodeRegisterLeaseSecretRequest({ ...base, ...change });

  test("decodes literal and totp requests with exact, deduplicated origins", () => {
    const allowedOrigins = ["https://app.example.com/", "https://app.example.com"];
    expect(decoded({ name: "app.pass_1", allowedOrigins })).toEqual({
      ok: true,
      value: { name: "app.pass_1", value: "abcdef", allowedOrigins: ["https://app.example.com"] },
    });
    expect(decoded({ type: "totp", value: "JBSWY3DPEHPK3PXP" }).ok).toBe(true);
  });

  test("fails closed on invalid names, origins, types, sizes and unknown keys", () => {
    expect(isValidSecretName("bad name")).toBe(false);
    expect(isValidSecretName("../etc")).toBe(false);
    expect(isValidSecretName("ok_name-1.2")).toBe(true);
    const refused: Array<[object, string]> = [
      [{ name: "bad name" }, "invalid_secret_name"],
      [{ value: "" }, "invalid_secret_value"],
      [{ value: "x".repeat(MAX_SECRET_VALUE_BYTES + 1) }, "secret_value_too_large"],
      [{ type: "hotp" }, "invalid_type"],
      [{ extra: true }, "unknown_field:extra"],
      [
        { allowedOrigins: Array.from({ length: 33 }, (_, i) => `https://s${i}.example.com`) },
        "invalid_allowedOrigins",
      ],
    ];
    for (const origin of [
      "https://*.example.com",
      "https://app.example.com/path",
      "https://app.example.com?q=1",
      "https://app.example.com#frag",
      "https://user:pass@app.example.com",
    ])
      refused.push([{ allowedOrigins: [origin] }, "invalid_allowedOrigins"]);
    for (const [change, reason] of refused) expect(decoded(change)).toEqual({ ok: false, reason });
  });

  test("session capability matrix supports secrets on remote full + MCP when tripwire is wired", () => {
    const remoteFull = describeSessionCapabilities({
      transport: "remote",
      role: "owner",
      capability: "full",
      secretTripwire: true,
    });
    expect(remoteFull.features.secrets).toEqual({ supported: true });

    const remoteInteract = describeSessionCapabilities({
      transport: "remote",
      role: "owner",
      capability: "interact",
      secretTripwire: true,
    });
    expect(remoteInteract.features.secrets).toEqual({
      supported: false,
      reason: "full_capability_required",
    });

    const remoteUnwired = describeSessionCapabilities({
      transport: "remote",
      role: "owner",
      capability: "full",
      secretTripwire: false,
    });
    expect(remoteUnwired.features.secrets).toEqual({
      supported: false,
      reason: "secret_tripwire_unwired",
    });

    const remoteUnwiredInteract = describeSessionCapabilities({
      transport: "remote",
      role: "owner",
      capability: "interact",
      secretTripwire: false,
    });
    expect(remoteUnwiredInteract.secretTripwire).toBe(false);
    expect(remoteUnwiredInteract.features.secrets).toEqual({
      supported: false,
      reason: "secret_tripwire_unwired",
    });

    const mcpRemoteFull = describeSessionCapabilities({
      ...remoteFull,
      surface: "mcp",
    });
    expect(mcpRemoteFull.features.secrets).toEqual({ supported: true });
    const mcpRemoteUnwired = describeSessionCapabilities({
      ...remoteUnwiredInteract,
      surface: "mcp",
    });
    expect(mcpRemoteUnwired.features.secrets).toEqual({
      supported: false,
      reason: "secret_tripwire_unwired",
    });
  });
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

test("a trace id is a file name and never a route", () => {
  expect(isValidTraceId("trace_1-a.b")).toBe(true);
  for (const id of ["../escape", "-dash", "", "start", "stop"]) expect(isValidTraceId(id)).toBe(false);
});

test("decodeCreateLease validates and deduplicates extensionIds", () => {
  const ok = decodeCreateLease({ ttlMs: 30_000, extensionIds: ["ext-a", "ext-b", "ext-a"] });
  expect(ok.ok && ok.value.extensionIds).toEqual(["ext-a", "ext-b"]);
  expect(decodeCreateLease({ ttlMs: 30_000, extensionIds: ["../bad"] })).toEqual({
    ok: false,
    reason: "invalid_extensionIds",
  });
  expect(
    decodeCreateLease({
      ttlMs: 30_000,
      extensionIds: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"],
    }),
  ).toEqual({ ok: false, reason: "invalid_extensionIds" });
});
