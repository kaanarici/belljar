// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { AUDIT_EVENT_TYPES, isAuditEventType } from "../src/audit-types.ts";
import { describeSessionCapabilities, HTTP_V1_ROUTES } from "../src/index.ts";
import {
  decodeRegisterLeaseSecretRequest,
  isValidSecretName,
  MAX_INJECT_METHODS,
  MAX_INJECT_PATH_PREFIXES,
  MAX_SECRET_ORIGINS,
  MAX_SECRET_VALUE_BYTES,
  validateBlindInjectValue,
  validateSecretInjectionRule,
} from "../src/secrets-wire.ts";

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

  test("decodes valid literal, totp, header-inject, and cookie-inject requests", () => {
    const literal = decodeRegisterLeaseSecretRequest({
      name: "app.pass_1",
      value: "s3cr3t-value",
      allowedOrigins: ["https://app.example.com/", "https://app.example.com"],
    });
    expect(literal).toEqual({
      ok: true,
      value: {
        name: "app.pass_1",
        value: "s3cr3t-value",
        allowedOrigins: ["https://app.example.com"],
      },
    });

    const totp = decodeRegisterLeaseSecretRequest({
      name: "mfa_seed",
      value: "JBSWY3DPEHPK3PXP",
      type: "totp",
      allowedOrigins: ["https://auth.example.com"],
    });
    expect(totp.ok).toBe(true);

    const headerInject = decodeRegisterLeaseSecretRequest({
      name: "api_token",
      value: "tok_live_987654",
      allowedOrigins: ["https://api.example.com"],
      inject: {
        target: { kind: "header", name: "Authorization", prefix: "Bearer " },
        pathPrefixes: ["/v1/private/", "/v2"],
        methods: ["get", "POST"],
      },
    });
    expect(headerInject).toEqual({
      ok: true,
      value: {
        name: "api_token",
        value: "tok_live_987654",
        allowedOrigins: ["https://api.example.com"],
        inject: {
          target: { kind: "header", name: "Authorization", prefix: "Bearer " },
          pathPrefixes: ["/v1/private", "/v2"],
          methods: ["GET", "POST"],
        },
      },
    });

    const cookieInject = decodeRegisterLeaseSecretRequest({
      name: "session_cookie",
      value: "abc123def456",
      allowedOrigins: ["https://app.example.com"],
      inject: { target: { kind: "cookie", name: "__Host-sid" } },
      allowDomFill: false,
    });
    expect(cookieInject.ok).toBe(true);
  });

  test("fails closed on invalid names, wildcards, oversized values, unknown keys, and totp+inject", () => {
    expect(isValidSecretName("bad name")).toBe(false);
    expect(isValidSecretName("../etc")).toBe(false);
    expect(isValidSecretName("ok_name-1.2")).toBe(true);

    expect(
      decodeRegisterLeaseSecretRequest({
        name: "ok",
        value: "abcdef",
        allowedOrigins: ["https://*.example.com"],
      }),
    ).toEqual({ ok: false, reason: "invalid_allowedOrigins" });

    expect(
      decodeRegisterLeaseSecretRequest({
        name: "ok",
        value: "x".repeat(MAX_SECRET_VALUE_BYTES + 1),
        allowedOrigins: ["https://example.com"],
      }),
    ).toEqual({ ok: false, reason: "secret_value_too_large" });

    expect(
      decodeRegisterLeaseSecretRequest({
        name: "ok",
        value: "abcdef",
        allowedOrigins: ["https://example.com"],
        extra: true,
      }),
    ).toEqual({ ok: false, reason: "unknown_field:extra" });

    expect(
      decodeRegisterLeaseSecretRequest({
        name: "totp_bad",
        value: "JBSWY3DPEHPK3PXP",
        type: "totp",
        allowedOrigins: ["https://example.com"],
        inject: { target: { kind: "header", name: "X-Totp" } },
      }),
    ).toEqual({ ok: false, reason: "totp_cannot_blind_inject" });

    const tooManyOrigins = Array.from(
      { length: MAX_SECRET_ORIGINS + 1 },
      (_, i) => `https://s${i}.example.com`,
    );
    expect(
      decodeRegisterLeaseSecretRequest({ name: "ok", value: "abcdef", allowedOrigins: tooManyOrigins }),
    ).toEqual({ ok: false, reason: "invalid_allowedOrigins" });

    // Strict origins: refuse path, query, fragment, userinfo, and non-loopback http: on inject.
    for (const badOrigin of [
      "https://app.example.com/path",
      "https://app.example.com?q=1",
      "https://app.example.com#frag",
      "https://user:pass@app.example.com",
    ]) {
      expect(
        decodeRegisterLeaseSecretRequest({ name: "ok", value: "abcdef", allowedOrigins: [badOrigin] }),
      ).toEqual({ ok: false, reason: "invalid_allowedOrigins" });
    }
    expect(
      decodeRegisterLeaseSecretRequest({
        name: "insecure_inject",
        value: "tok_123456",
        allowedOrigins: ["http://api.example.com"],
        inject: { target: { kind: "header", name: "Authorization", prefix: "Bearer " } },
      }),
    ).toEqual({ ok: false, reason: "invalid_inject_insecure_origin" });
    expect(
      decodeRegisterLeaseSecretRequest({
        name: "loopback_inject",
        value: "tok_123456",
        allowedOrigins: ["http://127.0.0.1:8080"],
        inject: { target: { kind: "header", name: "Authorization", prefix: "Bearer " } },
      }).ok,
    ).toBe(true);
  });

  test("refuses forbidden injection headers, CRLF/NUL smuggling, bad cookies, and path traversal", () => {
    for (const forbidden of [
      "Host",
      "Connection",
      "Content-Length",
      "Transfer-Encoding",
      "Proxy-Authorization",
      "Cookie",
      "Set-Cookie",
      "Origin",
      "Referer",
      "Sec-Fetch-Site",
      ":authority",
    ]) {
      const res = validateSecretInjectionRule({ target: { kind: "header", name: forbidden } });
      expect(res.ok).toBe(false);
    }

    expect(
      validateSecretInjectionRule({
        target: { kind: "header", name: "X-Auth", prefix: "Bearer \r\nEvil: 1" },
      }),
    ).toEqual({ ok: false, reason: "invalid_inject_prefix" });

    expect(validateBlindInjectValue("tok\r\nX-Injected: 1", { kind: "header", name: "Authorization" })).toBe(
      "invalid_inject_value_chars",
    );
    expect(validateBlindInjectValue("tok\u00e9", { kind: "header", name: "Authorization" })).toBe(
      "invalid_inject_value_chars",
    );
    expect(validateBlindInjectValue("tok\x7f", { kind: "header", name: "Authorization" })).toBe(
      "invalid_inject_value_chars",
    );
    for (const badCookie of ["val; Path=/", 'val"quote', "val,comma", "val\\slash", "val space"]) {
      expect(validateBlindInjectValue(badCookie, { kind: "cookie", name: "sid" })).toBe(
        "invalid_inject_cookie_value",
      );
    }
    expect(validateBlindInjectValue("val\u00e9", { kind: "cookie", name: "sid" })).toBe(
      "invalid_inject_value_chars",
    );

    for (const badPath of [
      "/api/../admin",
      "/api?foo=bar",
      "/api/%2e%2e/admin",
      "/api/%2fadmin",
      "/api/%5cadmin",
      "/api//admin",
    ]) {
      expect(
        validateSecretInjectionRule({
          target: { kind: "header", name: "X-Auth" },
          pathPrefixes: [badPath],
        }),
      ).toEqual({ ok: false, reason: "invalid_inject_pathPrefixes" });
    }

    const tooManyPaths = Array.from({ length: MAX_INJECT_PATH_PREFIXES + 1 }, (_, i) => `/p${i}`);
    expect(
      validateSecretInjectionRule({ target: { kind: "header", name: "X-Auth" }, pathPrefixes: tooManyPaths }),
    ).toEqual({ ok: false, reason: "invalid_inject_pathPrefixes" });

    const tooManyMethods = Array.from(
      { length: MAX_INJECT_METHODS + 1 },
      (_, i) => `M${String.fromCharCode(65 + i)}`,
    );
    expect(
      validateSecretInjectionRule({ target: { kind: "header", name: "X-Auth" }, methods: tooManyMethods }),
    ).toEqual({ ok: false, reason: "invalid_inject_methods" });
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
