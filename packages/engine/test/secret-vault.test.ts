// SPDX-License-Identifier: Apache-2.0
// The secrets of one session.
import { describe, expect, test } from "bun:test";
import { SecretVault } from "../src/egress.ts";

const API = "https://api.example.com";
const OTHER = "https://other.example.com";
const EVIL = "https://evil.example.com/c";

function filled() {
  const lease = new SecretVault(3);
  lease.register("WIDE", "wide-value-222", { allowedOrigins: [API, OTHER] });
  lease.register("LEASE", "lease-only-444", { allowedOrigins: [API] });
  return lease;
}

describe("a session's vault", () => {
  test("requests, streamed bodies, sockets and text are checked against every secret", () => {
    const lease = filled();
    expect(lease.inspectOutbound({ url: `${EVIL}?a=wide-value-222` })?.secretName).toBe("WIDE");
    expect(lease.inspectOutbound({ url: EVIL, headers: { x: "lease-only-444" } })?.secretName).toBe("LEASE");
    expect(lease.inspectOutbound({ url: `${OTHER}/c?a=lease-only-444` })?.secretName).toBe("LEASE");
    expect(lease.inspectOutbound({ url: `${API}/c?a=lease-only-444&b=wide-value-222` })).toBeNull();
    expect(lease.unscannableBody(EVIL)?.encoding).toBe("unscannable");
    const scanner = lease.bodyScanner(EVIL);
    expect(scanner?.push(Buffer.from("aa lease-o")).exfil).toBeNull();
    expect(scanner?.push(Buffer.from("nly-444 zz")).exfil?.secretName).toBe("LEASE");
    expect(lease.redact("wide-value-222 lease-only-444")).toBe("[REDACTED:WIDE] [REDACTED:LEASE]");
    expect(lease.sharedOrigins()).toEqual([API]);
    expect(lease.allowsWebSocket("wss://api.example.com/ws")).toBe(true);
    expect(lease.allowsWebSocket("wss://other.example.com/ws")).toBe(false);
  });

  test("a secret counts from when it is registered until it is deleted", () => {
    const lease = filled();
    const caught = () => lease.inspectOutbound({ url: `${EVIL}?a=lease-later-66` })?.secretName;
    expect(caught()).toBeUndefined();
    lease.register("L2", "lease-later-66", { allowedOrigins: [API] });
    expect(caught()).toBe("L2");
    lease.delete("L2");
    expect(caught()).toBeUndefined();
    expect(lease.redact("lease-later-66")).toBe("lease-later-66");
  });

  test("an event about one secret does not show another", () => {
    const lease = new SecretVault();
    lease.register("one", "correcthorse", { allowedOrigins: [API] });
    lease.register("two", "batterystaple", { allowedOrigins: [API] });
    const url = "https://correcthorse.evil.test/?p=batterystaple";
    const body = lease.bodyScanner(url)?.push(Buffer.from("batterystaple")).exfil;
    for (const event of [lease.inspectOutbound({ url }), lease.unscannableBody(url), body])
      expect([event?.url, event?.targetOrigin]).toEqual([
        "https://[REDACTED:one].evil.test/?p=[REDACTED:two]",
        "https://[REDACTED:one].evil.test",
      ]);
  });

  test("listeners hear registrations and stop once told", () => {
    const lease = filled();
    let calls = 0;
    const off = lease.onRegister(() => calls++);
    lease.register("L2", "lease-two-666", { allowedOrigins: [API] });
    off();
    lease.register("L2", "lease-two-777", { allowedOrigins: [API] });
    expect(calls).toBe(1);
  });

  test("a full lease refuses new names but still replaces its own", () => {
    const lease = filled();
    lease.register("THIRD", "lease-third-888", { allowedOrigins: [API] });
    const fourth = () => lease.register("FOURTH", "lease-fourth-999", { allowedOrigins: [API] });
    expect(fourth).toThrow(expect.objectContaining({ code: "secret_limit_exceeded" }));
    lease.register("THIRD", "lease-third-new", { allowedOrigins: [API] });
    expect(lease.resolveForOrigin("THIRD", API)).toBe("lease-third-new");
  });

  test("a sealed lease fills and registers nothing, yet still redacts until it is cleared", () => {
    const lease = filled();
    lease.seal();
    expect(() => lease.resolveForOrigin("LEASE", API)).toThrow("no secret named LEASE");
    expect(() => lease.register("LATE", "too-late-000", { allowedOrigins: [API] })).toThrow("closing");
    expect(lease.redact("lease-only-444")).toBe("[REDACTED:LEASE]");
    lease.clear();
    expect(lease.redact("lease-only-444")).toBe("lease-only-444");
  });
});

describe("registering behind guards that must arm first", () => {
  test("a failed arm brings back what the name meant before", async () => {
    const vault = new SecretVault();
    vault.register("API", "first-secret-111", { allowedOrigins: [API] });
    const arm = () => Promise.reject(new Error("guards down"));
    const options = { allowedOrigins: [API] };
    await expect(vault.registerArmed("API", "second-secret-222", options, arm)).rejects.toThrow(
      "guards down",
    );
    expect(vault.resolveForOrigin("API", API)).toBe("first-secret-111");
    await expect(vault.registerArmed("NEW", "third-secret-333", options, arm)).rejects.toThrow("guards down");
    expect(vault.list().map((handle) => handle.name)).toEqual(["API"]);
  });

  test("it never undoes a newer value written meanwhile", async () => {
    const vault = new SecretVault();
    const gate = Promise.withResolvers<void>();
    const slow = vault.registerArmed(
      "API",
      "first-secret-111",
      { allowedOrigins: [API] },
      () => gate.promise,
    );
    vault.register("API", "newer-secret-222", { allowedOrigins: [API] });
    gate.reject(new Error("guards down"));
    await expect(slow).rejects.toThrow("guards down");
    expect(vault.resolveForOrigin("API", API)).toBe("newer-secret-222");
  });
});
