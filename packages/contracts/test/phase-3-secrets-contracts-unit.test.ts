// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { AUDIT_EVENT_TYPES, isAuditEventType } from "../src/audit-types.ts";
import {
  decodeRegisterLeaseSecretRequest,
  describeSessionCapabilities,
  HTTP_V1_ROUTES,
  isValidSecretName,
  MAX_SECRET_VALUE_BYTES,
} from "../src/index.ts";

describe("Phase 3 secret wire contracts", () => {
  test("HTTP_V1_ROUTES exposes encoded lease secret endpoints", () => {
    expect(HTTP_V1_ROUTES.leaseSecrets("lease/1")).toBe("/v1/leases/lease%2F1/secrets");
    expect(HTTP_V1_ROUTES.leaseSecret("lease-1", "api.token-1")).toBe(
      "/v1/leases/lease-1/secrets/api.token-1",
    );
  });

  test("audit event types include secret.registered and secret.deleted", () => {
    expect(isAuditEventType("secret.registered")).toBe(true);
    expect(isAuditEventType("secret.deleted")).toBe(true);
    expect(AUDIT_EVENT_TYPES).toContain("secret.filled");
    expect(AUDIT_EVENT_TYPES).toContain("secret.exfil_blocked");
  });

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
