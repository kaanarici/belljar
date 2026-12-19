// SPDX-License-Identifier: Apache-2.0
import {
  type BrowserSession,
  EncryptedProfileStore,
  generateProfileMasterKey,
  type HandoffEndpoint,
} from "@belljar/sdk";
import { assert, readFirstSseFrame, type TortureScenario } from "../context.ts";

export const visibleHandoffScenario: TortureScenario = {
  id: 13,
  name: "Visible Human Handoff UI, input forwarding & encrypted profile resume",
  async run(ctx) {
    const { browser, cluster } = ctx;
    const store = new EncryptedProfileStore({
      keyId: "eval-handoff-k1",
      masterKey: generateProfileMasterKey(),
    });
    const profileId = "eval-handoff-vault-13";
    const principalId = "tenant-handoff-13";

    await ctx.withSession(
      {
        principalId,
        egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
      },
      async (lease1) => {
        await lease1.goto(
          `${cluster.primaryOrigin}/handoff-login?access_token=top_secret_qs#secret-frag-do-not-leak`,
          { waitUntil: "load" },
        );
        const handoff = await startReview(lease1, cluster.primaryOrigin, store, profileId);
        const sse = await checkViewer(lease1, handoff);
        const authHeaders = { authorization: `Bearer ${handoff.token}` };
        await submitReview(lease1, handoff);

        // 6. Resume handoff with EncryptedProfileStore persistence -> token revoked + stream closed
        const resolutionPromise = handoff.waitForResolution();
        const resumeRes = await fetch(handoff.resumeUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: "{}",
        });
        assert(resumeRes.status === 200, `Expected POST /resume 200, got ${resumeRes.status}`);

        const resolution = await resolutionPromise;
        assert(resolution.status === "resumed", `Expected resolved status resumed, got ${resolution.status}`);
        assert(resolution.profileSaved === true, "Expected profileSaved=true on resume");
        assert(
          resolution.profileMetadata?.version === 1,
          `Expected profile v1, got ${resolution.profileMetadata?.version}`,
        );
        assert(handoff.activeViewers === 0, "Expected 0 active handoff SSE viewers after resume");

        const sseClosedOnResume = await Promise.race([
          (async () => {
            while (true) {
              const chunk = await sse.reader.read();
              if (chunk.done) return true;
            }
          })(),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
        ]);
        sse.abort();
        assert(sseClosedOnResume, "Active handoff SSE viewer must close immediately on resume");

        // Token MUST immediately return 401 on all routes after resume
        for (const [method, endpoint] of [
          ["GET", handoff.statusUrl],
          ["GET", handoff.frameUrl],
          ["POST", handoff.inputUrl],
          ["POST", handoff.resumeUrl],
          ["POST", handoff.cancelUrl],
        ] as const) {
          const afterRes = await fetch(endpoint, { method, headers: authHeaders });
          assert(
            afterRes.status === 401,
            `Revoked handoff token must return 401 on ${method} ${endpoint}, got ${afterRes.status}`,
          );
        }

        // Encrypted profile at rest must NOT contain plaintext HttpOnly cookie or localStorage secret
        const encRecord = store.getEncryptedRecord(principalId, profileId);
        assert(encRecord !== null, "Expected saved encrypted profile record");
        const encJson = JSON.stringify(encRecord);
        assert(
          !encJson.includes("verified_human_session_13") && !encJson.includes("ws_secret_handoff_13"),
          "Plaintext session cookie or workspace key leaked in encrypted profile record!",
        );
      },
    );

    // 7. Profile ids are per-principal: another tenant sees no profile under the same id
    let crossTenantDenied = false;
    try {
      await browser.open({
        principalId: "tenant-handoff-intruder",
        egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
        profile: { store, profileId, allowedOrigins: [cluster.primaryOrigin], required: true },
      });
    } catch (err) {
      crossTenantDenied = err instanceof Error && /not found for principal/.test(err.message);
    }
    assert(crossTenantDenied, "Cross-tenant handoff profile load MUST find no profile");

    // 8. Brand-new lease restores AES-256-GCM encrypted profile and sees authenticated state + HttpOnly cookie
    await ctx.withSession(
      {
        principalId,
        egressPolicy: { allowLoopbackOrigins: [cluster.primaryOrigin] },
        profile: { store, profileId, allowedOrigins: [cluster.primaryOrigin] },
      },
      async (lease2) => {
        assert(
          lease2.profileVersion === 1,
          `Expected restored profileVersion=1, got ${lease2.profileVersion}`,
        );
        await lease2.goto(`${cluster.primaryOrigin}/handoff-login`, { waitUntil: "load" });
        const restoredCheck = await lease2.run([
          {
            op: "eval",
            fn: `async () => ({
              authState: document.querySelector("#auth-state")?.textContent || "",
              workspaceKey: document.querySelector("#workspace-key")?.textContent || "",
              vaultApi: await (await fetch("/api/handoff-vault")).json(),
            })`,
          },
        ]);
        const vals = restoredCheck.steps[0]?.value as {
          authState?: string;
          workspaceKey?: string;
          vaultApi?: { ok?: boolean; user?: string; vault?: string };
        };
        assert(
          vals.authState === "authenticated:operator@belljar.test",
          `Expected authenticated page state on new lease, got ${String(vals.authState)}`,
        );
        assert(
          vals.workspaceKey === "ws_secret_handoff_13",
          `Expected restored localStorage key on new lease, got ${String(vals.workspaceKey)}`,
        );
        assert(
          vals.vaultApi?.ok === true &&
            vals.vaultApi?.user === "operator@belljar.test" &&
            vals.vaultApi?.vault === "tier-1-unlocked",
          `Expected restored HttpOnly cookie to unlock /api/handoff-vault, got ${JSON.stringify(vals.vaultApi)}`,
        );
      },
    );

    return "ui+jpeg-ok input-login-ok resume-revoked=401 aes-256-gcm-restored-new-lease=ok";
  },
};

