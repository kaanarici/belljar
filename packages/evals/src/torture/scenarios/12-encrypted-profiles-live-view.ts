// SPDX-License-Identifier: Apache-2.0
import { ControlAuthError } from "@belljar/contracts";
import {
  type BelljarBrowser,
  EncryptedProfileStore,
  generateProfileMasterKey,
  ProfileAuthError,
  ProfileVersionConflictError,
} from "@belljar/sdk";
import type { EvalFixtureCluster } from "../../fixtures.ts";
import { assert, readFirstSseFrame, type TortureContext, type TortureScenario } from "../context.ts";

export const encryptedProfilesLiveViewScenario: TortureScenario = {
  id: 12,
  name: "Encrypted tenant profiles (AES-256-GCM/CAS/AAD) & live-view separation",
  async run(ctx) {
    const { browser, cluster } = ctx;
    const store = new EncryptedProfileStore({
      keyId: "eval-prof-k1",
      masterKey: generateProfileMasterKey(),
    });
    const profileId = "eval-crm-alpha";

    // Lease 1: set auth cookie + localStorage, save encrypted v1 & v2, verify CAS conflict
    await checkProfilePersistence(ctx, cluster, store, profileId, browser);

    // Lease 2: fresh Chrome process restores encrypted profile + verifies live-view token separation
    const lease2 = await browser.open({
      principalId: "tenant-profile-alpha",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
      profile: { store, profileId, allowedOrigins: [cluster.primaryOrigin] },
    });
    let liveFramesReceived = 0;
    let liveServerClosed = false;
    try {
      assert(lease2.profileVersion === 2, `Expected restored profileVersion=2, got ${lease2.profileVersion}`);
      await lease2.goto(`${cluster.primaryOrigin}/tenant`, { waitUntil: "load" });
      const check = await lease2.run([
        {
          op: "eval",
          fn: `async () => ({
            vault: localStorage.getItem("alpha_vault"),
            protectedRes: await (await fetch("/api/protected")).json(),
          })`,
        },
      ]);
      const vals = check.steps[0]?.value as {
        vault?: string;
        protectedRes?: { ok?: boolean; user?: string };
      };
      assert(vals.vault === "secret_persisted_42", `Restored localStorage mismatch: ${String(vals.vault)}`);
      assert(
        vals.protectedRes?.ok === true && vals.protectedRes?.user === "verified-human",
        `Restored cookie failed protected API check: ${JSON.stringify(vals.protectedRes)}`,
      );

      // Read-only Live View stream token separation
      const live = await lease2.openLiveView({
        ttlMs: 15_000,
        quality: 55,
        maxWidth: 640,
        maxHeight: 360,
      });

      // Rejects missing token (opaque leaseId), mutation control token, and non-GET mutation attempts
      assert((await fetch(live.streamUrl)).status === 401, "Live view must reject missing token with 401");
      const ownerCdpForCheck = await lease2.openCdpEndpoint({ role: "owner", ttlMs: 10_000 });
      try {
        assert(
          (
            await fetch(live.streamUrl, {
              headers: { authorization: `Bearer ${ownerCdpForCheck.token}` },
            })
          ).status === 401,
          "Live view must reject mutation control token with 401",
        );
      } finally {
        await ownerCdpForCheck.close();
      }
      assert(
        (
          await fetch(live.streamUrl, {
            method: "POST",
            headers: { authorization: `Bearer ${live.token}` },
          })
        ).status === 405,
        "Live view must reject POST mutations with 405",
      );

      // Live-view token MUST NOT open browser control
      let liveTokenOnControlRejected = false;
      try {
        await browser.provider.openControl(lease2.lease, "read", { token: live.token });
      } catch (err) {
        liveTokenOnControlRejected = err instanceof ControlAuthError;
      }
      assert(liveTokenOnControlRejected, "Live-view token MUST be rejected by provider.openControl");

      // Stream live headless JPEG frame over SSE with valid live-view token
      await lease2.goto(`${cluster.primaryOrigin}/screencast-motion`, { waitUntil: "load" });
      const sse = await readFirstSseFrame(live.streamUrl, live.token, 5_000);
      const jpegBytes = Buffer.from(sse.frame.data, "base64");
      assert(
        jpegBytes.length > 100 && jpegBytes[0] === 0xff && jpegBytes[1] === 0xd8 && jpegBytes[2] === 0xff,
        "Live-view SSE frame must be valid JPEG",
      );
      liveFramesReceived = 1;

      // Revoking live-view token detaches the viewer synchronously, terminates the active SSE stream,
      // and rejects subsequent requests with 401.
      const revokedAtMs = Date.now();
      assert(live.revokeToken(live.tokenId), "Revoking live-view token must return true");
      assert(live.isClosed, "Revoking live-view token must mark endpoint closed synchronously");
      await assertStreamClosedAfterRevoke(sse.reader, revokedAtMs);
      sse.abort();
      assert(
        (await fetch(live.streamUrl, { headers: { authorization: `Bearer ${live.token}` } })).status === 401,
        "Revoked live-view token must return 401",
      );

      const ret = await lease2.close();
      ctx.trackReapedPid(ret.reapedPid);
      liveServerClosed = live.isClosed;
    } finally {
      const ret = await lease2.close().catch(() => undefined);
      ctx.trackReapedPid(ret?.reapedPid);
    }

    assert(liveServerClosed, "Live-view server must stop immediately on lease end");
    return `aes-256-gcm-v2-restored cas-conflict-ok cross-tenant-aad-blocked live-view-jpeg=${liveFramesReceived}`;
  },
};

