// SPDX-License-Identifier: Apache-2.0
// A lease's secrets stand on the browser's: the lease wins on names, and both are guarded and redacted.
import { describe, expect, test } from "bun:test";
import { SecretVault } from "../src/egress.ts";

const API = "https://api.example.com";
const OTHER = "https://other.example.com";
const EVIL = "https://evil.example.com/c";

function layers() {
  const browser = new SecretVault();
  const lease = new SecretVault(browser, 3);
  browser.register("SHARED", "browser-value-111", { allowedOrigins: [API, OTHER] });
  browser.register("BROWSER", "browser-only-222", { allowedOrigins: [API, OTHER] });
  lease.register("SHARED", "lease-value-333", { allowedOrigins: [API] });
  lease.register("LEASE", "lease-only-444", { allowedOrigins: [API] });
  return { browser, lease };
}

describe("a lease vault on the browser's", () => {
  test("names resolve in the lease first, and each is listed once", () => {
    const { lease } = layers();
    expect(lease.resolveForOrigin("SHARED", API)).toBe("lease-value-333");
    expect(lease.resolveForOrigin("BROWSER", API)).toBe("browser-only-222");
    expect(lease.getHandle("SHARED")?.allowedOrigins).toEqual([API]);
    const names = lease.list().map((handle) => handle.name);
    expect(names.sort()).toEqual(["BROWSER", "LEASE", "SHARED"]);
  });

  test("requests, streamed bodies, sockets and text are checked against both", () => {
    const { lease } = layers();
    expect(lease.inspectOutbound({ url: `${EVIL}?a=browser-only-222` })?.secretName).toBe("BROWSER");
    expect(lease.inspectOutbound({ url: EVIL, headers: { x: "lease-only-444" } })?.secretName).toBe("LEASE");
    expect(lease.inspectOutbound({ url: `${OTHER}/c?a=lease-only-444` })?.secretName).toBe("LEASE");
    expect(lease.inspectOutbound({ url: `${API}/c?a=lease-only-444&b=browser-only-222` })).toBeNull();
    expect(lease.unscannableBody(EVIL)?.encoding).toBe("unscannable");
    const scanner = lease.bodyScanner(EVIL);
    expect(scanner?.push(Buffer.from("aa lease-o")).exfil).toBeNull();
    expect(scanner?.push(Buffer.from("nly-444 zz")).exfil?.secretName).toBe("LEASE");
    expect(lease.redact("browser-only-222 lease-only-444 lease-value-333 browser-value-111")).toBe(
      "[REDACTED:BROWSER] [REDACTED:LEASE] [REDACTED:SHARED] [REDACTED:SHARED]",
    );
    expect(lease.sharedOrigins()).toEqual([API]);
    expect(lease.allowsWebSocket("wss://api.example.com/ws")).toBe(true);
    expect(lease.allowsWebSocket("wss://other.example.com/ws")).toBe(false);
  });

  test("a secret counts from when it is registered in either until it is deleted there", () => {
    const { browser, lease } = layers();
    const caught = () =>
      ["browser-later-5", "lease-later-66"].map(
        (value) => lease.inspectOutbound({ url: `${EVIL}?a=${value}` })?.secretName,
      );
    expect(caught()).toEqual([undefined, undefined]);
    browser.register("B2", "browser-later-5", { allowedOrigins: [API] });
    expect(caught()).toEqual(["B2", undefined]);
    lease.register("L2", "lease-later-66", { allowedOrigins: [API] });
    expect(caught()).toEqual(["B2", "L2"]);
    browser.delete("B2");
    lease.delete("L2");
    expect(caught()).toEqual([undefined, undefined]);
    expect(lease.redact("browser-later-5 lease-later-66")).toBe("browser-later-5 lease-later-66");
  });

  test("an event about a secret of one does not show the other's", () => {
    const browser = new SecretVault();
    const lease = new SecretVault(browser);
    browser.register("one", "correcthorse", { allowedOrigins: [API] });
    lease.register("two", "batterystaple", { allowedOrigins: [API] });
    const url = "https://correcthorse.evil.test/?p=batterystaple";
    const body = lease.bodyScanner(url)?.push(Buffer.from("batterystaple")).exfil;
    for (const event of [lease.inspectOutbound({ url }), lease.unscannableBody(url), body])
      expect([event?.url, event?.targetOrigin]).toEqual([
        "https://[REDACTED:one].evil.test/?p=[REDACTED:two]",
        "https://[REDACTED:one].evil.test",
      ]);
  });

  test("listeners hear registrations in either and stop once told", () => {
    const { browser, lease } = layers();
    let calls = 0;
    const off = lease.onRegister(() => calls++);
    browser.register("B2", "browser-two-555", { allowedOrigins: [API] });
    lease.register("L2", "lease-two-666", { allowedOrigins: [API] });
    expect(calls).toBe(2);
    off();
    browser.register("B3", "browser-three-777", { allowedOrigins: [API] });
    expect(calls).toBe(2);
  });

  test("a full lease refuses new names but still replaces its own", () => {
    const { lease } = layers();
    lease.register("THIRD", "lease-third-888", { allowedOrigins: [API] });
    const fourth = () => lease.register("FOURTH", "lease-fourth-999", { allowedOrigins: [API] });
    expect(fourth).toThrow(expect.objectContaining({ code: "secret_limit_exceeded" }));
    lease.register("THIRD", "lease-third-new", { allowedOrigins: [API] });
    expect(lease.resolveForOrigin("THIRD", API)).toBe("lease-third-new");
  });

  test("a sealed lease fills and registers nothing, yet still redacts until it is cleared", () => {
    const { lease } = layers();
    lease.seal();
    expect(() => lease.resolveForOrigin("LEASE", API)).toThrow("no secret named LEASE");
    expect(() => lease.register("LATE", "too-late-000", { allowedOrigins: [API] })).toThrow("closing");
    expect(lease.redact("lease-only-444")).toBe("[REDACTED:LEASE]");
    lease.clear();
    expect(lease.redact("lease-only-444 browser-only-222")).toBe("lease-only-444 [REDACTED:BROWSER]");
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