async function checkViewer(lease1: BrowserSession, handoff: HandoffEndpoint) {
  // 1. Unauthenticated requests & wrong tokens MUST return 401 across all routes
  for (const [method, endpoint] of [
    ["GET", handoff.url],
    ["GET", handoff.statusUrl],
    ["GET", handoff.frameUrl],
    ["GET", handoff.streamUrl],
    ["POST", handoff.inputUrl],
    ["POST", handoff.resumeUrl],
    ["POST", handoff.cancelUrl],
  ] as const) {
    const unauth = await fetch(endpoint, { method });
    assert(
      unauth.status === 401,
      `Expected 401 on unauthenticated ${method} ${endpoint}, got ${unauth.status}`,
    );
  }
  const ownerCdpCheck = await lease1.openCdpEndpoint({ role: "owner", ttlMs: 10_000 });
  try {
    assert(
      (
        await fetch(handoff.statusUrl, {
          headers: { authorization: `Bearer ${ownerCdpCheck.token}` },
        })
      ).status === 401,
      "Handoff endpoint must reject lease controlToken with 401",
    );
  } finally {
    await ownerCdpCheck.close();
  }

  // 2. Authenticated status redacts query secrets + fragment & HTML UI never leaks raw token
  const authHeaders = { authorization: `Bearer ${handoff.token}` };
  const statusRes = await fetch(handoff.statusUrl, { headers: authHeaders });
  assert(statusRes.status === 200, `Expected status 200, got ${statusRes.status}`);
  const statusJson = (await statusRes.json()) as {
    handoffId: string;
    leaseId: string;
    status: string;
    reason: string;
    redactedUrl: string;
    expiresAtMs: number;
  };
  assert(statusJson.handoffId === handoff.handoffId, "handoffId mismatch");
  assert(statusJson.leaseId === lease1.lease.leaseId, "leaseId mismatch");
  assert(statusJson.status === "paused", `Expected paused status, got ${statusJson.status}`);
  assert(statusJson.reason === "auth_required", `Unexpected reason: ${statusJson.reason}`);
  assert(
    !statusJson.redactedUrl.includes("top_secret_qs") &&
      !statusJson.redactedUrl.includes("secret-frag-do-not-leak"),
    `Status URL leaked query secret or fragment: ${statusJson.redactedUrl}`,
  );

  const uiRes = await fetch(handoff.url, { headers: authHeaders });
  assert(uiRes.status === 200, `Expected HTML UI 200, got ${uiRes.status}`);
  const uiHtml = await uiRes.text();
  assert(
    uiHtml.includes("Belljar Handoff") && uiHtml.includes("Resume") && uiHtml.includes("Cancel"),
    "Visible handoff HTML UI missing expected interactive controls",
  );
  assert(!uiHtml.includes(handoff.token), "HTML UI must never embed raw handoff token");

  // 3. Live JPEG frame + SSE stream
  const frameRes = await fetch(handoff.frameUrl, { headers: authHeaders });
  assert(frameRes.status === 200, `Expected frame 200, got ${frameRes.status}`);
  const frameBytes = new Uint8Array(await frameRes.arrayBuffer());
  assert(
    frameBytes.length > 100 && frameBytes[0] === 0xff && frameBytes[1] === 0xd8 && frameBytes[2] === 0xff,
    "Handoff /frame must return valid JPEG bytes",
  );

  const sse = await readFirstSseFrame(handoff.streamUrl, handoff.token, 5_000);
  const sseJpeg = Buffer.from(sse.frame.data, "base64");
  assert(
    sseJpeg.length > 100 && sseJpeg[0] === 0xff && sseJpeg[1] === 0xd8 && sseJpeg[2] === 0xff,
    "Handoff /stream must deliver valid JPEG SSE frame",
  );

  // 4. Null JSON payload rejected cleanly with 400 (never crashes Bun)
  const nullInputRes = await fetch(handoff.inputUrl, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: "null",
  });
  assert(nullInputRes.status === 400, `Expected 400 on null input body, got ${nullInputRes.status}`);

  return sse;
}

