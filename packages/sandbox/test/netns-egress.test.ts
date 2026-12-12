// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EgressPolicy, RenderProfile } from "@belljar/contracts";
import { hostMatchesPattern } from "@belljar/engine/internal";
import {
  createUpstreamUdpDnsResolver,
  DNS_CLASS_IN,
  DNS_QTYPE,
  DNS_RCODE,
  DnsPolicyProxy,
  decodeDnsName,
  encodeDnsQuery,
  encodeDnsResponse,
  evaluateDnsPolicy,
  parseDnsQuery,
  parseDnsResponse,
  validateUpstreamDnsResponse,
} from "../src/dns-policy-proxy.ts";
import {
  type CohortManifestPayload,
  generateManifestSigningKeyPair,
  type SignedCohortManifest,
  sha256File,
  signCohortManifest,
} from "../src/manifest.ts";
import { createMockFirecrackerSpawner, type MockFirecrackerInstance } from "../src/mock-vmm.ts";
import {
  allocateNetnsSlotSubnet,
  buildHostUnderlayNftablesRuleset,
  buildNetnsNftablesRuleset,
  buildNftAllowIpsBatch,
  buildNftFlushAllowedSetsBatch,
  buildNftSealBatch,
  buildNftUnsealBatch,
  DEFAULT_NETNS_MTU,
  type NetnsCommandInvocation,
  NetnsPolicyIncompatibleError,
  NetnsSlotAllocator,
  type NetnsSystemAdapter,
  NetnsTapSession,
  NetnsTeardownError,
  PRIVATE_RESERVED_IPV4_CIDRS,
  PRIVATE_RESERVED_IPV6_CIDRS,
  parseWireGuardEndpoint,
  validateNetnsEgressPolicy,
} from "../src/netns-egress.ts";
import {
  buildFirecrackerSpawnCommand,
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
} from "../src/provider.ts";
import { GUEST_INIT_PROTOCOL, GuestRebindError } from "../src/vsock-protocol.ts";

