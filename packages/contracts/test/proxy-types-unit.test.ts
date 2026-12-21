// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeRemoteFetchRequest,
  decodeRotateProxyRequest,
  decodeUpstreamProxyConfig,
  extractSpkiPinsFromPem,
  normalizeProxyDomainPattern,
  parsePemCertificates,
} from "../src/proxy.ts";

describe("@belljar/contracts/proxy decoders", () => {
  test("normalizes exact, wildcard, and catch-all proxy domain patterns", () => {
    expect(normalizeProxyDomainPattern("API.Example.COM.")).toBe("api.example.com");
    expect(normalizeProxyDomainPattern("*.example.com")).toBe("*.example.com");
    expect(normalizeProxyDomainPattern("*")).toBe("*");
    for (const bad of [
      "",
      " ",
      "*.a*.com",
      "..example.com",
      ".example.com",
      "https://a.com",
      "a:8080",
      "a/b",
    ]) {
      expect(normalizeProxyDomainPattern(bad)).toBeNull();
    }
  });

  test("decodes HTTP, HTTPS, SOCKS5, SOCKS5h proxies with routes and fallbacks", () => {
    const ok = decodeUpstreamProxyConfig({
      url: "socks5h://user:pass@proxy.example:1080",
      tier: "residential",
      label: "res-de",
      fallbackProxies: [{ url: "http://backup.example:8080", tier: "isp" }],
      routes: [
        { domainPattern: "*.internal.example", proxy: "direct" },
        {
          domainPattern: "shop.example.com",
          proxy: { url: "socks5://10.20.30.40:1080", tier: "isp" },
        },
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.routes).toHaveLength(2);
      expect(ok.value.routes?.[0]).toEqual({ domainPattern: "*.internal.example", proxy: "direct" });
      expect(ok.value.fallbackProxies).toHaveLength(1);
    }

    expect(decodeUpstreamProxyConfig({ url: "http://proxy.example:0", tier: "isp" })).toEqual({
      ok: false,
      reason: "invalid_proxy_port",
    });
    expect(
      decodeUpstreamProxyConfig({ url: "socks5://bad%zz:pass@proxy.example:1080", tier: "isp" }),
    ).toEqual({
      ok: false,
      reason: "invalid_proxy_credentials",
    });
    expect(
      decodeUpstreamProxyConfig({
        url: `socks5://${"u".repeat(256)}:pass@proxy.example:1080`,
        tier: "isp",
      }),
    ).toEqual({ ok: false, reason: "invalid_proxy_credentials" });
    expect(decodeUpstreamProxyConfig({ url: "ftp://bad.example:21", tier: "isp" }).ok).toBe(false);
    expect(decodeUpstreamProxyConfig({ url: "socks5://ok.example:1080", tier: "invalid" }).ok).toBe(false);
    expect(
      decodeUpstreamProxyConfig({
        url: "socks5://ok.example:1080",
        tier: "isp",
        routes: [{ domainPattern: "bad host", proxy: "direct" }],
      }).ok,
    ).toBe(false);
    // Nested routes inside route proxies are refused (no unbounded recursion).
    expect(
      decodeUpstreamProxyConfig({
        url: "socks5://ok.example:1080",
        tier: "isp",
        routes: [
          {
            domainPattern: "a.example",
            proxy: {
              url: "socks5://nested.example:1080",
              tier: "isp",
              routes: [{ domainPattern: "*", proxy: "direct" }],
            },
          },
        ],
      }).ok,
    ).toBe(false);
  });

  test("enforces RotateProxyRequest mutual exclusion and valid payloads", () => {
    expect(decodeRotateProxyRequest({ proxy: null })).toEqual({ ok: true, value: { proxy: null } });
    expect(decodeRotateProxyRequest({ poolNext: true, domain: "example.com" })).toEqual({
      ok: true,
      value: { poolNext: true, domain: "example.com" },
    });
    expect(decodeRotateProxyRequest({})).toEqual({ ok: false, reason: "proxy_or_poolNext_required" });
    expect(decodeRotateProxyRequest({ proxy: null, poolNext: true })).toEqual({
      ok: false,
      reason: "proxy_and_poolNext_mutually_exclusive",
    });
    expect(decodeRotateProxyRequest({ proxy: null, extra: 1 })).toEqual({
      ok: false,
      reason: "unknown_field:extra",
    });
  });

  test("validates RemoteFetchRequest strictly", () => {
    const res = decodeRemoteFetchRequest({
      url: "https://docs.example.com/guide",
      format: "markdown",
      allowedOrigins: ["https://docs.example.com"],
      profileId: "work.acct_1",
      maxBytes: 1024,
      maxRedirects: 2,
      timeoutMs: 5000,
      headers: { Accept: "text/html" },
    });
    expect(res.ok).toBe(true);
    expect(decodeRemoteFetchRequest({ url: "file:///etc/passwd" })).toEqual({
      ok: false,
      reason: "invalid_url",
    });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", profileId: "../etc" })).toEqual({
      ok: false,
      reason: "invalid_profileId",
    });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", headers: { "x-bad": "a\r\nb" } })).toEqual({
      ok: false,
      reason: "invalid_headers",
    });
    expect(
      decodeRemoteFetchRequest({ url: "https://example.com", headers: { "x-ctrl": "a\u0001b" } }),
    ).toEqual({ ok: false, reason: "invalid_headers" });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", headers: { "x-emoji": "hi🚀" } })).toEqual({
      ok: false,
      reason: "invalid_headers",
    });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", method: "CONNECT" })).toEqual({
      ok: false,
      reason: "invalid_method",
    });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", method: "TRACE" })).toEqual({
      ok: false,
      reason: "invalid_method",
    });
    expect(decodeRemoteFetchRequest({ url: "https://example.com", format: "xml" })).toEqual({
      ok: false,
      reason: "invalid_format",
    });
  });

  test("parses real PEM CA bundle and extracts deterministic Chrome SPKI SHA-256 pins", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-ca-pin-"));
    try {
      const keyPath = join(dir, "ca.key");
      const certPath = join(dir, "ca.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "1",
          "-nodes",
          "-subj",
          "/CN=Belljar Test Corp CA",
        ],
        { stdio: "pipe" },
      );
      const pem = readFileSync(certPath, "utf8");
      const certs = parsePemCertificates(pem);
      expect(certs).toHaveLength(1);
      const pins = extractSpkiPinsFromPem([pem, pem]);
      expect(pins).toHaveLength(1);
      expect(Buffer.from(pins[0] ?? "", "base64").byteLength).toBe(32);

      expect(() => parsePemCertificates("not a cert")).toThrow();
      expect(() =>
        parsePemCertificates("-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----"),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
