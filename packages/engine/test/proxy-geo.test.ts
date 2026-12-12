// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { clearProxyGeoProbeCache, probeUpstreamProxyGeo } from "../src/proxy-geo.ts";

describe("probeUpstreamProxyGeo", () => {
  afterEach(() => {
    clearProxyGeoProbeCache();
  });

  test("returns offline hint without network traffic when label or username already names geo", async () => {
    const hint = await probeUpstreamProxyGeo({
      url: "http://user-country-de:secret@127.0.0.1:1",
      tier: "residential",
      probeGeo: true,
    });
    expect(hint).toEqual({ geo: "DE" });
  });

  test("returns empty without network traffic when probeGeo is false or omitted", async () => {
    const hint = await probeUpstreamProxyGeo({
      url: "http://127.0.0.1:1",
      tier: "isp",
    });
    expect(hint).toEqual({});
  });

  test("probes exit geo through HTTP proxy, deduplicates concurrent calls, caches, and forwards auth", async () => {
    let proxyHits = 0;
    let receivedAuth: string | undefined;

    const proxyServer = http.createServer((req, res) => {
      proxyHits += 1;
      receivedAuth = req.headers["proxy-authorization"];
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ country: "DE", timezone: "Europe/Berlin" }));
      }, 25);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const { port } = proxyServer.address() as AddressInfo;

    try {
      const proxy = {
        url: `http://acct:pw123@127.0.0.1:${port}`,
        tier: "residential" as const,
        probeGeo: true,
      };
      const [first, second] = await Promise.all([
        probeUpstreamProxyGeo(proxy, { probeUrl: "http://geo.invalid/json" }),
        probeUpstreamProxyGeo(proxy, { probeUrl: "http://geo.invalid/json" }),
      ]);
      expect(first).toEqual({ geo: "DE", timeZone: "Europe/Berlin" });
      expect(second).toEqual({ geo: "DE", timeZone: "Europe/Berlin" });
      expect(proxyHits).toBe(1);
      expect(receivedAuth).toBe(`Basic ${Buffer.from("acct:pw123").toString("base64")}`);

      const third = await probeUpstreamProxyGeo(proxy, { probeUrl: "http://geo.invalid/json" });
      expect(third).toEqual({ geo: "DE", timeZone: "Europe/Berlin" });
      expect(proxyHits).toBe(1);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  test("fails open on timeout or upstream error without throwing", async () => {
    const hangingProxy = http.createServer(() => {
      // intentionally never responds
    });
    await new Promise<void>((resolve) => hangingProxy.listen(0, "127.0.0.1", resolve));
    const { port } = hangingProxy.address() as AddressInfo;

    try {
      const hint = await probeUpstreamProxyGeo(
        {
          url: `http://127.0.0.1:${port}`,
          tier: "isp",
          probeGeo: true,
          probeTimeoutMs: 120,
        },
        { probeUrl: "http://geo.invalid/json" },
      );
      expect(hint).toEqual({});
    } finally {
      hangingProxy.closeAllConnections?.();
      await new Promise<void>((resolve) => hangingProxy.close(() => resolve()));
    }
  });

  test("refuses https:// proxy URLs without opening a plaintext connection or leaking Proxy-Authorization", async () => {
    let sawConnection = false;
    const listener = http.createServer((_req, res) => {
      sawConnection = true;
      res.end();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;

    try {
      const hint = await probeUpstreamProxyGeo(
        {
          url: `https://user:supersecret@127.0.0.1:${port}`,
          tier: "residential",
          probeGeo: true,
          probeTimeoutMs: Number.NaN,
        },
        { probeUrl: "http://geo.invalid/json" },
      );
      expect(hint).toEqual({});
      expect(sawConnection).toBe(false);
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});
