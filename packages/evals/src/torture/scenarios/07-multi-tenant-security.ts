// SPDX-License-Identifier: Apache-2.0
import { StaleGenerationError } from "@belljar/contracts";
import type { BrowserSession } from "@belljar/sdk";
import type { EvalFixtureCluster } from "../../fixtures.ts";
import { assert, type TortureScenario } from "../context.ts";

export const multiTenantSecurityScenario: TortureScenario = {
  id: 7,
  name: "Multi-tenant isolation, security custody & handoff",
  async run(ctx) {
    const { browser, cluster } = ctx;
    cluster.resetCounters();
    const [sessionA, sessionB] = await Promise.all([
      browser.open({
        principalId: "tenant-alpha",
        egressPolicy: {
          allowLoopbackOrigins: [cluster.primaryOrigin],
          followOffsiteRedirects: false,
        },
      }),
      browser.open({
        principalId: "tenant-beta",
        egressPolicy: {
          allowLoopbackOrigins: [cluster.primaryOrigin],
          followOffsiteRedirects: false,
        },
      }),
    ]);

    try {
      // Concurrent tenant state setup & authenticated calls
      await checkTenantState(sessionA, cluster, sessionB);

      // Assert zero credentials leaked into receipts, API exchanges, or flightTrace
      const serializedA = JSON.stringify({
        receipts: sessionA.receipts(),
        exchanges: sessionA.apiExchanges(),
        trace: sessionA.flightTrace(),
      });
      const serializedB = JSON.stringify({
        receipts: sessionB.receipts(),
        exchanges: sessionB.apiExchanges(),
        trace: sessionB.flightTrace(),
      });
      for (const secret of [
        "alpha-bearer-secret-111",
        "beta-bearer-secret-222",
        "alpha_secret_cookie",
        "beta_secret_cookie",
      ]) {
        assert(!serializedA.includes(secret), `Secret ${secret} leaked in tenant-alpha receipts/trace!`);
        assert(!serializedB.includes(secret), `Secret ${secret} leaked in tenant-beta receipts/trace!`);
      }

      // Off-site redirect custody
      const redirectNav = await sessionA.goto(`${cluster.primaryOrigin}/redirect-offsite`, {
        waitUntil: "load",
        throwOnRefusal: false,
      });
      assert(redirectNav.receipt.outcome !== "ok", "Off-site redirect should have been blocked");
      assert(
        cluster.getSecondaryHitCount() === 0,
        `Off-site secondary server was hit ${cluster.getSecondaryHitCount()} times!`,
      );
      assert(
        sessionA.receipts().some((r) => !r.allowed && r.blockedReason === "offsite_redirect_blocked"),
        "Expected offsite_redirect_blocked receipt",
      );

      // SSRF / cloud metadata IP blocked
      const ssrfNav = await sessionA.goto("http://169.254.169.254/latest/meta-data/", {
        throwOnRefusal: false,
      });
      assert(
        ssrfNav.receipt.outcome === "egress_refused",
        `SSRF metadata IP must be egress_refused, got ${ssrfNav.receipt.outcome}`,
      );

      // Stale lease generation rejected fail-closed
      let staleRejected = false;
      try {
        await browser.provider.end(sessionA.lease.leaseId, sessionA.lease.generation - 1, "client_ended");
      } catch (err) {
        staleRejected = err instanceof StaleGenerationError;
      }
      assert(staleRejected, "Stale generation must throw StaleGenerationError");

      // Live human handoff boundary: honest detection + pause/export/resume without leaking secrets
      await sessionB.goto(`${cluster.primaryOrigin}/challenge`, { waitUntil: "load" });
      const challengeDetect = await sessionB.detectHandoff();
      assert(
        challengeDetect.needed &&
          challengeDetect.reason === "interactive_challenge" &&
          challengeDetect.outcome === "interactive_challenge",
        `Expected interactive_challenge detection, got ${JSON.stringify(challengeDetect)}`,
      );

      await sessionB.goto(`${cluster.primaryOrigin}/auth-wall`, { waitUntil: "load" });
      const authDetect = await sessionB.detectHandoff();
      assert(
        authDetect.needed && authDetect.reason === "auth_required",
        `Expected auth_required detection, got ${JSON.stringify(authDetect)}`,
      );

      const paused = await sessionB.handoff().pause("auth_required");
      assert(paused.state === "paused_for_human", "Handoff must enter paused_for_human state");
      const exported = await sessionB.handoff().exportState();
      assert(exported.localStorage.tenant_vault === "beta_vault_888", "Exported state missing localStorage");
      assert(
        !JSON.stringify(sessionB.handoff().events()).includes("beta_secret_cookie") &&
          !JSON.stringify(sessionB.handoff().events()).includes("beta_vault_888"),
        "Handoff trace events must never contain raw cookie/storage values!",
      );

      // Simulate human login completion by supplying verified auth cookie on resume
      const updatedState = {
        ...exported,
        cookies: [
          ...exported.cookies,
          { name: "session_auth", value: "human_verified", domain: "127.0.0.1", path: "/" },
        ],
      };
      const resumed = await sessionB.handoff().resume(updatedState);
      assert(resumed.state === "resumed", "Handoff resume must transition cleanly");

      const protectedCheck = await sessionB.run([
        { op: "eval", fn: `async () => (await fetch("/api/protected")).json()` },
      ]);
      const protectedBody = protectedCheck.steps[0]?.value as { ok?: boolean; user?: string };
      assert(
        protectedBody?.ok === true && protectedBody?.user === "verified-human",
        "Protected API failed after human handoff resume",
      );

      return "2-tenant-isolated offsite-blocked ssrf-blocked stale-gen-rejected handoff-verified";
    } finally {
      const [retA, retB] = await Promise.all([sessionA.close(), sessionB.close()]);
      ctx.trackReapedPid(retA.reapedPid);
      ctx.trackReapedPid(retB.reapedPid);
    }
  },
};