async function assertStreamClosedAfterRevoke(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  revokedAtMs: number,
): Promise<void> {
  const decoder = new TextDecoder();
  let tail = "";
  let closed = false;
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (step === "timeout") break;
    if (step.done) {
      closed = true;
      break;
    }
    tail += decoder.decode(step.value, { stream: true });
  }
  assert(closed, "Active live-view SSE stream must close promptly on token revocation");
  for (const match of tail.matchAll(/"capturedAtMs":(\d+)/g)) {
    const capturedAtMs = Number(match[1]);
    assert(
      capturedAtMs <= revokedAtMs + 50,
      `Received post-revocation frame (capturedAtMs=${capturedAtMs}, revokedAtMs=${revokedAtMs})`,
    );
  }
}

async function checkProfilePersistence(
  ctx: TortureContext,
  cluster: EvalFixtureCluster,
  store: EncryptedProfileStore,
  profileId: string,
  browser: BelljarBrowser,
) {
  await ctx.withSession(
    {
      principalId: "tenant-profile-alpha",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
    },
    async (lease1) => {
      await lease1.goto(`${cluster.primaryOrigin}/tenant`, { waitUntil: "load" });
      await lease1.run([
        {
          op: "eval",
          fn: `() => {
              document.cookie = "session_auth=human_verified; path=/";
              localStorage.setItem("alpha_vault", "secret_persisted_42");
            }`,
        },
      ]);

      const meta1 = await lease1.saveProfile(store, {
        profileId,
        allowedOrigins: [cluster.primaryOrigin],
        expectedVersion: 0,
        ttlMs: 60000,
      });
      assert(meta1.version === 1, `Expected profile v1, got ${meta1.version}`);

      const rawRecord = store.getEncryptedRecord("tenant-profile-alpha", profileId);
      assert(rawRecord !== null, "Expected encrypted record at rest");
      const serializedAtRest = JSON.stringify(rawRecord);
      assert(
        !serializedAtRest.includes("human_verified") && !serializedAtRest.includes("secret_persisted_42"),
        "Plaintext cookie or localStorage leaked into encrypted record!",
      );

      const meta2 = await lease1.saveProfile(store, {
        profileId,
        allowedOrigins: [cluster.primaryOrigin],
        expectedVersion: 1,
        ttlMs: 60000,
      });
      assert(meta2.version === 2, `Expected profile v2, got ${meta2.version}`);

      // Concurrent stale write with expectedVersion: 1 MUST fail with ProfileVersionConflictError
      let casConflict = false;
      try {
        await lease1.saveProfile(store, {
          profileId,
          allowedOrigins: [cluster.primaryOrigin],
          expectedVersion: 1,
        });
      } catch (err) {
        casConflict = err instanceof ProfileVersionConflictError;
      }
      assert(casConflict, "Stale CAS profile write MUST throw ProfileVersionConflictError");
    },
  );

  // Profile ids are per-principal: another tenant sees no profile under the same id
  let crossTenantRejected = false;
  try {
    await browser.open({
      principalId: "tenant-profile-beta",
      egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
      profile: { store, profileId, allowedOrigins: [cluster.primaryOrigin], required: true },
    });
  } catch (err) {
    crossTenantRejected = err instanceof Error && /not found for principal/.test(err.message);
  }
  assert(crossTenantRejected, "Cross-tenant encrypted profile load MUST find no profile");

  // Tampered AAD/ciphertext MUST fail closed with ProfileAuthError
  const rawBeforeTamper = store.getEncryptedRecord("tenant-profile-alpha", profileId);
  if (!rawBeforeTamper) throw new Error(`Expected encrypted profile record for ${profileId}`);
  let tamperRejected = false;
  try {
    store.decryptRecord(
      { ...rawBeforeTamper, version: 99 },
      {
        principalId: "tenant-profile-alpha",
        profileId,
        allowedOrigins: [cluster.primaryOrigin],
      },
    );
  } catch (err) {
    tamperRejected = err instanceof ProfileAuthError;
  }
  assert(tamperRejected, "Tampered AAD/version MUST throw ProfileAuthError");
}
