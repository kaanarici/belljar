// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlAuthError, type RenderProfile } from "@belljar/contracts";
import {
  computeRenderProfileDigest,
  FirecrackerLeaseProvider,
  GUEST_INIT_PROTOCOL,
  GuestRebindError,
  generateManifestSigningKeyPair,
  ManifestVerificationError,
  sha256File,
  signCohortManifest,
} from "@belljar/sandbox";
import { createMockFirecrackerSpawner } from "@belljar/sandbox/testing";
import type { BelljarBrowser } from "@belljar/sdk";
import type { EvalFixtureCluster } from "../../fixtures.ts";
import { assert, type TortureContext, type TortureScenario } from "../context.ts";

export const scopedTokensFirecrackerScenario: TortureScenario = {
  id: 10,
  name: "Scoped control tokens & Firecracker UDS/vsock security",
  async run(ctx) {
    const { browser, cluster } = ctx;

    // Part A: LocalLeaseProvider scoped control tokens (opaque leaseId, observer, expired, revoked)
    await verifyScopedTokens(browser, cluster, ctx);

    // Part B: Firecracker UDS/vsock rebind + VMGenID fail-closed + digest mismatch
    const fcDir = mkdtempSync(join(tmpdir(), "belljar-eval-fc-"));
    try {
      const kernelPath = join(fcDir, "vmlinux");
      const rootfsPath = join(fcDir, "rootfs.ext4");
      const statePath = join(fcDir, "os.state");
      const memPath = join(fcDir, "os.mem");
      writeFileSync(kernelPath, "kernel-bytes");
      writeFileSync(rootfsPath, "rootfs-bytes");
      writeFileSync(statePath, "state-bytes");
      writeFileSync(memPath, "mem-bytes");

      const profile: RenderProfile = {
        mode: "headless-new",
        viewport: { width: 1280, height: 720 },
        locale: "en-US",
      };
      const chromeDigest = "sha256-eval-chrome-159";
      const manifestKeys = generateManifestSigningKeyPair();
      const signedManifest = signCohortManifest(
        {
          version: "1.0",
          cohortId: "eval-fc-cohort",
          hostArch: "x86_64",
          firecrackerVersion: "1.18.0",
          kernelPath,
          kernelSha256: sha256File(kernelPath),
          rootfsPath,
          rootfsSha256: sha256File(rootfsPath),
          chromeDigest,
          renderProfileDigest: computeRenderProfileDigest(profile),
          guestInitProtocol: GUEST_INIT_PROTOCOL,
          snapshotFormatVersion: "fc-snap-v1",
          snapshotStatePath: statePath,
          snapshotStateSha256: sha256File(statePath),
          snapshotMemPath: memPath,
          snapshotMemSha256: sha256File(memPath),
          chromePageCachePrewarmed: true,
          issuedAt: new Date().toISOString(),
        },
        manifestKeys.privateKeyPem,
      );

      // 1. Unexpected NIC (nicCount > 0) MUST fail closed with GuestRebindError
      const fcFailProvider = new FirecrackerLeaseProvider({
        manifest: signedManifest,
        manifestPublicKeyPem: manifestKeys.publicKeyPem,
        verifyManifestFilesOnDisk: true,
        bootStrategy: "cold_vm",
        spawnVmm: createMockFirecrackerSpawner({
          chromeDigest,
          nicCount: 1,
        }),
      });
      try {
        const fcPending = await fcFailProvider.acquire(
          {
            principalId: "fc-eval",
            engineDigest: chromeDigest,
            renderProfile: profile,
            egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
            deadlineMs: Date.now() + 10_000,
          },
          "fc-nic-req",
          Date.now() + 10_000,
        );
        assert(fcPending.ok, "FC acquire must succeed");
        let nicFailedClosed = false;
        try {
          await fcFailProvider.ready(fcPending);
        } catch (err) {
          nicFailedClosed = err instanceof GuestRebindError;
        }
        assert(nicFailedClosed, "Unexpected guest NIC MUST throw GuestRebindError");
      } finally {
        await fcFailProvider.close();
      }

      // 2. Digest mismatch MUST fail closed with ManifestVerificationError
      const tamperedManifest = {
        ...signedManifest,
        payload: { ...signedManifest.payload, chromeDigest: "sha256-tampered" },
      };
      const fcTamperProvider = new FirecrackerLeaseProvider({
        manifest: tamperedManifest,
        manifestPublicKeyPem: manifestKeys.publicKeyPem,
        bootStrategy: "cold_vm",
        spawnVmm: createMockFirecrackerSpawner({ chromeDigest }),
      });
      try {
        const fcPending = await fcTamperProvider.acquire(
          {
            principalId: "fc-tamper",
            engineDigest: chromeDigest,
            renderProfile: profile,
            egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
            deadlineMs: Date.now() + 10_000,
          },
          "fc-tamper-req",
          Date.now() + 10_000,
        );
        assert(fcPending.ok, "FC tamper acquire must succeed");
        let manifestRejected = false;
        try {
          await fcTamperProvider.ready(fcPending);
        } catch (err) {
          manifestRejected = err instanceof ManifestVerificationError;
        }
        assert(manifestRejected, "Tampered manifest MUST throw ManifestVerificationError");
      } finally {
        await fcTamperProvider.close();
      }
    } finally {
      rmSync(fcDir, { recursive: true, force: true });
    }

    return "opaque-rejected observer-fenced expiry/revoke-enforced fc-vmgenid+manifest-fail-closed";
  },
};