async function submitReview(lease1: BrowserSession, handoff: HandoffEndpoint) {
  const authHeaders = { authorization: `Bearer ${handoff.token}` };
  // 5. Drive gated login form via POST /input (click + type + submit)
  const snap = await lease1.snapshot({ readOnly: true });
  const emailNode = Object.values(snap.nodes).find(
    (n) => n.tag === "input" && n.placeholder?.includes("Operator email"),
  );
  const passNode = Object.values(snap.nodes).find(
    (n) => n.tag === "input" && n.placeholder?.includes("Password"),
  );
  const submitNode = Object.values(snap.nodes).find(
    (n) => n.role === "button" && n.name?.includes("Sign In"),
  );
  assert(
    emailNode?.rect && passNode?.rect && submitNode?.rect,
    "Expected bounding rects for login form inputs and submit button",
  );

  const sendInput = async (payload: Record<string, unknown>) => {
    const r = await fetch(handoff.inputUrl, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert(r.status === 200, `POST /input failed (${r.status}) for ${JSON.stringify(payload)}`);
  };

  await sendInput({
    type: "click",
    x: Math.round(emailNode.rect.x + emailNode.rect.width / 2),
    y: Math.round(emailNode.rect.y + emailNode.rect.height / 2),
  });
  await sendInput({ type: "type", text: "operator@belljar.test" });
  await sendInput({
    type: "click",
    x: Math.round(passNode.rect.x + passNode.rect.width / 2),
    y: Math.round(passNode.rect.y + passNode.rect.height / 2),
  });
  await sendInput({ type: "type", text: "handoff-pass-13" });
  await sendInput({
    type: "click",
    x: Math.round(submitNode.rect.x + submitNode.rect.width / 2),
    y: Math.round(submitNode.rect.y + submitNode.rect.height / 2),
  });

  // Exclusive review permits observation, never agent input. Verify the actual page before resume.
  const refused = await lease1.run([{ op: "waitFor", text: "Authenticated Vault" }]);
  assert(refused.evidence?.reason === "controller_busy", "Agent batch ran during exclusive review");
  const deadline = Date.now() + 4_000;
  while (true) {
    const page = await lease1.snapshot({ readOnly: true, diff: false });
    if (page.tree.includes("authenticated:operator@belljar.test")) break;
    assert(Date.now() < deadline, "Human input login did not reach authenticated state");
    await Bun.sleep(25);
  }
}

async function startReview(
  lease1: BrowserSession,
  origin: string,
  store: EncryptedProfileStore,
  profileId: string,
) {
  const detected = await lease1.detectHandoff();
  assert(
    detected.needed && detected.reason === "auth_required",
    `Expected auth_required handoff detection, got ${JSON.stringify(detected)}`,
  );

  const handoff = await lease1.openHandoffEndpoint({
    reason: "auth_required",
    ttlMs: 30_000,
    profileStore: store,
    profileId,
    allowedOrigins: [origin],
  });
  assert(!handoff.url.includes(handoff.token), "Clean handoff url must never embed raw token");
  assert(handoff.viewerUrl === undefined, "viewerUrl must be omitted unless requested");

  return handoff;
}