async function sendUdpDnsQuery(
  host: string,
  port: number,
  wireQuery: Uint8Array,
  timeoutMs = 2_000,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolvePromise, rejectPromise) => {
    let settled = false;
    let client: Bun.udp.Socket<"buffer"> | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client?.close();
      rejectPromise(new Error("UDP DNS query timed out"));
    }, timeoutMs);
    timer.unref?.();

    void Bun.udpSocket({
      socket: {
        data(_sock, buf) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const copy = new Uint8Array(buf.byteLength);
          copy.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          client?.close();
          resolvePromise(copy);
        },
        error(_sock, err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          client?.close();
          rejectPromise(err);
        },
      },
    }).then(
      (sock) => {
        client = sock;
        sock.send(wireQuery, port, host);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

describe("DNS Policy Proxy & Per-VM netns_tap Egress", () => {
  let workDir = "";
  let kernelPath = "";
  let rootfsPath = "";
  let manifest!: SignedCohortManifest;
  let publicKeyPem = "";
  const chromeDigest = "sha256-netns-chrome-159-digest";
  const renderProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-netns-egress-"));
    kernelPath = join(workDir, "vmlinux-6.1.188");
    rootfsPath = join(workDir, "rootfs.ext4");
    writeFileSync(kernelPath, Buffer.alloc(96 * 1024, 0x4b));
    writeFileSync(rootfsPath, Buffer.alloc(160 * 1024, 0x52));

    const kp = generateManifestSigningKeyPair();
    publicKeyPem = kp.publicKeyPem;
    const payload: CohortManifestPayload = {
      version: "1.0",
      cohortId: "belljar-fc-netns-cohort",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      chromeVersion: "159.0.8154.58",
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      issuedAt: "2026-12-09T00:00:00.000Z",
    };
    manifest = signCohortManifest(payload, kp.privateKeyPem);
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("RFC 1035 wire encode/decode handles A, AAAA, compression pointers, exact tx ID/flags, and rejects pointer loops", () => {
    const queryWire = encodeDnsQuery({
      id: 0xabcd,
      name: "WwW.Example.COM",
      qtype: DNS_QTYPE.A,
      rd: true,
    });
    const parsedQuery = parseDnsQuery(queryWire);
    expect(parsedQuery).not.toBeNull();
    expect(parsedQuery?.id).toBe(0xabcd);
    expect(parsedQuery?.rd).toBe(true);
    expect(parsedQuery?.opcode).toBe(0);
    expect(parsedQuery?.questions.length).toBe(1);
    expect(parsedQuery?.questions[0]?.name).toBe("WwW.Example.COM");
    expect(parsedQuery?.questions[0]?.qtype).toBe(DNS_QTYPE.A);
    expect(parsedQuery?.questions[0]?.rawWire).toEqual(queryWire.slice(12));

    const respWire = encodeDnsResponse(parsedQuery!, {
      rcode: DNS_RCODE.NOERROR,
      answers: [
        { name: "www.example.com", type: DNS_QTYPE.A, ttl: 120, address: "93.184.216.34" },
        {
          name: "www.example.com",
          type: DNS_QTYPE.AAAA,
          ttl: 120,
          address: "2606:2800:220:1:248:1893:25c8:1946",
        },
      ],
    });
    // Response echoes raw question section bytes verbatim without re-encoding QNAME.
    expect(respWire.slice(12, 12 + parsedQuery!.questions[0]!.rawWire!.length)).toEqual(queryWire.slice(12));
    const parsedResp = parseDnsResponse(respWire);
    expect(parsedResp).not.toBeNull();
    expect(parsedResp?.id).toBe(0xabcd);
    expect(parsedResp?.isResponse).toBe(true);
    expect(parsedResp?.rd).toBe(true);
    expect(parsedResp?.rcode).toBe(DNS_RCODE.NOERROR);
    expect(parsedResp?.answers.length).toBe(2);
    expect(parsedResp?.answers[0]?.address).toBe("93.184.216.34");
    expect(parsedResp?.answers[0]?.name).toBe("WwW.Example.COM");
    expect(parsedResp?.answers[1]?.address).toBe("2606:2800:220:1:248:1893:25c8:1946");

    // Malicious self-referential or header-pointing compression pointers MUST fail closed (return null).
    const loopPacket = new Uint8Array(16);
    loopPacket[12] = 0xc0;
    loopPacket[13] = 0x0c; // points right back to offset 12!
    expect(decodeDnsName(loopPacket, 12)).toBeNull();
    const headerPtrPacket = new Uint8Array(16);
    headerPtrPacket[12] = 0xc0;
    headerPtrPacket[13] = 0x00; // points into 12-byte header!
    expect(decodeDnsName(headerPtrPacket, 12)).toBeNull();
  });

  test("evaluateDnsPolicy fails closed on empty policy, matches allowedHosts identically to engine hostMatchesPattern, and rejects IP literals and reserved domains", () => {
    // Empty policy `{}` MUST fail closed (deny all), matching HostEgressBroker.
    expect(evaluateDnsPolicy("example.com", {}).allowed).toBe(false);
    expect(evaluateDnsPolicy("Example.COM.", {}).normalizedName).toBe("example.com");
    expect(evaluateDnsPolicy("example.com").allowed).toBe(false);
    expect(evaluateDnsPolicy("example.com", { allowPublicInternet: false }).allowed).toBe(false);

    // Explicit allowPublicInternet: true permits public hostnames.
    expect(evaluateDnsPolicy("example.com", { allowPublicInternet: true }).allowed).toBe(true);

    // allowedHosts uses engine hostMatchesPattern semantics identically across transports.
    const hostPolicy: EgressPolicy = { allowedHosts: ["*.example.com", "cloudflare.com"] };
    for (const [host, expected] of [
      ["api.example.com", true],
      ["example.com", true],
      ["cloudflare.com", true],
      ["evil.org", false],
    ] as const) {
      expect(evaluateDnsPolicy(host, hostPolicy).allowed).toBe(expected);
      expect(hostPolicy.allowedHosts!.some((p) => hostMatchesPattern(host, p))).toBe(expected);
    }

    // Mid-label globs (e.g. `api-*.example.com`) are NOT matched, identical to engine hostMatchesPattern.
    const midLabelPolicy: EgressPolicy = { allowedHosts: ["api-*.example.com"] };
    expect(hostMatchesPattern("api-1.example.com", "api-*.example.com")).toBe(false);
    expect(evaluateDnsPolicy("api-1.example.com", midLabelPolicy).allowed).toBe(false);

    // allowedOrigins matches exact HTTP(S) origin hostnames and `*`, rejecting non-HTTP(S) schemes.
    expect(
      evaluateDnsPolicy("api.example.com", { allowedOrigins: ["https://api.example.com"] }).allowed,
    ).toBe(true);
    expect(
      evaluateDnsPolicy("other.example.com", { allowedOrigins: ["https://api.example.com"] }).allowed,
    ).toBe(false);
    expect(evaluateDnsPolicy("anything.example.org", { allowedOrigins: ["*"] }).allowed).toBe(true);
    expect(evaluateDnsPolicy("api.example.com", { allowedOrigins: ["ws://api.example.com"] }).allowed).toBe(
      false,
    );

    // Rejects raw IP literals, localhost, .local, .internal, .localdomain, home.arpa, and invalid names
    // even when allowPublicInternet: true and wildcards are configured.
    const wildcard: EgressPolicy = {
      allowPublicInternet: true,
      allowedHosts: ["*"],
      allowedOrigins: ["*"],
    };
    for (const forbidden of [
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "::1",
      "localhost",
      "sub.localhost",
      "printer.local",
      "metadata.google.internal",
      "service.internal",
      "host.localdomain",
      "router.home.arpa",
      "",
      "bad..domain.com",
      "-bad.example.com",
    ]) {
      expect(evaluateDnsPolicy(forbidden, wildcard).allowed).toBe(false);
    }
  });

  test("DnsPolicyProxy fails closed on empty policy, blocks private/reserved SSRF IPs, and awaits onAllowIps atomically BEFORE sending UDP reply", async () => {
    const timeline: string[] = [];
    const allowedCalls: Array<{ ips: readonly string[]; ttlSeconds: number }> = [];
    let failOnAllow = false;

    const fakeRecords: Record<string, { A?: string[]; AAAA?: string[]; nxdomain?: boolean }> = {
      "public.example.com": { A: ["93.184.216.34"], AAAA: ["2606:2800:220:1:248:1893:25c8:1946"] },
      "other.org": { A: ["198.51.100.42"] },
      "mixed.example.com": { A: ["127.0.0.1", "169.254.169.254", "1.1.1.1"] },
      "rebind-loopback.example.com": { A: ["127.0.0.1"] },
      "rebind-metadata.example.com": { A: ["169.254.169.254"] },
      "rebind-rfc1918.example.com": { A: ["10.0.0.1"] },
      "rebind-ula6.example.com": { AAAA: ["fc00::1"] },
      "missing.example.com": { nxdomain: true },
    };

    const proxy = await DnsPolicyProxy.start({
      bindHost: "127.0.0.1",
      port: 0,
      policy: {},
      resolver: async (hostname, qtype) => {
        const entry = fakeRecords[hostname];
        if (!entry || entry.nxdomain) {
          const err = new Error(`NXDOMAIN ${hostname}`) as Error & { code?: string };
          err.code = "ENOTFOUND";
          throw err;
        }
        return { ips: (qtype === "AAAA" ? entry.AAAA : entry.A) ?? [], ttlSeconds: 90 };
      },
      onAllowIps: async (ips, ttlSeconds) => {
        timeline.push(`onAllowIps:start:${ips.join(",")}`);
        await new Promise((r) => setTimeout(r, 25));
        if (failOnAllow) {
          timeline.push("onAllowIps:fail");
          throw new Error("nft insertion failed");
        }
        allowedCalls.push({ ips: [...ips], ttlSeconds });
        timeline.push(`onAllowIps:done:${ips.join(",")}`);
      },
    });

    try {
      // 0. Empty policy `{}` denies public DNS fail-closed without calling resolver or onAllowIps.
      const emptyDenied = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x1000, name: "public.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(emptyDenied.id).toBe(0x1000);
      expect(emptyDenied.rcode).toBe(DNS_RCODE.REFUSED);
      expect(allowedCalls.length).toBe(0);

      proxy.setPolicy({ allowedHosts: ["*.example.com"] });

      // 1. Allowed public A query: onAllowIps MUST complete BEFORE client receives UDP reply!
      const pubRespWire = await sendUdpDnsQuery(
        "127.0.0.1",
        proxy.port,
        encodeDnsQuery({ id: 0x1001, name: "public.example.com", qtype: DNS_QTYPE.A }),
      );
      timeline.push("client:received:public.example.com");
      const pubResp = parseDnsResponse(pubRespWire)!;
      expect(pubResp.id).toBe(0x1001);
      expect(pubResp.rcode).toBe(DNS_RCODE.NOERROR);
      expect(pubResp.answers.map((a) => a.address)).toEqual(["93.184.216.34"]);
      expect(timeline).toEqual([
        "onAllowIps:start:93.184.216.34",
        "onAllowIps:done:93.184.216.34",
        "client:received:public.example.com",
      ]);

      // 2. Allowed public AAAA query
      const v6Resp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x1002, name: "public.example.com", qtype: DNS_QTYPE.AAAA }),
        ),
      )!;
      expect(v6Resp.rcode).toBe(DNS_RCODE.NOERROR);
      expect(v6Resp.answers.map((a) => a.address)).toEqual(["2606:2800:220:1:248:1893:25c8:1946"]);

      // 3. Mixed private + public IPs: strips private IPs, ONLY passes public IP to onAllowIps & client
      const mixedResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x1003, name: "mixed.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(mixedResp.rcode).toBe(DNS_RCODE.NOERROR);
      expect(mixedResp.answers.map((a) => a.address)).toEqual(["1.1.1.1"]);
      expect(allowedCalls.at(-1)).toEqual({ ips: ["1.1.1.1"], ttlSeconds: 90 });

      // 4. All-private SSRF resolutions MUST return REFUSED and NEVER call onAllowIps!
      const callsBeforeSsrf = allowedCalls.length;
      for (const [host, qtype] of [
        ["rebind-loopback.example.com", DNS_QTYPE.A],
        ["rebind-metadata.example.com", DNS_QTYPE.A],
        ["rebind-rfc1918.example.com", DNS_QTYPE.A],
        ["rebind-ula6.example.com", DNS_QTYPE.AAAA],
      ] as const) {
        const res = parseDnsResponse(
          await sendUdpDnsQuery("127.0.0.1", proxy.port, encodeDnsQuery({ id: 0x2000, name: host, qtype })),
        )!;
        expect(res.rcode).toBe(DNS_RCODE.REFUSED);
        expect(res.answers).toEqual([]);
      }
      expect(allowedCalls.length).toBe(callsBeforeSsrf);

      // 5. Out-of-allowlist & reserved domains return REFUSED
      for (const denied of ["other.org", "evil.org", "metadata.google.internal"]) {
        const res = parseDnsResponse(
          await sendUdpDnsQuery(
            "127.0.0.1",
            proxy.port,
            encodeDnsQuery({ id: 0x3000, name: denied, qtype: DNS_QTYPE.A }),
          ),
        )!;
        expect(res.rcode).toBe(DNS_RCODE.REFUSED);
      }

      // 6. allowPublicInternet: true allows non-private public domains while still blocking SSRF
      proxy.setPolicy({ allowPublicInternet: true });
      const pubInternetResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x3001, name: "other.org", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(pubInternetResp.rcode).toBe(DNS_RCODE.NOERROR);
      expect(pubInternetResp.answers.map((a) => a.address)).toEqual(["198.51.100.42"]);

      // 7. NXDOMAIN returns RCODE=3
      const nxResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x4000, name: "missing.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(nxResp.rcode).toBe(DNS_RCODE.NXDOMAIN);

      // 8. If onAllowIps fails, proxy fails closed with SERVFAIL and sends 0 answers
      failOnAllow = true;
      const sfResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x5000, name: "public.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(sfResp.rcode).toBe(DNS_RCODE.SERVFAIL);
      expect(sfResp.answers).toEqual([]);
      failOnAllow = false;

      // 9. Sealed proxy refuses everything
      proxy.seal();
      const sealedResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          proxy.port,
          encodeDnsQuery({ id: 0x6000, name: "public.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(sealedResp.rcode).toBe(DNS_RCODE.REFUSED);
      expect(proxy.stats.queriesRefusedSsrf).toBe(4);
      expect(proxy.stats.blockedPrivateIps).toBeGreaterThanOrEqual(6);
    } finally {
      proxy.close();
    }
  });

  test("allocateNetnsSlotSubnet, buildNetnsNftablesRuleset, and buildHostUnderlayNftablesRuleset enforce seal_gate, DNAT DNS, port 80/443 lock, private CIDR drops, and host underlay", () => {
    const s0 = allocateNetnsSlotSubnet(0);
    const s1 = allocateNetnsSlotSubnet(1);
    const s255 = allocateNetnsSlotSubnet(255);
    const s256 = allocateNetnsSlotSubnet(256);

    expect(s0.cidr).toBe("10.200.0.0/30");
    expect(s0.gatewayIp).toBe("10.200.0.1");
    expect(s0.guestIp).toBe("10.200.0.2");
    expect(s0.transitHostIp).toBe("10.201.0.1");
    expect(s0.transitNetnsIp).toBe("10.201.0.2");
    expect(s0.hostNftTableName).toBe("belljar_host_0");
    expect(s0.mtu).toBe(DEFAULT_NETNS_MTU);
    expect(s0.mtu).toBe(1280);

    expect(s1.cidr).toBe("10.200.1.0/30");
    expect(s1.gatewayIp).toBe("10.200.1.1");
    expect(s1.guestIp).toBe("10.200.1.2");
    expect(s1.hostNftTableName).toBe("belljar_host_1");

    expect(s255.cidr).toBe("10.200.255.0/30");
    expect(s256.cidr).toBe("10.200.0.4/30");
    expect(s256.gatewayIp).toBe("10.200.0.5");
    expect(s256.guestIp).toBe("10.200.0.6");
    expect(new Set([s0.cidr, s1.cidr, s255.cidr, s256.cidr]).size).toBe(4);
    expect(s0.tapName.length).toBeLessThanOrEqual(15);

    const ruleset = buildNetnsNftablesRuleset({
      slot: s1.slot,
      tapName: s1.tapName,
      gatewayIp: s1.gatewayIp,
      guestIp: s1.guestIp,
      transitHostIp: s1.transitHostIp,
      vethNetnsName: s1.vethNetnsName,
      upstreamInterface: s1.vethNetnsName,
      enableMasquerade: true,
      startSealed: true,
    });

    expect(ruleset).toContain("table inet belljar_vm_1 {");
    expect(ruleset).toContain(
      "chain seal_gate {\n    type filter hook forward priority -10; policy accept;\n    counter drop\n  }",
    );
    expect(ruleset).toContain(
      "chain prerouting {\n    type nat hook prerouting priority dstnat; policy accept;",
    );
    expect(ruleset).toContain(
      `iifname "${s1.tapName}" ip saddr ${s1.guestIp} ip daddr ${s1.gatewayIp} udp dport 53 dnat ip to ${s1.transitHostIp}:53`,
    );
    expect(ruleset).toContain(
      `iifname "${s1.tapName}" ip saddr ${s1.guestIp} ip daddr ${s1.gatewayIp} tcp dport 53 dnat ip to ${s1.transitHostIp}:53`,
    );
    expect(ruleset).toContain("chain input {\n    type filter hook input priority 0; policy drop;");
    expect(ruleset).toContain("chain forward {\n    type filter hook forward priority 0; policy drop;");
    expect(ruleset).toContain("set allowed_v4 {\n    type ipv4_addr\n    flags timeout");
    expect(ruleset).toContain("set allowed_v6 {\n    type ipv6_addr\n    flags timeout");
    expect(ruleset).toContain("ct state established,related accept");
    expect(ruleset).toContain(
      `iifname "${s1.tapName}" oifname "${s1.vethNetnsName}" ip saddr ${s1.guestIp} ip daddr ${s1.transitHostIp} udp dport 53 accept`,
    );
    expect(ruleset).toContain(
      `iifname "${s1.tapName}" oifname "${s1.vethNetnsName}" ip saddr ${s1.guestIp} ip daddr ${s1.transitHostIp} tcp dport 53 accept`,
    );
    expect(ruleset).toContain("udp dport { 53, 853 } drop");
    expect(ruleset).toContain("tcp dport { 53, 853 } drop");
    // Outbound guest forwarding strictly locked to tcp 80/443 and udp 443 (never arbitrary ports)
    expect(ruleset).toContain("ip daddr @allowed_v4 tcp dport { 80, 443 } accept");
    expect(ruleset).toContain("ip daddr @allowed_v4 udp dport 443 accept");
    expect(ruleset).toContain("ip6 daddr @allowed_v6 tcp dport { 80, 443 } accept");
    expect(ruleset).toContain("ip6 daddr @allowed_v6 udp dport 443 accept");
    expect(ruleset).not.toContain("meta l4proto { tcp, udp } accept");
    expect(ruleset).toContain(`oifname "${s1.vethNetnsName}" masquerade`);

    // Verify wireguard/socks5 ruleset still masquerades DNS to transitHostIp on pvn<slot>
    const wgRuleset = buildNetnsNftablesRuleset({
      slot: s1.slot,
      tapName: s1.tapName,
      gatewayIp: s1.gatewayIp,
      guestIp: s1.guestIp,
      transitHostIp: s1.transitHostIp,
      vethNetnsName: s1.vethNetnsName,
      upstreamInterface: s1.wgInterfaceName,
      enableMasquerade: false,
    });
    expect(wgRuleset).toContain(
      `oifname "${s1.vethNetnsName}" ip daddr ${s1.transitHostIp} udp dport 53 masquerade`,
    );
    expect(wgRuleset).toContain(
      `oifname "${s1.vethNetnsName}" ip daddr ${s1.transitHostIp} tcp dport 53 masquerade`,
    );

    // Verify EVERY private/reserved/metadata CIDR is explicitly dropped!
    for (const cidr of [
      ...PRIVATE_RESERVED_IPV4_CIDRS,
      ...PRIVATE_RESERVED_IPV6_CIDRS,
      "0.0.0.0/8",
      "10.0.0.0/8",
      "100.64.0.0/10",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "224.0.0.0/4",
      "240.0.0.0/4",
      "::1",
      "fc00::/7",
      "fe80::/10",
      "64:ff9b::/96",
      "2002::/16",
      "2001::/32",
    ]) {
      expect(ruleset).toContain(cidr);
    }

    // Verify scoped per-slot host underlay tables (`table inet belljar_host_<slot>`)
    const hostDirect = buildHostUnderlayNftablesRuleset({
      slot: s1.slot,
      vethHostName: s1.vethHostName,
      transitHostIp: s1.transitHostIp,
      transitNetnsIp: s1.transitNetnsIp,
      mode: "direct_nat",
    });
    expect(hostDirect).toContain("table inet belljar_host_1 {");
    expect(hostDirect).toContain(`iifname "pvh1" ip saddr 10.201.1.2 accept`);
    expect(hostDirect).toContain(`oifname "pvh1" ip daddr 10.201.1.2 ct state established,related accept`);
    expect(hostDirect).toContain(`ip saddr 10.201.1.2 oifname != "pvh1" masquerade`);
    expect(hostDirect).toContain("169.254.0.0/16");

    const hostWg = buildHostUnderlayNftablesRuleset({
      slot: s1.slot,
      vethHostName: s1.vethHostName,
      transitHostIp: s1.transitHostIp,
      transitNetnsIp: s1.transitNetnsIp,
      mode: "wireguard",
      underlayPeer: { ip: "198.51.100.20", port: 51820, protocol: "udp" },
    });
    expect(hostWg).toContain(
      `iifname "pvh1" ip saddr 10.201.1.2 ip daddr 198.51.100.20 udp dport 51820 accept`,
    );
    expect(hostWg).toContain(
      `ip saddr 10.201.1.2 ip daddr 198.51.100.20 udp dport 51820 oifname != "pvh1" masquerade`,
    );

    const hostSocks = buildHostUnderlayNftablesRuleset({
      slot: s1.slot,
      vethHostName: s1.vethHostName,
      transitHostIp: s1.transitHostIp,
      transitNetnsIp: s1.transitNetnsIp,
      mode: "socks5_tunnel",
      underlayPeer: { ip: "198.51.100.10", port: 1080, protocol: "tcp_udp" },
    });
    expect(hostSocks).toContain(
      `iifname "pvh1" ip saddr 10.201.1.2 ip daddr 198.51.100.10 tcp dport 1080 accept`,
    );
    expect(hostSocks).toContain(
      `iifname "pvh1" ip saddr 10.201.1.2 ip daddr 198.51.100.10 udp dport 1080 accept`,
    );
    expect(hostSocks).toContain(
      `ip saddr 10.201.1.2 ip daddr 198.51.100.10 tcp dport 1080 oifname != "pvh1" masquerade`,
    );
    expect(hostSocks).toContain(
      `ip saddr 10.201.1.2 ip daddr 198.51.100.10 udp dport 1080 oifname != "pvh1" masquerade`,
    );

    // Seal / unseal / flush atomic nft batches
    const sealBatch = buildNftSealBatch("belljar_vm_1");
    expect(sealBatch).toContain("flush chain inet belljar_vm_1 seal_gate");
    expect(sealBatch).toContain("add rule inet belljar_vm_1 seal_gate counter drop");
    expect(sealBatch).toContain("flush set inet belljar_vm_1 allowed_v4");
    expect(sealBatch).toContain("flush set inet belljar_vm_1 allowed_v6");

    const unsealBatch = buildNftUnsealBatch("belljar_vm_1");
    expect(unsealBatch).toContain("flush set inet belljar_vm_1 allowed_v4");
    expect(unsealBatch).toContain("flush set inet belljar_vm_1 allowed_v6");
    expect(unsealBatch).toContain("flush chain inet belljar_vm_1 seal_gate");

    const flushBatch = buildNftFlushAllowedSetsBatch("belljar_vm_1");
    expect(flushBatch).toContain("flush set inet belljar_vm_1 allowed_v4");
    expect(flushBatch).toContain("flush set inet belljar_vm_1 allowed_v6");

    // buildNftAllowIpsBatch accepts public IPs and rejects any private/loopback IP
    const batch = buildNftAllowIpsBatch("belljar_vm_1", ["1.1.1.1", "2606:4700:4700::1111"], 90);
    expect(batch).toContain("add element inet belljar_vm_1 allowed_v4 { 1.1.1.1 timeout 90s }");
    expect(batch).toContain("add element inet belljar_vm_1 allowed_v6 { 2606:4700:4700::1111 timeout 90s }");
    expect(() => buildNftAllowIpsBatch("belljar_vm_1", ["169.254.169.254"], 60)).toThrow(/private\/reserved/);
    expect(() => buildNftAllowIpsBatch("belljar_vm_1", ["127.0.0.1"], 60)).toThrow(/private\/reserved/);
    expect(() => buildNftAllowIpsBatch("belljar_vm_1", ["fc00::1"], 60)).toThrow(/private\/reserved/);

    expect(
      parseWireGuardEndpoint("[Interface]\nPrivateKey = x\n[Peer]\nEndpoint = 198.51.100.20:51820\n"),
    ).toEqual({ host: "198.51.100.20", port: 51820 });
  });

  test("NetnsTapSession uses 0600 nft -f <file> (unlinked in finally), binds DNS on host veth 10.201.x.1, provisions host belljar_host_<slot> & underlay across all 3 modes", async () => {
    // 1. direct_nat partial failure when per-VM nft -f <path> fails -> temp file is 0600 & unlinked, host table/veth/tap/netns deleted, slot released!
    const allocator = new NetnsSlotAllocator();
    const directCommands: NetnsCommandInvocation[] = [];
    const seenNftFiles: Array<{ path: string; mode: number; content: string }> = [];
    const nftTmpDir = join(workDir, "nft-tmp");
    const directAdapter: NetnsSystemAdapter = {
      async exec(inv) {
        directCommands.push(inv);
        const fIdx = inv.args.indexOf("-f");
        if (fIdx !== -1) {
          const nftPath = inv.args[fIdx + 1]!;
          expect(nftPath).not.toBe("-");
          expect(inv.stdin).toBeUndefined();
          expect(existsSync(nftPath)).toBe(true);
          seenNftFiles.push({
            path: nftPath,
            mode: statSync(nftPath).mode & 0o777,
            content: readFileSync(nftPath, "utf8"),
          });
          if (inv.command === "ip" && inv.args.includes("nft")) {
            throw new Error("simulated vm nft failure");
          }
        }
        return { stdout: "", stderr: "" };
      },
    };

    await expect(
      NetnsTapSession.create({
        allocator,
        config: {
          tempConfigDir: nftTmpDir,
          upstreamExit: { mode: "direct_nat" },
          systemAdapter: directAdapter,
        },
      }),
    ).rejects.toThrow("simulated vm nft failure");

    expect(allocator.activeCount).toBe(0);
    // Both host belljar_host_0 and vm belljar_vm_0 used 0600 temp files and BOTH were unlinked in finally!
    expect(seenNftFiles.length).toBe(2);
    for (const f of seenNftFiles) {
      expect(f.mode).toBe(0o600);
      expect(existsSync(f.path)).toBe(false);
    }
    expect(seenNftFiles[0]?.content).toContain("table inet belljar_host_0");
    expect(seenNftFiles[1]?.content).toContain("table inet belljar_vm_0");

    const directCmdStrings = directCommands.map((c) => `${c.command} ${c.args.join(" ")}`);
    expect(directCmdStrings).toContain("sysctl -w net.ipv4.ip_forward=1");
    expect(directCmdStrings).toContain("ip netns add belljar-vm-0");
    expect(directCmdStrings).toContain("nft delete table inet belljar_host_0");
    expect(directCmdStrings).toContain("ip link del pvh0");
    expect(directCmdStrings).toContain("ip netns exec belljar-vm-0 ip link del ptap0");
    expect(directCmdStrings).toContain("ip netns del belljar-vm-0");

    // 2. wireguard mode: creates veth underlay, /32 peer route, host belljar_host_0 UDP-only rule, binds DNS to 10.201.0.1:53, pipes WG secret via stdin only!
    // Fresh allocators per mode: NetnsSlotAllocator is round-robin, so a released slot is not reused at once.
    const wgAllocator = new NetnsSlotAllocator();
    const wgCommands: NetnsCommandInvocation[] = [];
    const wgNftBatches: string[] = [];
    const wgConfigPath = join(workDir, "wg-secret.conf");
    const wgSecretText =
      "[Interface]\nPrivateKey = SUPER_SECRET_WG_KEY_DO_NOT_LOG\n[Peer]\nPublicKey = PUBKEY\nEndpoint = 198.51.100.20:51820\n";
    writeFileSync(wgConfigPath, wgSecretText, { mode: 0o600 });
    let dnsClosed = false;
    let dnsBoundHost = "";
    let dnsBoundPort = -1;

    const wgSession = await NetnsTapSession.create({
      allocator: wgAllocator,
      config: {
        tempConfigDir: nftTmpDir,
        upstreamExit: { mode: "wireguard", configFilePath: wgConfigPath },
        systemAdapter: {
          async exec(inv) {
            wgCommands.push(inv);
            const fIdx = inv.args.indexOf("-f");
            if (fIdx !== -1) {
              const nftPath = inv.args[fIdx + 1]!;
              expect(nftPath).not.toBe("-");
              wgNftBatches.push(readFileSync(nftPath, "utf8"));
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            dnsBoundHost = opts.bindHost;
            dnsBoundPort = opts.port;
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {
                dnsClosed = true;
              },
            };
          },
        },
      },
    });
    expect(wgAllocator.activeCount).toBe(1);
    expect(dnsBoundHost).toBe("10.201.0.1");
    expect(dnsBoundPort).toBe(53);
    const wgCmdStrings = wgCommands.map((c) => `${c.command} ${c.args.join(" ")}`);
    expect(wgCmdStrings).toContain("ip link add pvh0 type veth peer name pvn0");
    expect(wgCmdStrings).toContain(
      "ip netns exec belljar-vm-0 ip route replace 198.51.100.20/32 via 10.201.0.1 dev pvn0",
    );
    expect(wgCmdStrings).toContain("ip netns exec belljar-vm-0 ip route replace default dev pwg0");
    expect(wgNftBatches[0]).toContain("table inet belljar_host_0");
    expect(wgNftBatches[0]).toContain("ip daddr 198.51.100.20 udp dport 51820 accept");
    const setconfCmd = wgCommands.find((c) => c.args.includes("setconf"));
    expect(setconfCmd).toBeDefined();
    expect(setconfCmd?.args.join(" ")).not.toContain("SUPER_SECRET_WG_KEY");
    expect(setconfCmd?.args.join(" ")).not.toContain(wgConfigPath);
    expect(setconfCmd?.stdin).toBe(wgSecretText);
    await wgSession.destroy();
    await wgSession.destroy(); // idempotent
    expect(dnsClosed).toBe(true);
    expect(wgAllocator.activeCount).toBe(0);
    expect(wgCommands.map((c) => `${c.command} ${c.args.join(" ")}`)).toContain(
      "nft delete table inet belljar_host_0",
    );

    // 3. socks5_tunnel partial failure after tunnel spawn -> kills tunnel, wipes 0600 temp config, deletes host nft table, veth, netns!
    const socksAllocator = new NetnsSlotAllocator();
    let spawnedConfigPath = "";
    let tunnelKilled = false;
    const socksCmds: string[] = [];
    const cfgDir = join(workDir, "tunnel-cfg");
    const socksAdapter: NetnsSystemAdapter = {
      async exec(inv) {
        socksCmds.push(`${inv.command} ${inv.args.join(" ")}`);
        if (inv.command === "ip" && inv.args.includes("nft")) {
          throw new Error("simulated nft failure after tunnel start");
        }
        return { stdout: "", stderr: "" };
      },
      async spawnTunnel(inv) {
        spawnedConfigPath = inv.args[0] ?? "";
        expect(inv.args.join(" ")).not.toContain("secret-socks-pass");
        expect(existsSync(spawnedConfigPath)).toBe(true);
        const mode = statSync(spawnedConfigPath).mode & 0o777;
        expect(mode).toBe(0o600);
        const cfgText = readFileSync(spawnedConfigPath, "utf8");
        expect(cfgText).toContain("udp: 'udp'");
        expect(cfgText).toContain("password: 'secret-socks-pass'");
        return {
          pid: 42424,
          kill() {
            tunnelKilled = true;
            return { exited: true };
          },
        };
      },
    };

    await expect(
      NetnsTapSession.create({
        allocator: socksAllocator,
        config: {
          tempConfigDir: cfgDir,
          upstreamExit: {
            mode: "socks5_tunnel",
            implementation: "hev-socks5-tunnel",
            proxyHost: "198.51.100.10",
            proxyPort: 1080,
            username: "belljar-user",
            password: "secret-socks-pass",
          },
          systemAdapter: socksAdapter,
        },
      }),
    ).rejects.toThrow("simulated nft failure after tunnel start");

    expect(tunnelKilled).toBe(true);
    expect(spawnedConfigPath).not.toBe("");
    expect(existsSync(spawnedConfigPath)).toBe(false);
    expect(socksCmds).toContain(
      "ip netns exec belljar-vm-0 ip route replace 198.51.100.10/32 via 10.201.0.1 dev pvn0",
    );
    expect(socksCmds).toContain("nft delete table inet belljar_host_0");
    expect(socksAllocator.activeCount).toBe(0);
  });

  test("netns_tap fails closed with NetnsPolicyIncompatibleError on incompatible origin/host/HTTP policies unless explicitly opted in", async () => {
    // Public internet & deny-all are honestly enforceable by default
    expect(() => validateNetnsEgressPolicy({ allowPublicInternet: true })).not.toThrow();
    expect(() =>
      validateNetnsEgressPolicy({ allowPublicInternet: true, allowedOrigins: ["*"] }),
    ).not.toThrow();
    expect(() => validateNetnsEgressPolicy({})).not.toThrow();

    // Specific origins / hosts MUST fail closed without allowIpOnlyDomainPolicy: true
    expect(() => validateNetnsEgressPolicy({ allowedOrigins: ["https://api.example.com"] })).toThrow(
      NetnsPolicyIncompatibleError,
    );
    expect(() => validateNetnsEgressPolicy({ allowedHosts: ["api.example.com"] })).toThrow(
      NetnsPolicyIncompatibleError,
    );

    // With explicit allowIpOnlyDomainPolicy: true, standard 80/443 origins & hosts are accepted...
    expect(() =>
      validateNetnsEgressPolicy(
        { allowedOrigins: ["https://api.example.com"] },
        { allowIpOnlyDomainPolicy: true },
      ),
    ).not.toThrow();
    expect(() =>
      validateNetnsEgressPolicy({ allowedHosts: ["api.example.com"] }, { allowIpOnlyDomainPolicy: true }),
    ).not.toThrow();

    // ...while non-80/443 ports, path restrictions, non-HTTP schemes, and HTTP/TLS-layer features STILL fail closed!
    for (const badPolicy of [
      { allowedOrigins: ["https://api.example.com:8443"] },
      { allowedOrigins: ["http://api.example.com:443"] },
      { allowedOrigins: ["https://api.example.com/only-this-path"] },
      { allowedOrigins: ["ws://api.example.com"] },
      { allowLoopbackOrigins: ["http://127.0.0.1:8080"] },
      { allowPrivateIps: true },
      { spkiPins: ["sha256/AAAA"] },
      { stripResourceTypes: ["image" as const] },
      { maxBytes: 1024 },
      { followOffsiteRedirects: false },
    ]) {
      expect(() => validateNetnsEgressPolicy(badPolicy, { allowIpOnlyDomainPolicy: true })).toThrow(
        NetnsPolicyIncompatibleError,
      );
    }

    // FirecrackerLeaseProvider in netns_tap mode rejects incompatible allowedOrigins fail-closed!
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      egressTransport: "netns_tap",
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });
    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-incompat-origin",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowedOrigins: ["https://strict.example.com"] },
          deadlineMs: deadline,
        },
        "req-incompat",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (pending.ok) {
        await expect(provider.ready(pending)).rejects.toThrow(NetnsPolicyIncompatibleError);
      }
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  test("kernel seal_gate priority -10 drop + in-flight DNS seal race fence + provider retains custody on seal failure", async () => {
    const nftBatches: string[] = [];
    const nftDir = join(workDir, "seal-test");
    const allocator = new NetnsSlotAllocator();

    // 1. Verify seal() and unseal() execute atomic kernel batches via 0600 temp files,
    //    and empty policy `{}` bound via bindPolicy({}) fails closed on live DNS proxy.
    let sessionDnsProxy: DnsPolicyProxy | undefined;
    const session = await NetnsTapSession.create({
      allocator,
      startSealed: true,
      config: {
        tempConfigDir: nftDir,
        dnsBindHost: "127.0.0.1",
        dnsResolver: async () => ({ ips: ["93.184.216.34"], ttlSeconds: 60 }),
        systemAdapter: {
          async exec(inv) {
            const fIdx = inv.args.indexOf("-f");
            if (fIdx !== -1) {
              nftBatches.push(readFileSync(inv.args[fIdx + 1]!, "utf8"));
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            sessionDnsProxy = await DnsPolicyProxy.start({ ...opts, bindHost: "127.0.0.1", port: 0 });
            return sessionDnsProxy;
          },
        },
      },
    });

    try {
      session.bindPolicy({});
      await session.unseal();
      expect(nftBatches.at(-1)).toContain("flush set inet belljar_vm_0 allowed_v4");
      expect(nftBatches.at(-1)).toContain("flush chain inet belljar_vm_0 seal_gate");
      const emptyBoundResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          sessionDnsProxy!.port,
          encodeDnsQuery({ id: 0x6f01, name: "public.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(emptyBoundResp.rcode).toBe(DNS_RCODE.REFUSED);

      session.bindPolicy({ allowPublicInternet: true });
      const pubBoundResp = parseDnsResponse(
        await sendUdpDnsQuery(
          "127.0.0.1",
          sessionDnsProxy!.port,
          encodeDnsQuery({ id: 0x6f02, name: "public.example.com", qtype: DNS_QTYPE.A }),
        ),
      )!;
      expect(pubBoundResp.rcode).toBe(DNS_RCODE.NOERROR);
      expect(pubBoundResp.answers.map((a) => a.address)).toEqual(["93.184.216.34"]);

      // Race A: DnsPolicyProxy sealed while upstream resolver is in-flight -> MUST NOT call onAllowIps, returns REFUSED!
      let resolveInFlightDns!: (v: { ips: string[]; ttlSeconds: number }) => void;
      let resolverHit = false;
      let allowCallsBeforeRaceA = 0;
      const proxyA = await DnsPolicyProxy.start({
        bindHost: "127.0.0.1",
        port: 0,
        policy: { allowPublicInternet: true },
        resolver: async () => {
          resolverHit = true;
          return new Promise((r) => {
            resolveInFlightDns = r;
          });
        },
        onAllowIps: async () => {
          allowCallsBeforeRaceA += 1;
        },
      });
      try {
        const qPromise = proxyA.processQueryPacket(
          encodeDnsQuery({ id: 0x7001, name: "race-a.example.com", qtype: DNS_QTYPE.A }),
        );
        await new Promise((r) => setTimeout(r, 10));
        expect(resolverHit).toBe(true);
        proxyA.seal();
        resolveInFlightDns({ ips: ["93.184.216.34"], ttlSeconds: 60 });
        const respA = parseDnsResponse((await qPromise)!)!;
        expect(respA.rcode).toBe(DNS_RCODE.REFUSED);
        expect(allowCallsBeforeRaceA).toBe(0);
      } finally {
        proxyA.close();
      }

      // Race B: DnsPolicyProxy sealed mid-flight DURING onAllowIps -> triggers immediate onSealedPostInsert re-flush & returns REFUSED!
      let postInsertReFlushed = false;
      let finishOnAllow!: () => void;
      let onAllowEntered!: () => void;
      const enteredOnAllow = new Promise<void>((r) => {
        onAllowEntered = r;
      });
      const proxyB = await DnsPolicyProxy.start({
        bindHost: "127.0.0.1",
        port: 0,
        policy: { allowPublicInternet: true },
        resolver: async () => ({ ips: ["93.184.216.34"], ttlSeconds: 60 }),
        onAllowIps: async () => {
          onAllowEntered();
          await new Promise<void>((r) => {
            finishOnAllow = r;
          });
        },
        onSealedPostInsert: async () => {
          postInsertReFlushed = true;
        },
      });
      try {
        const qPromise = proxyB.processQueryPacket(
          encodeDnsQuery({ id: 0x7002, name: "race-b.example.com", qtype: DNS_QTYPE.A }),
        );
        await enteredOnAllow;
        proxyB.seal();
        finishOnAllow();
        const respB = parseDnsResponse((await qPromise)!)!;
        expect(respB.rcode).toBe(DNS_RCODE.REFUSED);
        expect(postInsertReFlushed).toBe(true);
      } finally {
        proxyB.close();
      }

      // Verify NetnsTapSession.seal() installs seal_gate drop and flushes both sets
      await session.seal();
      const lastSealBatch = nftBatches.at(-1)!;
      expect(lastSealBatch).toContain("flush chain inet belljar_vm_0 seal_gate");
      expect(lastSealBatch).toContain("add rule inet belljar_vm_0 seal_gate counter drop");
      expect(lastSealBatch).toContain("flush set inet belljar_vm_0 allowed_v4");
      expect(lastSealBatch).toContain("flush set inet belljar_vm_0 allowed_v6");
    } finally {
      await session.destroy();
    }
    expect(allocator.activeCount).toBe(0);

    // 2. FirecrackerLeaseProvider awaits netnsSession.seal() and retains custody if seal() fails!
    let failSeal = true;
    let sealAttempts = 0;
    let destroyed = false;
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      egressTransport: "netns_tap",
      netnsTap: {
        tempConfigDir: join(workDir, "provider-seal-custody"),
        systemAdapter: {
          async exec(inv) {
            const fIdx = inv.args.indexOf("-f");
            if (fIdx !== -1) {
              const batch = readFileSync(inv.args[fIdx + 1]!, "utf8");
              if (batch.includes("add rule inet belljar_vm_0 seal_gate counter drop")) {
                sealAttempts += 1;
                if (failSeal) {
                  throw new Error("simulated kernel seal_gate failure");
                }
              }
            }
            if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del") {
              destroyed = true;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {},
            };
          },
        },
      },
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-seal-custody",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-seal-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease } = await provider.ready(pending);

      // First end() fails because kernel seal() failed -> custody MUST be retained!
      await expect(provider.end(lease.leaseId, lease.generation, "completed")).rejects.toThrow(
        "simulated kernel seal_gate failure",
      );
      expect(sealAttempts).toBe(1);
      expect(destroyed).toBe(false);

      // Admission slot MUST remain held (maxConcurrent: 1 blocks new lease)!
      const refused = await provider.acquire(
        {
          principalId: "tenant-other",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-blocked",
        deadline,
      );
      expect(refused.ok).toBe(false);

      // Once seal() succeeds, retrying end() finishes teardown and releases capacity!
      failSeal = false;
      const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(receipt.reason).toBe("completed");
      expect(sealAttempts).toBe(2);
      expect(destroyed).toBe(true);
    } finally {
      await provider.close();
    }
  });

  test("failed NetnsTapSession.destroy() throws NetnsTeardownError, retains slot custody, and retries ONLY uncleaned steps", async () => {
    const allocator = new NetnsSlotAllocator();
    const cfgDir = join(workDir, "retry-destroy");
    let failTunnelKill = true;
    let failHostNftDelete = true;
    let failNetnsDelete = true;
    const teardownLog: string[] = [];

    const session = await NetnsTapSession.create({
      allocator,
      config: {
        tempConfigDir: cfgDir,
        upstreamExit: {
          mode: "socks5_tunnel",
          proxyHost: "198.51.100.10",
          proxyPort: 1080,
          username: "u",
          password: "p",
        },
        systemAdapter: {
          async exec(inv) {
            const cmd = `${inv.command} ${inv.args.join(" ")}`;
            if (cmd === "nft delete table inet belljar_host_0") {
              teardownLog.push("host_nft_delete");
              if (failHostNftDelete) throw new Error("host nft busy");
            } else if (cmd === "ip link del pvh0") {
              teardownLog.push("veth_delete");
            } else if (cmd === "ip netns exec belljar-vm-0 ip link del ptap0") {
              teardownLog.push("tap_delete");
            } else if (cmd === "ip netns del belljar-vm-0") {
              teardownLog.push("netns_delete");
              if (failNetnsDelete) throw new Error("netns busy");
            }
            return { stdout: "", stderr: "" };
          },
          async spawnTunnel() {
            return {
              pid: 99999,
              kill() {
                teardownLog.push("tunnel_kill");
                if (failTunnelKill) return { exited: false };
                return { exited: true };
              },
            };
          },
          async startDnsProxy(opts) {
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {
                teardownLog.push("dns_close");
              },
            };
          },
        },
      },
    });

    expect(allocator.activeCount).toBe(1);

    // Attempt 1: tunnel_kill, host_nft_delete, and netns_delete fail; dns_close, veth_delete, tap_delete succeed!
    let caughtErr: unknown;
    try {
      await session.destroy();
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(NetnsTeardownError);
    const tdErr = caughtErr as NetnsTeardownError;
    expect(tdErr.failures.map((f) => f.step)).toEqual(["tunnel_kill", "host_nft_delete", "netns_delete"]);
    expect(session.destroyed).toBe(false);
    expect(allocator.activeCount).toBe(1); // Slot MUST stay held!

    // Attempt 2: clear failures -> retries ONLY the 3 remaining uncleaned steps (NEVER re-runs dns_close/veth_delete/tap_delete)!
    teardownLog.length = 0;
    failTunnelKill = false;
    failHostNftDelete = false;
    failNetnsDelete = false;
    await session.destroy();
    expect(teardownLog).toEqual(["tunnel_kill", "host_nft_delete", "netns_delete"]);
    expect(session.destroyed).toBe(true);
    expect(allocator.activeCount).toBe(0);

    // Attempt 3: idempotent no-op after full teardown
    teardownLog.length = 0;
    await session.destroy();
    expect(teardownLog).toEqual([]);

    // Provider-level custody: failed netnsSession.destroy() rejects provider.end(), holds admission & netns slot, and succeeds on retry!
    let failProviderDestroy = true;
    let providerDestroyCalls = 0;
    let providerDestroyed = false;
    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      egressTransport: "netns_tap",
      netnsTap: {
        tempConfigDir: join(workDir, "provider-destroy-custody"),
        systemAdapter: {
          async exec(inv) {
            if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del") {
              providerDestroyCalls += 1;
              if (failProviderDestroy) {
                throw new Error("netns busy");
              }
              providerDestroyed = true;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {},
            };
          },
        },
      },
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-destroy-custody",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-destroy-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease } = await provider.ready(pending);

      await expect(provider.end(lease.leaseId, lease.generation, "completed")).rejects.toThrow(
        NetnsTeardownError,
      );
      expect(providerDestroyCalls).toBe(1);
      expect(providerDestroyed).toBe(false);

      // Capacity still held until retry succeeds
      const blocked = await provider.acquire(
        {
          principalId: "tenant-other",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-destroy-blocked",
        deadline,
      );
      expect(blocked.ok).toBe(false);

      failProviderDestroy = false;
      const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(receipt.reason).toBe("completed");
      expect(providerDestroyCalls).toBe(2);
      expect(providerDestroyed).toBe(true);
    } finally {
      await provider.close();
    }
  });

  test("createUpstreamUdpDnsResolver uses crypto TxID, rejects spoofed sender/QR/QNAME/CLASS/unchained owners, and accepts valid CNAME chains", async () => {
    // 1. Unit-level validation checks on validateUpstreamDnsResponse
    const baseQuery = parseDnsQuery(
      encodeDnsQuery({ id: 0x4242, name: "app.example.com", qtype: DNS_QTYPE.A }),
    )!;

    // QR=0 (query, not response) -> rejected (null)
    const qrZero = parseDnsResponse(
      encodeDnsQuery({ id: 0x4242, name: "app.example.com", qtype: DNS_QTYPE.A }),
    )!;
    expect(
      validateUpstreamDnsResponse(qrZero, { txId: 0x4242, qname: "app.example.com", qtype: DNS_QTYPE.A }),
    ).toBeNull();

    // Mismatched QNAME -> rejected (null)
    const wrongQnameQuery = parseDnsQuery(
      encodeDnsQuery({ id: 0x4242, name: "evil.example.org", qtype: DNS_QTYPE.A }),
    )!;
    const wrongQnameResp = parseDnsResponse(
      encodeDnsResponse(wrongQnameQuery, {
        rcode: DNS_RCODE.NOERROR,
        answers: [{ name: "evil.example.org", type: DNS_QTYPE.A, ttl: 60, address: "198.51.100.99" }],
      }),
    )!;
    expect(
      validateUpstreamDnsResponse(wrongQnameResp, {
        txId: 0x4242,
        qname: "app.example.com",
        qtype: DNS_QTYPE.A,
      }),
    ).toBeNull();

    // Non-IN class (CH = 3) -> rejected (null)
    const wrongClassResp = parseDnsResponse(
      encodeDnsResponse(baseQuery, {
        rcode: DNS_RCODE.NOERROR,
        answers: [
          { name: "app.example.com", type: DNS_QTYPE.A, classCode: 3, ttl: 60, address: "93.184.216.34" },
        ],
      }),
    )!;
    expect(
      validateUpstreamDnsResponse(wrongClassResp, {
        txId: 0x4242,
        qname: "app.example.com",
        qtype: DNS_QTYPE.A,
      }),
    ).toBeNull();

    // Unrelated answer owner name (not matching QNAME or CNAME chain) -> rejected (null)
    const unchainedResp = parseDnsResponse(
      encodeDnsResponse(baseQuery, {
        rcode: DNS_RCODE.NOERROR,
        answers: [{ name: "poison.attacker.net", type: DNS_QTYPE.A, ttl: 60, address: "198.51.100.77" }],
      }),
    )!;
    expect(
      validateUpstreamDnsResponse(unchainedResp, {
        txId: 0x4242,
        qname: "app.example.com",
        qtype: DNS_QTYPE.A,
      }),
    ).toBeNull();

    // Valid multi-hop CNAME chain -> ACCEPTED with min TTL across chain!
    const validCnameResp = parseDnsResponse(
      encodeDnsResponse(baseQuery, {
        rcode: DNS_RCODE.NOERROR,
        answers: [
          {
            name: "app.example.com",
            type: DNS_QTYPE.CNAME,
            classCode: DNS_CLASS_IN,
            ttl: 120,
            address: "edge.cdn.example",
          },
          {
            name: "edge.cdn.example",
            type: DNS_QTYPE.CNAME,
            classCode: DNS_CLASS_IN,
            ttl: 45,
            address: "origin.cdn.example",
          },
          {
            name: "origin.cdn.example",
            type: DNS_QTYPE.A,
            classCode: DNS_CLASS_IN,
            ttl: 90,
            address: "93.184.216.34",
          },
        ],
      }),
    )!;
    expect(
      validateUpstreamDnsResponse(validCnameResp, {
        txId: 0x4242,
        qname: "app.example.com",
        qtype: DNS_QTYPE.A,
      }),
    ).toEqual({ kind: "ok", ips: ["93.184.216.34"], ttlSeconds: 45 });

    // 2. Live UDP test: attacker sends forged sender + forged QR/QNAME/unchained packets BEFORE legit upstream replies!
    const attackerSock = await Bun.udpSocket({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {},
        error() {},
      },
    });
    const observedTxIds = new Set<number>();
    const upstreamSock = await Bun.udpSocket({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(sock, buf, clientPort, clientAddr) {
          const parsed = parseDnsQuery(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          if (!parsed || parsed.questions.length === 0) return;
          observedTxIds.add(parsed.id);

          // Attack 1: Forged packet from attacker's DIFFERENT port with exact matching TxID!
          const forgedFromAttacker = encodeDnsResponse(parsed, {
            rcode: DNS_RCODE.NOERROR,
            answers: [
              { name: parsed.questions[0]!.name, type: DNS_QTYPE.A, ttl: 60, address: "198.51.100.1" },
            ],
          });
          attackerSock.send(forgedFromAttacker, clientPort, clientAddr);

          // Attack 2: Forged QR=0 packet from upstream socket
          sock.send(buf, clientPort, clientAddr);

          // Attack 3: Forged unchained-owner packet from upstream socket
          const forgedUnchained = encodeDnsResponse(parsed, {
            rcode: DNS_RCODE.NOERROR,
            answers: [{ name: "unrelated.evil.test", type: DNS_QTYPE.A, ttl: 60, address: "198.51.100.2" }],
          });
          sock.send(forgedUnchained, clientPort, clientAddr);

          // Attack 4: Forged non-IN class packet from upstream socket
          const forgedWrongClass = encodeDnsResponse(parsed, {
            rcode: DNS_RCODE.NOERROR,
            answers: [
              {
                name: parsed.questions[0]!.name,
                type: DNS_QTYPE.A,
                classCode: 3,
                ttl: 60,
                address: "198.51.100.3",
              },
            ],
          });
          sock.send(forgedWrongClass, clientPort, clientAddr);

          // Legitimate CNAME + A reply arrives 30ms later -> MUST be the one accepted!
          setTimeout(() => {
            const legit = encodeDnsResponse(parsed, {
              rcode: DNS_RCODE.NOERROR,
              answers: [
                {
                  name: parsed.questions[0]!.name,
                  type: DNS_QTYPE.CNAME,
                  ttl: 55,
                  address: "target.example.com",
                },
                { name: "target.example.com", type: DNS_QTYPE.A, ttl: 80, address: "93.184.216.34" },
              ],
            });
            sock.send(legit, clientPort, clientAddr);
          }, 30);
        },
      },
    });

    try {
      const resolver = createUpstreamUdpDnsResolver("127.0.0.1", upstreamSock.port, 2_000);
      const res1 = await resolver("app.example.com", "A");
      expect(res1).toEqual({ ips: ["93.184.216.34"], ttlSeconds: 55 });

      const res2 = await resolver("app.example.com", "A");
      expect(res2).toEqual({ ips: ["93.184.216.34"], ttlSeconds: 55 });
      expect(observedTxIds.size).toBeGreaterThanOrEqual(1);
    } finally {
      upstreamSock.close();
      attackerSock.close();
    }
  });

  test("FirecrackerLeaseProvider integrates opt-in netns_tap (PUT /network-interfaces/eth0, boot args, nicCount===1, teardown custody) while keeping vsock_connect default", async () => {
    const createdVmms: MockFirecrackerInstance[] = [];
    const createdSessions: Array<{
      destroyed: boolean;
      sealed: boolean;
      boundPolicy?: EgressPolicy;
    }> = [];

    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      egressTransport: "netns_tap",
      netnsTap: {
        mtu: 1280,
        tempConfigDir: join(workDir, "provider-netns-h3"),
        systemAdapter: {
          async exec(inv) {
            if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del") {
              const latest = createdSessions.at(-1);
              if (latest) latest.destroyed = true;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            const state: { destroyed: boolean; sealed: boolean; boundPolicy?: EgressPolicy } = {
              destroyed: false,
              sealed: opts.startSealed,
            };
            createdSessions.push(state);
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy(policy) {
                state.boundPolicy = policy;
              },
              seal() {
                state.sealed = true;
              },
              unseal() {
                state.sealed = false;
              },
              close() {
                state.sealed = true;
              },
            };
          },
        },
      },
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        onVmmCreated: (vmm) => createdVmms.push(vmm),
      }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-netns-h3",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-netns-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      const trace = provider.getSandboxTrace(lease.leaseId);
      expect(trace?.egressTransport).toBe("netns_tap");
      expect(trace?.nicCount).toBe(1);
      expect(trace?.netnsName).toBe("belljar-vm-0");
      expect(trace?.tapName).toBe("ptap0");
      expect(trace?.guestIp).toBe("10.200.0.2");
      expect(trace?.gatewayIp).toBe("10.200.0.1");

      const vmm = createdVmms[0]!;
      expect(vmm.apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "GET /version",
        "PUT /machine-config",
        "PUT /boot-source",
        "PUT /drives/root",
        "PUT /network-interfaces/eth0",
        "PUT /vsock",
        "PUT /actions",
      ]);
      const bootCall = vmm.apiCalls.find((c) => c.path === "/boot-source");
      const bootArgs = String((bootCall?.body as { boot_args?: string } | undefined)?.boot_args ?? "");
      expect(bootArgs).toContain("belljar.netns_tap=1");
      expect(bootArgs).toContain("belljar.guest_ip=10.200.0.2");
      expect(bootArgs).toContain("belljar.gw_ip=10.200.0.1");
      expect(bootArgs).toContain("belljar.mtu=1280");

      expect(createdSessions[0]?.boundPolicy).toEqual({ allowPublicInternet: true });
      expect(createdSessions[0]?.sealed).toBe(false);

      await provider.end(lease.leaseId, lease.generation, "completed");
      expect(createdSessions[0]?.destroyed).toBe(true);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }

    // Fail-closed check: in netns_tap mode, if guest reports nicCount !== 1 (e.g. 2), ready() MUST reject and destroy netns!
    let leakedSessionDestroyed = false;
    const mismatchProvider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      egressTransport: "netns_tap",
      netnsTap: {
        tempConfigDir: join(workDir, "provider-netns-bad-nic"),
        systemAdapter: {
          async exec(inv) {
            if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del") {
              leakedSessionDestroyed = true;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {},
            };
          },
        },
      },
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        nicCount: 2,
      }),
    });

    try {
      const deadline = Date.now() + 10_000;
      const pending = await mismatchProvider.acquire(
        {
          principalId: "tenant-netns-bad-nic",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: deadline,
        },
        "req-netns-bad-nic",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (pending.ok) {
        await expect(mismatchProvider.ready(pending)).rejects.toThrow(GuestRebindError);
      }
      expect(leakedSessionDestroyed).toBe(true);
      expect(mismatchProvider.liveTrackedPids).toEqual([]);
    } finally {
      await mismatchProvider.close();
    }

    // buildFirecrackerSpawnCommand wraps with ip netns exec on Linux when netnsName is supplied
    const wrappedCmd = buildFirecrackerSpawnCommand(
      "/usr/local/bin/firecracker",
      { apiSocketPath: "/tmp/api.sock", id: "vm-netns", netnsName: "belljar-vm-3" },
      "linux",
    );
    expect(wrappedCmd.command).toBe("ip");
    expect(wrappedCmd.args).toEqual([
      "netns",
      "exec",
      "belljar-vm-3",
      "/usr/local/bin/firecracker",
      "--api-sock",
      "/tmp/api.sock",
      "--id",
      "vm-netns",
    ]);

    // Verify guest/init.c contains pure-C eth0 ioctls, resolv.conf, DoH disable, and preserves default proxy path
    const initSrc = readFileSync(resolve(import.meta.dir, "../guest/init.c"), "utf8");
    for (const token of [
      "belljar.netns_tap=1",
      "belljar.guest_ip=",
      "belljar.gw_ip=",
      "belljar.mtu=",
      "SIOCSIFADDR",
      "SIOCSIFNETMASK",
      "SIOCSIFMTU",
      "SIOCSIFFLAGS",
      "SIOCADDRT",
      "/etc/resolv.conf",
      "--disable-features=DnsOverHttps",
      "--proxy-server=http://127.0.0.1:18080",
    ]) {
      expect(initSrc).toContain(token);
    }
  });

  test("serialized seal/unseal revocation fence, setup-failure retry handle, absent-resource destroy convergence, and SOCKS5 ephemeral UDP relay", async () => {
    // 1. Concurrent unseal() + seal({ permanent: true }) strictly serializes so unseal NEVER undoes revocation!
    const nftBatches: string[] = [];
    let releaseSlowUnseal!: () => void;
    let enteredUnsealNft!: () => void;
    const unsealNftStarted = new Promise<void>((r) => {
      enteredUnsealNft = r;
    });
    const allocator = new NetnsSlotAllocator();
    const raceDir = join(workDir, "seal-race");

    const session = await NetnsTapSession.create({
      allocator,
      startSealed: true,
      config: {
        tempConfigDir: raceDir,
        dnsBindHost: "127.0.0.1",
        systemAdapter: {
          async exec(inv) {
            const fIdx = inv.args.indexOf("-f");
            if (fIdx !== -1) {
              const batch = readFileSync(inv.args[fIdx + 1]!, "utf8");
              nftBatches.push(batch);
              if (
                batch.includes("flush chain inet belljar_vm_0 seal_gate") &&
                !batch.includes("seal_gate counter drop")
              ) {
                enteredUnsealNft();
                await new Promise<void>((r) => {
                  releaseSlowUnseal = r;
                });
              }
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return DnsPolicyProxy.start({ ...opts, bindHost: "127.0.0.1", port: 0 });
          },
        },
      },
    });

    try {
      session.bindPolicy({ allowPublicInternet: true });
      const unsealPromise = session.unseal();
      await unsealNftStarted;
      // Permanent seal arrives mid-flight while unseal's nft batch is still running!
      const sealPromise = session.seal({ permanent: true });
      releaseSlowUnseal();

      await expect(unsealPromise).rejects.toThrow(/sealed/i);
      await sealPromise;
      // Final committed nft batch MUST be seal_gate counter drop (never unseal!)
      expect(nftBatches.at(-1)).toContain("add rule inet belljar_vm_0 seal_gate counter drop");
      // Any subsequent unseal after permanent seal MUST also fail closed
      await expect(session.unseal()).rejects.toThrow(/permanently sealed/i);
    } finally {
      await session.destroy();
    }
    expect(allocator.activeCount).toBe(0);

    // 2. Setup failure whose rollback fails preserves `.session` on NetnsTeardownError,
    // and retry converges when a previously failing veth delete later reports "Cannot find device" (absent)!
    let failVethOnce = true;
    const partialDir = join(workDir, "setup-partial");
    let caughtErr: unknown;
    try {
      await NetnsTapSession.create({
        allocator,
        config: {
          tempConfigDir: partialDir,
          systemAdapter: {
            async exec(inv) {
              // Fail at vm nftables step after host veth & netns exist
              if (inv.command === "ip" && inv.args.includes("nft")) {
                throw new Error("simulated vm nft setup fail");
              }
              if (inv.command === "ip" && inv.args[0] === "link" && inv.args[1] === "del") {
                if (failVethOnce) {
                  failVethOnce = false;
                  throw new Error("transient device busy");
                }
                throw new Error('Cannot find device "pvh0"');
              }
              return { stdout: "", stderr: "" };
            },
          },
        },
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(NetnsTeardownError);
    const teardownErr = caughtErr as NetnsTeardownError;
    expect(teardownErr.session).toBeDefined();
    expect(allocator.activeCount).toBe(1); // slot retained until retry succeeds!
    // Retry via preserved handle converges cleanly when absent device is reported
    await teardownErr.session!.destroy();
    expect(teardownErr.session!.destroyed).toBe(true);
    expect(allocator.activeCount).toBe(0);

    // 3. SOCKS5 host underlay permits RFC 1928 ephemeral UDP relay ports on the proxy IP
    const socksHostRules = buildHostUnderlayNftablesRuleset({
      slot: 0,
      vethHostName: "pvh0",
      transitHostIp: "10.201.0.1",
      transitNetnsIp: "10.201.0.2",
      dnsPort: 53,
      mode: "socks5_tunnel",
      underlayPeer: { ip: "198.51.100.10", port: 1080, protocol: "tcp_udp" },
    });
    expect(socksHostRules).toContain("ip daddr 198.51.100.10 tcp dport 1080 accept");
    expect(socksHostRules).toContain("ip daddr 198.51.100.10 udp dport 1024-65535 accept");
    expect(socksHostRules).toContain(
      'ip daddr 198.51.100.10 udp dport 1024-65535 oifname != "pvh0" masquerade',
    );

    // 4. Spawn ENOENT (missing nft binary) MUST NOT be treated as an absent host table!
    let nftExecMissing = true;
    const spawnSession = await NetnsTapSession.create({
      allocator,
      config: {
        tempConfigDir: join(workDir, "spawn-enoent"),
        dnsBindHost: "127.0.0.1",
        systemAdapter: {
          async exec(inv) {
            if (inv.command === "nft" && inv.args[0] === "delete" && nftExecMissing) {
              const err = Object.assign(new Error("spawn nft ENOENT"), {
                code: "ENOENT",
                syscall: "spawn nft",
              });
              throw err;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return DnsPolicyProxy.start({ ...opts, bindHost: "127.0.0.1", port: 0 });
          },
        },
      },
    });
    await expect(spawnSession.destroy()).rejects.toThrow(NetnsTeardownError);
    expect(spawnSession.destroyed).toBe(false);
    expect(allocator.activeCount).toBe(1);
    nftExecMissing = false;
    await spawnSession.destroy();
    expect(spawnSession.destroyed).toBe(true);
    expect(allocator.activeCount).toBe(0);

    // 5. revokeLease() awaits kernel seal failure AND does NOT poison subsequent end() retry!
    let failFirstSeal = true;
    let destroyed2 = false;
    const prov2 = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: publicKeyPem,
      bootStrategy: "cold_vm",
      maxConcurrent: 1,
      egressTransport: "netns_tap",
      netnsTap: {
        tempConfigDir: join(workDir, "provider-seal-retry"),
        systemAdapter: {
          async exec(inv) {
            const fIdx = inv.args.indexOf("-f");
            if (fIdx !== -1) {
              const batch = readFileSync(inv.args[fIdx + 1]!, "utf8");
              if (batch.includes("add rule inet belljar_vm_0 seal_gate counter drop") && failFirstSeal) {
                failFirstSeal = false;
                throw new Error("transient nft seal failure");
              }
            }
            if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del") {
              destroyed2 = true;
            }
            return { stdout: "", stderr: "" };
          },
          async startDnsProxy(opts) {
            return {
              bindHost: opts.bindHost,
              port: opts.port,
              setPolicy() {},
              seal() {},
              unseal() {},
              close() {},
            };
          },
        },
      },
      spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
    });
    try {
      const dl = Date.now() + 10_000;
      const acq = await prov2.acquire(
        {
          principalId: "tenant-seal-retry",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowPublicInternet: true },
          deadlineMs: dl,
        },
        "req-seal-retry",
        dl,
      );
      expect(acq.ok).toBe(true);
      if (acq.ok) {
        const rdy = await prov2.ready(acq);
        await expect(prov2.revokeLease(rdy.lease.leaseId, rdy.lease.generation)).rejects.toThrow(
          "transient nft seal failure",
        );
        const receipt = await prov2.end(rdy.lease.leaseId, rdy.lease.generation, "client_ended");
        expect(receipt.leaseId).toBe(rdy.lease.leaseId);
        expect(receipt.reapedAtMs).toBeGreaterThan(0);
        expect(destroyed2).toBe(true);
      }
    } finally {
      await prov2.close();
    }
  });

  test("DnsPolicyProxy rejects malformed non-ASCII, embedded-dot, and multi-question UDP packets with FORMERR and zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const proxy = await DnsPolicyProxy.start({
      bindHost: "127.0.0.1",
      port: 0,
      policy: { allowedHosts: ["allowed.example"] },
      resolver: async (hostname, qtype) => {
        if (hostname === "allowed.example" && qtype === "A") {
          return { ips: ["93.184.216.34"], ttlSeconds: 60 };
        }
        throw Object.assign(new Error("NXDOMAIN"), { code: "ENOTFOUND" });
      },
    });

    try {
      // 1. 22-byte packet with non-ASCII bytes (0x80, 0xff) in QNAME label: "\x03a\x80\xff\x00"
      const nonAsciiPacket = Uint8Array.from([
        0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x61, 0x80, 0xff, 0x00,
        0x00, 0x01, 0x00, 0x01,
      ]);
      expect(nonAsciiPacket.length).toBe(21);
      expect(decodeDnsName(nonAsciiPacket, 12)).toBeNull();
      const nonAsciiReplyWire = await sendUdpDnsQuery("127.0.0.1", proxy.port, nonAsciiPacket);
      const nonAsciiReply = parseDnsResponse(nonAsciiReplyWire);
      expect(nonAsciiReply?.id).toBe(0x1234);
      expect(nonAsciiReply?.rcode).toBe(DNS_RCODE.FORMERR);

      // 2. 23-byte packet with embedded dot (0x2e) inside a DNS label: "\x02a.\x01b\x00"
      const embeddedDotPacket = Uint8Array.from([
        0x23, 0x45, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x61, 0x2e, 0x01, 0x62,
        0x00, 0x00, 0x01, 0x00, 0x01,
      ]);
      expect(embeddedDotPacket.length).toBe(22);
      expect(decodeDnsName(embeddedDotPacket, 12)).toBeNull();
      const dotReplyWire = await sendUdpDnsQuery("127.0.0.1", proxy.port, embeddedDotPacket);
      const dotReply = parseDnsResponse(dotReplyWire);
      expect(dotReply?.id).toBe(0x2345);
      expect(dotReply?.rcode).toBe(DNS_RCODE.FORMERR);

      // 3. Control-byte label (0x01) and QDCOUNT > 1 packet
      const controlBytePacket = Uint8Array.from([
        0x34, 0x56, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x61, 0x01, 0x62, 0x00,
        0x00, 0x01, 0x00, 0x01,
      ]);
      const ctrlReply = parseDnsResponse(await sendUdpDnsQuery("127.0.0.1", proxy.port, controlBytePacket));
      expect(ctrlReply?.rcode).toBe(DNS_RCODE.FORMERR);

      const multiQuestionPacket = Uint8Array.from([
        0x45, 0x67, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x61, 0x00, 0x00, 0x01,
        0x00, 0x01, 0x01, 0x62, 0x00, 0x00, 0x01, 0x00, 0x01,
      ]);
      expect(parseDnsQuery(multiQuestionPacket)).toBeNull();
      const mqReply = parseDnsResponse(await sendUdpDnsQuery("127.0.0.1", proxy.port, multiQuestionPacket));
      expect(mqReply?.id).toBe(0x4567);
      expect(mqReply?.rcode).toBe(DNS_RCODE.FORMERR);

      // 4. Direct encodeDnsResponse fallback on synthetic unencodable name never throws
      const fallbackWire = encodeDnsResponse(
        {
          id: 0x5678,
          flags: 0x0100,
          isResponse: false,
          opcode: 0,
          rd: true,
          rcode: 0,
          qdcount: 1,
          ancount: 0,
          nscount: 0,
          arcount: 0,
          questions: [{ name: "a..b\u00ff", qtype: DNS_QTYPE.A, qclass: DNS_CLASS_IN, wireEndOffset: 20 }],
        },
        { rcode: DNS_RCODE.REFUSED },
      );
      const fallbackParsed = parseDnsResponse(fallbackWire);
      expect(fallbackParsed?.id).toBe(0x5678);
      expect(fallbackParsed?.rcode).toBe(DNS_RCODE.FORMERR);
      expect(fallbackParsed?.qdcount).toBe(0);

      // 5. Proxy stays alive and continues serving valid queries cleanly
      const validWire = encodeDnsQuery({ id: 0x7788, name: "allowed.example", qtype: DNS_QTYPE.A });
      const validReply = parseDnsResponse(await sendUdpDnsQuery("127.0.0.1", proxy.port, validWire));
      expect(validReply?.id).toBe(0x7788);
      expect(validReply?.rcode).toBe(DNS_RCODE.NOERROR);
      expect(validReply?.answers.map((a) => a.address)).toEqual(["93.184.216.34"]);

      await new Promise((r) => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
    } finally {
      proxy.close();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("NetnsTapSession hardens SOCKS5 credentials, permanent seal on destroy, local transitHostIp INPUT rules, and handle-comment verification on cleanup", async () => {
    // 1. Reject CR, LF, and NUL in SOCKS5 username/password before generating YAML config
    const rejectAllocator = new NetnsSlotAllocator();
    const noopAdapter: NetnsSystemAdapter = {
      async exec() {
        return { stdout: "", stderr: "" };
      },
      async spawnTunnel() {
        return { pid: 99999, isAlive: () => false, async kill() {} };
      },
      async startDnsProxy(opts) {
        return DnsPolicyProxy.start({ ...opts, bindHost: "127.0.0.1", port: 0 });
      },
    };
    for (const badCreds of [
      { username: "user\nport: 1234", password: "ok" },
      { username: "ok", password: "pass\r\ninjected: true" },
      { username: "user\0null", password: "ok" },
    ]) {
      const badSlot = rejectAllocator.allocate();
      await expect(
        NetnsTapSession.create({
          slot: badSlot.slot,
          policy: { allowPublicInternet: true },
          config: {
            upstreamExit: {
              mode: "socks5_tunnel",
              proxyHost: "198.51.100.10",
              proxyPort: 1080,
              ...badCreds,
            },
            systemAdapter: noopAdapter,
            tempConfigDir: join(workDir, "socks5-cred-reject"),
          },
        }),
      ).rejects.toThrow(/CR, LF, or NUL/);
      rejectAllocator.release(badSlot.slot);
    }

    // 2. Host `ip filter` interop: local underlayPeer on transitHostIp inserts INPUT rules,
    // and destroy verifies `comment "belljar-vm-<slot>"` via `nft -a list chain` before deleting any handle!
    const commands: NetnsCommandInvocation[] = [];
    const insertedRuleFiles: string[] = [];
    let nextHandle = 100;
    const allocatedSlot = 3;
    const subnet = allocateNetnsSlotSubnet(allocatedSlot);
    const trackedHandles: Array<{ chain: string; handle: string; ruleText: string }> = [];
    let failNetnsDeleteOnce = true;

    const ipFilterAdapter: NetnsSystemAdapter = {
      async exec(inv) {
        commands.push(inv);
        if (inv.command === "nft" && inv.args[0] === "list" && inv.args[1] === "table") {
          return {
            stdout: [
              "table ip filter {",
              "  chain INPUT {",
              "    type filter hook input priority filter; policy drop;",
              "  }",
              "  chain FORWARD {",
              "    type filter hook forward priority filter; policy drop;",
              "  }",
              "}",
            ].join("\n"),
            stderr: "",
          };
        }
        if (inv.command === "nft" && inv.args[0] === "--echo" && inv.args[1] === "--handle") {
          const rulePath = inv.args[3]!;
          const ruleText = readFileSync(rulePath, "utf8").trim();
          insertedRuleFiles.push(ruleText);
          const handle = String(nextHandle++);
          const chain = ruleText.includes("ip filter INPUT") ? "INPUT" : "FORWARD";
          trackedHandles.push({ chain, handle, ruleText });
          return { stdout: `${ruleText} # handle ${handle}\n`, stderr: "" };
        }
        if (
          inv.command === "nft" &&
          inv.args[0] === "-a" &&
          inv.args[1] === "list" &&
          inv.args[2] === "chain"
        ) {
          const chain = inv.args[5]!;
          // Simulate handle 100 still owned by belljar-vm-3, handle 101 replaced by unrelated Docker rule,
          // and handle 102 already absent!
          const lines = [`table ip filter {`, `  chain ${chain} {`];
          for (const item of trackedHandles.filter((h) => h.chain === chain)) {
            if (item.handle === "101") {
              lines.push(`    iifname "docker0" accept comment "unrelated-docker-rule" # handle 101`);
            } else if (item.handle === "102") {
              // absent
            } else {
              lines.push(`    ${item.ruleText} # handle ${item.handle}`);
            }
          }
          lines.push("  }", "}");
          return { stdout: lines.join("\n"), stderr: "" };
        }
        if (inv.command === "ip" && inv.args[0] === "netns" && inv.args[1] === "del" && failNetnsDeleteOnce) {
          failNetnsDeleteOnce = false;
          throw new Error("ip netns del failed (exit=1): Device or resource busy");
        }
        return { stdout: "", stderr: "" };
      },
      async spawnTunnel() {
        return { pid: 77777, isAlive: () => false, async kill() {} };
      },
      async startDnsProxy(opts) {
        return DnsPolicyProxy.start({ ...opts, bindHost: "127.0.0.1", port: 0 });
      },
    };

    const session = await NetnsTapSession.create({
      slot: allocatedSlot,
      policy: { allowPublicInternet: true },
      config: {
        upstreamExit: {
          mode: "socks5_tunnel",
          proxyHost: subnet.transitHostIp,
          proxyPort: 1080,
          username: "safe_user",
          password: "safe_password",
        },
        systemAdapter: ipFilterAdapter,
        tempConfigDir: join(workDir, "ip-filter-hardening"),
      },
    });

    // Verify INPUT rules include both DNS and local transitHostIp SOCKS5 underlay peer ports
    const inputRules = insertedRuleFiles.filter((r) => r.includes("ip filter INPUT"));
    expect(inputRules.some((r) => r.includes(`ip daddr ${subnet.transitHostIp} tcp dport 1080 accept`))).toBe(
      true,
    );
    expect(inputRules.some((r) => r.includes(`ip daddr ${subnet.transitHostIp} udp dport 1080 accept`))).toBe(
      true,
    );
    expect(
      inputRules.some((r) => r.includes(`ip daddr ${subnet.transitHostIp} udp dport 1024-65535 accept`)),
    ).toBe(true);

    // First destroy fails on `ip netns del`, yet `permanentlySealed` MUST already be true so unseal() rejects!
    await expect(session.destroy()).rejects.toBeInstanceOf(NetnsTeardownError);
    await expect(session.unseal()).rejects.toThrow(/permanently sealed or destroyed/i);

    // Verify `nft -a list chain` was queried and handle 101 (unrelated Docker rule) and 102 (absent) were NEVER deleted!
    const deleteCalls = commands.filter(
      (c) => c.command === "nft" && c.args[0] === "delete" && c.args[1] === "rule",
    );
    const deletedHandles = deleteCalls.map((c) => c.args[6]);
    expect(deletedHandles).toContain("100");
    expect(deletedHandles).not.toContain("101");
    expect(deletedHandles).not.toContain("102");

    // Second destroy succeeds cleanly
    await session.destroy();
    expect(session.destroyed).toBe(true);
  });
});