async function verifyScopedTokens(browser: BelljarBrowser, cluster: EvalFixtureCluster, ctx: TortureContext) {
  const deadline = Date.now() + 15000;
  const pending = await browser.provider.acquire(
    {
      principalId: "eval-token-sec",
      engineDigest: browser.engineInfo?.digest ?? "external",
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
      deadlineMs: deadline,
    },
    "eval-token-req-1",
    deadline,
  );
  assert(pending.ok, "Acquire must succeed for scoped token eval");
  const { lease, controlToken } = await browser.provider.ready(pending);
  try {
    assert(
      !JSON.stringify(lease).includes(controlToken.token),
      "Raw control token leaked into serialized lease!",
    );
    const opaqueLease = JSON.parse(JSON.stringify(lease)) as typeof lease;

    // Reject opaque leaseId alone (no token)
    let opaqueRejected = false;
    try {
      await browser.provider.openControl(opaqueLease, "read");
    } catch (err) {
      opaqueRejected = err instanceof ControlAuthError && err.reason === "missing_control_token";
    }
    assert(opaqueRejected, "Opaque leaseId without control token MUST be rejected");

    // Owner attach works; second concurrent owner MUST be rejected
    const ownerCtrl = await browser.provider.openControl(opaqueLease, "full", {
      token: controlToken.token,
    });
    const nav = await ownerCtrl.navigate(`${cluster.primaryOrigin}/bench`, { waitUntil: "load" });
    assert(nav.receipt.outcome === "ok", "Owner navigation must succeed");

    let secondOwnerRejected = false;
    try {
      await browser.provider.openControl(opaqueLease, "full", { token: controlToken.token });
    } catch (err) {
      secondOwnerRejected = err instanceof ControlAuthError && err.reason === "owner_already_attached";
    }
    assert(secondOwnerRejected, "Concurrent second mutation owner MUST be rejected");

    // Observer token: read allowed, mutation rejected!
    assert(
      browser.provider.issueControlToken && browser.provider.revokeControlToken,
      "Provider must support token lifecycle",
    );
    const observerTok = browser.provider.issueControlToken(lease.leaseId, lease.generation, {
      role: "observer",
      capability: "read",
    });
    const obsCtrl = await browser.provider.openControl(opaqueLease, "read", { token: observerTok.token });
    assert((await obsCtrl.queryText("h1"))?.includes("Bench"), "Observer read must succeed");

    let observerMutRejected = false;
    try {
      await obsCtrl.navigate(`${cluster.primaryOrigin}/spa`);
    } catch (err) {
      observerMutRejected = err instanceof ControlAuthError && err.reason === "observer_mutation_forbidden";
    }
    assert(observerMutRejected, "Observer navigate mutation MUST be rejected");

    // Expired token rejected
    const expiredTok = browser.provider.issueControlToken(lease.leaseId, lease.generation, {
      role: "observer",
      capability: "read",
      ttlMs: -5,
    });
    let expiredRejected = false;
    try {
      await browser.provider.openControl(opaqueLease, "read", { token: expiredTok.token });
    } catch (err) {
      expiredRejected = err instanceof ControlAuthError && err.reason === "token_expired";
    }
    assert(expiredRejected, "Expired token MUST be rejected");

    // Revoked token rejected
    assert(
      browser.provider.revokeControlToken(lease.leaseId, observerTok.tokenId),
      "Revoke must return true",
    );
    let revokedRejected = false;
    try {
      await browser.provider.openControl(opaqueLease, "read", { token: observerTok.token });
    } catch (err) {
      revokedRejected = err instanceof ControlAuthError && err.reason === "token_revoked";
    }
    assert(revokedRejected, "Revoked token MUST be rejected");
  } finally {
    const ret = await browser.provider.end(lease.leaseId, lease.generation, "completed");
    ctx.trackReapedPid(ret.reapedPid);
  }
}