async function checkTenantState(
  sessionA: BrowserSession,
  cluster: EvalFixtureCluster,
  sessionB: BrowserSession,
) {
  await Promise.all([
    (async () => {
      await sessionA.goto(`${cluster.primaryOrigin}/tenant`, { waitUntil: "load" });
      await sessionA.run([
        {
          op: "eval",
          fn: `() => {
                document.cookie = "tenant_cookie=alpha_secret_cookie; path=/";
                localStorage.setItem("tenant_vault", "alpha_vault_999");
              }`,
        },
        { op: "fill", target: "#tenant-token", value: "alpha-bearer-secret-111" },
        { op: "click", target: "#send-auth-req" },
        { op: "waitFor", text: "echo:true", timeoutMs: 3000 },
      ]);
    })(),
    (async () => {
      await sessionB.goto(`${cluster.primaryOrigin}/tenant`, { waitUntil: "load" });
      await sessionB.run([
        {
          op: "eval",
          fn: `() => {
                document.cookie = "tenant_cookie=beta_secret_cookie; path=/";
                localStorage.setItem("tenant_vault", "beta_vault_888");
              }`,
        },
        { op: "fill", target: "#tenant-token", value: "beta-bearer-secret-222" },
        { op: "click", target: "#send-auth-req" },
        { op: "waitFor", text: "echo:true", timeoutMs: 3000 },
      ]);
    })(),
  ]);

  // Assert zero cross-tenant cookie or localStorage leakage
  const [stateA, stateB] = await Promise.all([
    sessionA.run([
      {
        op: "eval",
        fn: `() => ({ cookie: document.cookie, vault: localStorage.getItem("tenant_vault") })`,
      },
    ]),
    sessionB.run([
      {
        op: "eval",
        fn: `() => ({ cookie: document.cookie, vault: localStorage.getItem("tenant_vault") })`,
      },
    ]),
  ]);
  const isoA = stateA.steps[0]?.value as { cookie: string; vault: string };
  const isoB = stateB.steps[0]?.value as { cookie: string; vault: string };
  assert(
    isoA.cookie.includes("alpha_secret_cookie") && !isoA.cookie.includes("beta_secret_cookie"),
    "Cookie leaked into tenant-alpha!",
  );
  assert(
    isoB.cookie.includes("beta_secret_cookie") && !isoB.cookie.includes("alpha_secret_cookie"),
    "Cookie leaked into tenant-beta!",
  );
  assert(
    isoA.vault === "alpha_vault_999" && isoB.vault === "beta_vault_888",
    "localStorage leaked between tenants!",
  );
}
