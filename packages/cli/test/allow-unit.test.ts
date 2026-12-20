import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  buildCliEgressPolicy,
  isLoopbackHostname,
  normalizeAllowOrigin,
  parseAllowList,
} from "../src/allow.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");

describe("isLoopbackHostname & normalizeAllowOrigin", () => {
  test("recognizes IPv4 /8, IPv6 ::1, IPv4-mapped IPv6, localhost, and *.localhost", () => {
    for (const host of [
      "localhost",
      "LOCALHOST.",
      "app.localhost",
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.254",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
    ]) {
      expect(isLoopbackHostname(host), host).toBe(true);
    }
    for (const host of ["example.com", "192.168.1.1", "10.0.0.1", "localhost.example.com", ""]) {
      expect(isLoopbackHostname(host), host).toBe(false);
    }
  });

  test("normalizes wildcard and http(s) origins and rejects invalid schemes/inputs", () => {
    expect(normalizeAllowOrigin("*")).toBe("*");
    expect(normalizeAllowOrigin("  *  ")).toBe("*");
    expect(normalizeAllowOrigin("HTTPS://Example.COM:443/path?a=1#frag")).toBe("https://example.com");
    expect(normalizeAllowOrigin("http://Example.com:80/foo")).toBe("http://example.com");
    expect(normalizeAllowOrigin("http://127.0.0.2:8080/x")).toBe("http://127.0.0.2:8080");
    expect(normalizeAllowOrigin("http://[::1]:3000/bar")).toBe("http://[::1]:3000");

    for (const bad of [
      "",
      "   ",
      "ftp://x.test",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "example.com",
      "http://",
    ]) {
      expect(normalizeAllowOrigin(bad), bad).toBeNull();
    }
  });
});

describe("parseAllowList & buildCliEgressPolicy", () => {
  test("parses wildcard and explicit remote origins with deduplication", () => {
    const res = parseAllowList(["https://A.test/one", "https://a.test/two", " * ", "http://b.test:8080"]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual({
      entries: ["https://a.test", "*", "http://b.test:8080"],
      allowPublicInternet: true,
      allowedOrigins: ["https://a.test", "http://b.test:8080"],
      allowLoopbackOrigins: [],
    });

    const policy = buildCliEgressPolicy(res.value, {
      maxBytes: 1024,
      allowedOrigins: ["https://existing.test"],
    });
    expect(policy).toEqual({
      maxBytes: 1024,
      allowedOrigins: ["https://existing.test", "https://a.test", "http://b.test:8080"],
      allowPublicInternet: true,
    });
  });

  test("enforces loopback opt-in for 127.0.0.2, ::1, and localhost", () => {
    for (const origin of [
      "http://127.0.0.2:9000",
      "http://[::1]:3000",
      "http://localhost:8080",
      "http://api.localhost:8080",
    ]) {
      const denied = parseAllowList([origin]);
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.code).toBe("loopback_refused");
        expect(denied.message).toContain("--allow-loopback-egress");
      }

      const allowed = parseAllowList([origin], { allowLoopback: true });
      expect(allowed.ok).toBe(true);
      if (allowed.ok) {
        expect(allowed.value.allowedOrigins).toEqual([]);
        expect(allowed.value.allowLoopbackOrigins).toEqual([origin]);
        expect(buildCliEgressPolicy(allowed.value)).toEqual({ allowLoopbackOrigins: [origin] });
      }
    }
  });

  test("rejects malformed entries and empty required lists with structured codes", () => {
    const empty = parseAllowList([], { requireNonEmpty: true, flagName: "allow" });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("allow_required");

    const optionalEmpty = parseAllowList([]);
    expect(optionalEmpty).toEqual({
      ok: true,
      value: { entries: [], allowPublicInternet: false, allowedOrigins: [], allowLoopbackOrigins: [] },
    });

    for (const bad of ["ftp://bad.test", "not-a-url", "   "]) {
      const res = parseAllowList([bad], { flagName: "--allow" });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("invalid_allow");
        expect(res.message).toContain("Invalid --allow");
      }
    }
  });

  test("enforces operator ceilings including wildcard non-loopback boundary", () => {
    const inherited = parseAllowList([], { ceiling: ["https://a.test/", "https://b.test"] });
    expect(inherited.ok).toBe(true);
    if (inherited.ok) expect(inherited.value.entries).toEqual(["https://a.test", "https://b.test"]);

    const narrowed = parseAllowList(["https://b.test/page"], {
      ceiling: ["https://a.test", "https://b.test"],
    });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) expect(narrowed.value.entries).toEqual(["https://b.test"]);

    const widened = parseAllowList(["https://c.test"], { ceiling: ["https://a.test"] });
    expect(widened.ok).toBe(false);
    if (!widened.ok) expect(widened.code).toBe("allow_outside_ceiling");

    const wildcardUnderOrigin = parseAllowList(["*"], { ceiling: ["https://a.test"] });
    expect(wildcardUnderOrigin.ok).toBe(false);
    if (!wildcardUnderOrigin.ok) expect(wildcardUnderOrigin.code).toBe("allow_outside_ceiling");

    const pubUnderWildcard = parseAllowList(["https://c.test"], { ceiling: ["*"] });
    expect(pubUnderWildcard.ok).toBe(true);

    // Wildcard ceiling never authorizes loopback origins, even with allowLoopback: true.
    const loopUnderWildcard = parseAllowList(["http://127.0.0.1:8080"], {
      ceiling: ["*"],
      allowLoopback: true,
    });
    expect(loopUnderWildcard.ok).toBe(false);
    if (!loopUnderWildcard.ok) expect(loopUnderWildcard.code).toBe("allow_outside_ceiling");

    const badCeiling = parseAllowList(["https://a.test"], { ceiling: ["ftp://bad.test"] });
    expect(badCeiling.ok).toBe(false);
    if (!badCeiling.ok) expect(badCeiling.code).toBe("invalid_allow");
  });

  test("CLI open and browse open reject invalid --allow before launching Chrome", () => {
    const openBad = spawnSync(
      process.execPath,
      [CLI_ENTRY, "open", "https://a.test", "--allow", "ftp://bad.test", "--json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(openBad.status).toBe(1);
    expect(openBad.stdout).toContain("Invalid --allow");

    const browseBad = spawnSync(
      process.execPath,
      [CLI_ENTRY, "browse", "open", "https://a.test", "--allow", "not-a-url", "--json"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(browseBad.status).toBe(1);
    expect(browseBad.stdout).toContain("Invalid --allow");
  });
});
