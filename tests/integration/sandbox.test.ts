// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpGateway, serveCdp } from "@belljar/bridge";
import type { RenderProfile } from "@belljar/contracts";
import { QuietBrowserControl } from "@belljar/engine";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  generateManifestSigningKeyPair,
  sha256File,
  signCohortManifest,
} from "@belljar/sandbox";
import { createMockFirecrackerSpawner } from "@belljar/sandbox/testing";

type CohortManifestPayload = Parameters<typeof signCohortManifest>[0];
type MockFirecrackerInstance = Parameters<
  NonNullable<NonNullable<Parameters<typeof createMockFirecrackerSpawner>[0]>["onVmmCreated"]>
>[0];

describe("sandbox + bridge integration", () => {
  let artifactDir: string;
  let kernelPath: string;
  let rootfsPath: string;
  let snapStatePath: string;
  let snapMemPath: string;
  let keyPair: { publicKeyPem: string; privateKeyPem: string };
  let renderProfile: RenderProfile;
  let targetServer: http.Server;
  let targetOrigin: string;

  const chromeDigest = "sha256-chrome-159-0-8154-58-pinned";

  function buildManifestPayload(): CohortManifestPayload {
    return {
      version: "1.0",
      cohortId: "belljar-fc-linux-x64-v1",
      hostArch: "x86_64",
      firecrackerVersion: "1.18.0",
      kernelPath,
      kernelSha256: sha256File(kernelPath),
      rootfsPath,
      rootfsSha256: sha256File(rootfsPath),
      chromeDigest,
      renderProfileDigest: computeRenderProfileDigest(renderProfile),
      guestInitProtocol: GUEST_INIT_PROTOCOL,
      snapshotFormatVersion: "fc-snap-v1",
      snapshotStatePath: snapStatePath,
      snapshotStateSha256: sha256File(snapStatePath),
      snapshotMemPath: snapMemPath,
      snapshotMemSha256: sha256File(snapMemPath),
      chromePageCachePrewarmed: true,
      issuedAt: "2026-12-08T00:00:00.000Z",
    };
  }

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), "belljar-fc-int-artifacts-"));
    kernelPath = join(artifactDir, "vmlinux-6.1.188");
    rootfsPath = join(artifactDir, "rootfs.ext4");
    snapStatePath = join(artifactDir, "os-prechrome.state");
    snapMemPath = join(artifactDir, "os-prechrome.mem");
    writeFileSync(kernelPath, "mock-vmlinux-6.1.188-bytes");
    writeFileSync(rootfsPath, "mock-ext4-rootfs-bytes");
    writeFileSync(snapStatePath, "mock-firecracker-state-bytes");
    writeFileSync(snapMemPath, "mock-firecracker-mem-prewarmed-chrome-page-cache");

    keyPair = generateManifestSigningKeyPair();
    renderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };

    targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("egress-port-5002-ok");
    });
    targetServer.listen(0, "127.0.0.1");
    await once(targetServer, "listening");
    targetOrigin = `http://127.0.0.1:${(targetServer.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    rmSync(artifactDir, { recursive: true, force: true });
  });

  test("sandbox hash revocation closes observer control & WS immediately, and warmChrome passes BELLJAR_WARM_CHROME=1 with sealed pre-BIND egress", async () => {
    const manifest = signCohortManifest(buildManifestPayload(), keyPair.privateKeyPem);
    const createdVmms: MockFirecrackerInstance[] = [];

    const provider = new FirecrackerLeaseProvider({
      manifest,
      manifestPublicKeyPem: keyPair.publicKeyPem,
      bootStrategy: "warm_vm_pool",
      warmVmPoolSize: 1,
      warmChrome: true,
      spawnVmm: createMockFirecrackerSpawner({
        chromeDigest,
        onVmmCreated: (vmm) => createdVmms.push(vmm),
      }),
    });

    try {
      await provider.warmup(1);
      expect(provider.warmCount).toBe(1);
      expect(createdVmms.length).toBe(1);

      // Verify BELLJAR_WARM_CHROME=1 was passed in PUT /boot-source boot_args.
      const bootCall = createdVmms[0]!.apiCalls.find((c) => c.method === "PUT" && c.path === "/boot-source");
      expect(bootCall).toBeDefined();
      expect(String((bootCall?.body as { boot_args?: string } | undefined)?.boot_args)).toContain(
        "BELLJAR_WARM_CHROME=1",
      );

      // warm-idle-chrome invariant: before BIND, port 5002 egress MUST be 100% sealed (preBindAccepted=0)!
      await expect(createdVmms[0]!.sendHttpOverEgressUds(`${targetOrigin}/pre-bind`)).rejects.toThrow();

      const deadline = Date.now() + 10_000;
      const pending = await provider.acquire(
        {
          principalId: "tenant-warm-chrome",
          engineDigest: chromeDigest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [targetOrigin] },
          deadlineMs: deadline,
        },
        "req-warm-chrome",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, receipt } = await provider.ready(pending);
      expect(receipt.bootMode).toBe("warm_pool");
      const trace = provider.getSandboxTrace(lease.leaseId);
      expect(trace?.chromePrewarmed).toBe(true);
      expect(provider.getEgressListenerStats(lease.leaseId)?.acceptedConnections).toBe(0);
      expect(
        provider.getEgressListenerStats(lease.leaseId)?.rejectedSealedConnections,
      ).toBeGreaterThanOrEqual(1);

      // Post-BIND egress now succeeds.
      const postBindRes = await createdVmms[0]!.sendHttpOverEgressUds(`${targetOrigin}/post-bind`);
      expect(postBindRes.statusCode).toBe(200);
      expect(provider.getEgressListenerStats(lease.leaseId)?.acceptedConnections).toBe(1);

      // Open observer control + bridge WS using tokenHash, then revoke by tokenHash!
      const obsToken = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsControl = await provider.openControl(lease, "read", {
        token: obsToken.token,
        role: "observer",
      });
      expect(obsControl instanceof QuietBrowserControl).toBe(true);
      const quietObs = obsControl as QuietBrowserControl;
      expect(quietObs.tokenHash).toBe(obsToken.tokenHash);

      const gateway = await CdpGateway.open({ control: obsControl, role: "observer", writerId: "observer" });
      const endpoint = serveCdp(gateway, lease.leaseId);
      const obsWs = new WebSocket(endpoint.wsUrl, {
        headers: { authorization: `Bearer ${endpoint.token}` },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        obsWs.addEventListener("open", () => resolve(), { once: true });
        obsWs.addEventListener("error", () => reject(new Error("Sandbox observer WS failed")), {
          once: true,
        });
      });
      const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
        obsWs.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), {
          once: true,
        });
      });

      // Revoke strictly by tokenHash (NOT tokenId)!
      expect(provider.revokeControlToken(lease.leaseId, obsToken.tokenHash)).toBe(true);
      expect(quietObs.isClosed).toBe(true);
      const closeInfo = await closedPromise;
      expect(closeInfo.code).toBe(4410);
      expect(gateway.isClosed).toBe(true);
      endpoint.stop();

      await provider.end(lease.leaseId, lease.generation, "completed");
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  });
});
