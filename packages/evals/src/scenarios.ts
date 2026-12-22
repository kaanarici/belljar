// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SnapshotNode } from "@belljar/contracts";
import {
  type BelljarBrowser,
  type BrowserSession,
  EncryptedProfileStore,
  generateProfileMasterKey,
  generateReceiptSigningKeyPair,
  type OpenSessionOptions,
  verifyReceipt,
} from "@belljar/sdk";
import {
  CATALOG,
  DOWNLOAD_CSV,
  type EvalSites,
  LOGIN,
  SESSION_COOKIE,
  VIRTUAL_TOTAL_ITEMS,
  WORKSPACE_KEY,
} from "./fixtures.ts";
import { bearer, firstFrame, isJpeg, openCdp, post, streamEnds } from "./wire.ts";

export interface TortureContext {
  readonly browser: BelljarBrowser;
  readonly sites: EvalSites;
  /** Opens a session that may reach only the fixture site, loads `path`, and always closes it. */
  visit<T>(
    path: string,
    use: (session: BrowserSession) => Promise<T>,
    options?: OpenSessionOptions,
  ): Promise<T>;
}

type Scenario = (ctx: TortureContext) => Promise<string>;

function find(snapshot: { nodes: Record<string, SnapshotNode> }, matches: (node: SnapshotNode) => boolean) {
  const node = Object.values(snapshot.nodes).find(matches);
  assert(node, `no node for ${matches}`);
  return node;
}
const named = (role: string, name: string) => (node: SnapshotNode) =>
  node.role === role && node.name === name;
const text = async (session: BrowserSession, selector: string) =>
  (await session.act({ op: "extract", selector })).value;
/** Runs code in the page's isolated world. */
const evaluate = async (session: BrowserSession, fn: string) => (await session.act({ op: "eval", fn })).value;
const refused = (reason: string) => (error: { reason?: string; code?: string }) =>
  error.reason === reason || error.code === reason;

const shadowDom: Scenario = ({ visit }) =>
  visit("/shadow", async (session) => {
    const page = await session.snapshot();
    const inShadow = (role: string) => find(page, (n) => n.role === role && (n.shadowDepth ?? 0) >= 2).ref;
    await session.run([
      { op: "fill", target: inShadow("textbox"), value: "shadow-ok-7" },
      { op: "click", target: inShadow("button") },
    ]);
    assert.equal(await text(session, "#shadow-status"), "confirmed:shadow-ok-7");
    assert.equal(await text(session, "#outer-summary"), "count:1:shadow-ok-7");
    assert.equal(await text(session, "#host-log"), "host-received:shadow-ok-7");
    return "filled and clicked two shadow roots deep";
  });

const nestedIframe: Scenario = ({ visit }) =>
  visit("/iframe", async (session) => {
    const page = await session.snapshot();
    assert.match(page.tree, /grandchild-payload-42/);
    const button = find(page, (n) => n.role === "button" && (n.framePath?.length ?? 0) >= 2);
    const run = await session.run([
      { op: "click", target: button.ref },
      { op: "waitFor", text: "acked:42", timeoutMs: 3_000 },
    ]);
    assert(run.ok, run.detail);
    assert.equal(await text(session, "#grandchild-state"), "acknowledged");
    return "read and clicked two frames deep";
  });

const virtualScroll: Scenario = ({ visit }) =>
  visit("/virtual-list", async (session) => {
    const seen = new Set<string>();
    let mostRows = 0;
    for (let top = 0; seen.size < VIRTUAL_TOTAL_ITEMS && top < 10_000; top += 210) {
      const run = await session.run(
        [
          { op: "scroll", target: "#viewport", y: top },
          { op: "waitFor", networkIdle: true, idleMs: 25, timeoutMs: 3_000 },
          { op: "eval", fn: "[...document.querySelectorAll('.vrow')].map((row) => row.dataset.itemId)" },
        ],
        { settle: false },
      );
      const rows = run.steps[2]?.value as string[];
      mostRows = Math.max(mostRows, rows.length);
      for (const id of rows) seen.add(id);
    }
    assert.equal(seen.size, VIRTUAL_TOTAL_ITEMS);
    assert(mostRows < 30, "the list must stay virtual");
    return `${seen.size} items through a ${mostRows}-row window`;
  });

const reactForm: Scenario = ({ visit }) =>
  visit("/react-form", async (session) => {
    // The form is still disabled when the page loads, so the first step has to wait for hydration.
    const run = await session.run([
      { op: "fill", target: "#sku", value: "belljar-pro-1" },
      { op: "fill", target: "#qty", value: "4abc2" },
      { op: "select", target: "#tier", value: "express" },
      { op: "click", target: "#submit-order" },
      { op: "waitFor", text: "accepted:ord-7788", timeoutMs: 3_000 },
    ]);
    assert(run.ok, run.detail);
    assert.equal(await text(session, "#order-result"), "accepted:ord-7788:BELLJAR-PRO-1:42:express");
    const order = session.apiExchanges().find((call) => call.pathname === "/api/orders");
    assert.equal(order?.status, 201);
    assert.equal(order?.authRequired, true);
    assert.doesNotMatch(JSON.stringify(order), /super-secret|sk_live|inline-body-secret|do-not-leak/);
    return "one order, no credential in the captured call";
  });

const apiExport: Scenario = async ({ visit, sites }) => {
  const spec = await visit("/spa", async (session) => {
    const run = await session.run([
      { op: "waitFor", selector: 'button[data-item-id="101"]', timeoutMs: 3_000 },
      { op: "click", target: 'button[data-item-id="101"]' },
      { op: "waitFor", text: "us-east-1", timeoutMs: 3_000 },
    ]);
    assert(run.ok, run.detail);
    return session.exportApiSpec();
  });
  // The browser is closed: the exported endpoints must answer plain HTTP.
  const call = async (path: string) => {
    const endpoint = spec.endpoints.find((e) => e.method === "GET" && e.urlTemplate.endsWith(path));
    assert.equal(endpoint?.authRequired, false, path);
    return (await fetch(new URL(path.replace(/\{\w+\}/, "102"), sites.origin))).json();
  };
  assert.deepEqual(await call("/api/catalog"), { items: CATALOG });
  assert.deepEqual(await call("/api/catalog/{catalogId}"), CATALOG[1]);
  return `${spec.endpoints.length} endpoints called without a browser`;
};

const downloads: Scenario = async ({ visit }) => {
  const [directory, file] = await visit(
    "/download",
    async (session) => {
      const arriving = session.waitForDownload(8_000);
      await session.act({
        op: "click",
        target: find(await session.snapshot(), (n) => n.role === "link").ref,
      });
      const download = await arriving;
      assert.equal(download.suggestedFilename, "quarterly-report.csv");
      assert.equal(readFileSync(download.filePath, "utf8"), DOWNLOAD_CSV);
      assert(session.downloadDirectory);
      return [session.downloadDirectory, download.filePath];
    },
    { enableDownloads: true },
  );
  assert(!existsSync(file) && !existsSync(directory), "a download outlived its session");
  return "file read, then removed with the session";
};

const tenantIsolation: Scenario = async ({ browser, visit, sites }) => {
  const tenant = async (session: BrowserSession, name: string) => {
    await evaluate(
      session,
      `() => { document.cookie = "who=${name}_cookie; path=/"; localStorage.setItem("vault", "${name}_vault"); }`,
    );
    await session.run([
      { op: "fill", target: "#tenant-token", value: `${name}-bearer-secret` },
      { op: "click", target: "#send-auth-req" },
      { op: "waitFor", text: "echo:true", timeoutMs: 3_000 },
    ]);
  };
  const stored = (session: BrowserSession) => evaluate(session, "[document.cookie, localStorage.vault]");
  return visit("/tenant", (alpha) =>
    visit("/tenant", async (beta) => {
      await Promise.all([tenant(alpha, "alpha"), tenant(beta, "beta")]);
      assert.deepEqual(await stored(alpha), ["who=alpha_cookie", "alpha_vault"]);
      assert.deepEqual(await stored(beta), ["who=beta_cookie", "beta_vault"]);
      const evidence = JSON.stringify([alpha.receipts(), alpha.apiExchanges(), beta.receipts()]);
      assert.doesNotMatch(evidence, /bearer-secret|_cookie/);

      const attempt = async (url: string) =>
        (await alpha.goto(url, { throwOnRefusal: false })).receipt.outcome;
      assert.notEqual(await attempt(`${sites.origin}/redirect-offsite`), "ok");
      assert.equal(sites.offsiteHits(), 0);
      assert.equal(await attempt("http://169.254.169.254/latest/meta-data/"), "egress_refused");
      const { leaseId, generation } = alpha.lease;
      await assert.rejects(browser.provider.end(leaseId, generation - 1, "client_ended"), /generation/i);

      await beta.goto(`${sites.origin}/challenge`);
      assert.equal((await beta.detectHandoff()).reason, "interactive_challenge");
      await beta.goto(`${sites.origin}/auth-wall`);
      assert.equal((await beta.detectHandoff()).reason, "auth_required");
      const review = beta.handoff();
      await review.pause("auth_required");
      const state = await review.exportState();
      assert.equal(state.localStorage.vault, "beta_vault");
      assert.doesNotMatch(JSON.stringify(review.events()), /beta_/);
      // The person signed in: hand back the state with their session cookie.
      const cookie = { name: "session_auth", value: "human_verified", domain: "127.0.0.1", path: "/" };
      await review.resume({ ...state, cookies: [...state.cookies, cookie] });
      assert.deepEqual(await evaluate(beta, "async () => (await fetch('/api/protected')).json()"), {
        user: "verified-human",
      });
      return "tenants apart, offsite and metadata refused, stale generation refused";
    }),
  );
};

const recording: Scenario = async ({ visit, sites }) => {
  const kept = mkdtempSync(join(tmpdir(), "belljar-rec-export-"));
  try {
    const [directory, frames] = await visit("/bench", async (session) => {
      await session.startRecording({ maxWidth: 640, maxHeight: 360, maxFrames: 12 });
      const directory = session.recordingDirectory;
      await session.goto(`${sites.origin}/screencast-motion`);
      await session.act({ op: "click", target: "#step-frame" });
      await new Promise((resolve) => setTimeout(resolve, 220));
      const { frameCount, frames } = await session.stopRecording();
      assert(frameCount >= 1 && frameCount <= 12, `${frameCount} frames`);
      assert(frames[0] && isJpeg(readFileSync(frames[0].filePath)));
      session.exportRecording(kept);
      return [directory, frameCount];
    });
    assert(directory && !existsSync(directory), "a recording outlived its session");
    assert(existsSync(join(kept, "recording.json")), "the export must outlive the session");
    return `${frames} frames, temporary files removed`;
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }
};

const signedReceipts: Scenario = async ({ visit }) => {
  const keys = generateReceiptSigningKeyPair();
  await visit("/spa", async (session) => {
    await session.act({ op: "waitFor", selector: ".catalog-card", timeoutMs: 3_000 });
    const records = (await evaluate(
      session,
      "[...document.querySelectorAll('.catalog-card')].map((card) => ({ name: card.querySelector('.item-name').textContent }))",
    )) as Array<{ name: string }>;
    assert.deepEqual(
      records.map((record) => record.name),
      CATALOG.map((item) => item.name),
    );
    const receipt = await session.issueSignedReceipt({ ...keys, records, requireClean: true });
    assert(receipt.payload.certifiedClean && verifyReceipt(receipt, keys.publicKeyPem).valid);
    const forged = structuredClone(receipt);
    if (forged.payload.records[0]) forged.payload.records[0].data = { name: "forged" };
    assert(!verifyReceipt(forged, keys.publicKeyPem).valid, "a changed receipt must not verify");
  });
  // The page answers 200 and shows an empty table, but the API behind it said 401.
  await visit("/red-control", async (session) => {
    await session.act({ op: "waitFor", text: "loaded:0", timeoutMs: 3_000 });
    const claim = { ...keys, records: [] };
    await assert.rejects(session.issueSignedReceipt({ ...claim, requireClean: true }));
    const { payload } = await session.issueSignedReceipt(claim);
    assert.equal(payload.outcome, "not_authorized");
    assert.equal(payload.certifiedClean, false);
  });
  return "clean run signed, forged receipt and hidden 401 refused";
};

const scopedTokens: Scenario = async ({ browser, sites }) => {
  const { provider } = browser;
  const deadlineMs = Date.now() + 15_000;
  const pending = await provider.acquire(
    {
      principalId: "eval-tokens",
      engineDigest: browser.engineInfo?.digest ?? "external",
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
      egressPolicy: { allowLoopbackOrigins: [sites.origin] },
      deadlineMs,
    },
    "eval-tokens",
    deadlineMs,
  );
  assert(pending.ok);
  const { lease, controlToken } = await provider.ready(pending);
  try {
    assert(!JSON.stringify(lease).includes(controlToken.token), "a lease must not carry its token");
    const open = (scope: "read" | "full", token?: string) =>
      provider.openControl(structuredClone(lease), scope, token ? { token } : undefined);
    const observer = (ttlMs: number) => {
      const issued = provider.issueControlToken?.(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
        ttlMs,
      });
      assert(issued);
      return issued;
    };
    await assert.rejects(open("read"), refused("missing_control_token"));
    const owner = await open("full", controlToken.token);
    assert.equal((await owner.navigate(`${sites.origin}/bench`)).receipt.outcome, "ok");
    await assert.rejects(open("full", controlToken.token), refused("owner_already_attached"));
    const watching = observer(15_000);
    const reader = await open("read", watching.token);
    assert.equal(await reader.queryText("h1"), "Bench Interactive Surface");
    await assert.rejects(reader.navigate(`${sites.origin}/spa`), refused("observer_mutation_forbidden"));
    await assert.rejects(open("read", observer(-5).token), refused("token_expired"));
    assert(provider.revokeControlToken?.(lease.leaseId, watching.tokenId));
    await assert.rejects(open("read", watching.token), refused("token_revoked"));
  } finally {
    await provider.end(lease.leaseId, lease.generation, "completed");
  }
  return "missing, second-owner, observer-write, expired and revoked tokens refused";
};

const cdpBridge: Scenario = async ({ browser, visit, sites }) => {
  const owner = await visit(
    "/bench",
    async (session) => {
      const bridge = await session.openCdpEndpoint({ role: "owner" });
      const version = `${bridge.httpUrl}/json/version`;
      assert.equal((await fetch(version)).status, 401);
      assert.equal((await fetch(version, bearer("wrong"))).status, 401);
      const discovery = JSON.stringify(await (await fetch(version, bearer(bridge.token))).json());
      assert(discovery.includes(bridge.wsUrl) && !discovery.includes(bridge.token));
      await assert.rejects(openCdp(bridge.wsUrl), "no token, no socket");
      const cdp = await openCdp(bridge.wsUrl, bridge.token);
      await assert.rejects(openCdp(bridge.wsUrl, bridge.token), "one owner at a time");

      const heading = { expression: "document.querySelector('h1').textContent", returnByValue: true };
      const { result } = (await cdp.send("Runtime.evaluate", heading)) as { result: { value: string } };
      assert.equal(result.value, "Bench Interactive Surface");
      await assert.rejects(cdp.send("Runtime.enable"), /-32003/);
      await assert.rejects(cdp.send("Browser.close"), /-32003/);
      await assert.rejects(cdp.send("Page.navigate", { url: "file:///etc/passwd" }), /-32003/);

      // A download path outside the session is replaced by the session's own directory.
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/etc" });
      const arriving = session.waitForDownload(8_000);
      const report = JSON.stringify(`${sites.origin}/files/quarterly-report.csv`);
      await cdp.send("Runtime.evaluate", { expression: `location.href = ${report}` });
      assert.equal(dirname((await arriving).filePath), session.downloadDirectory);

      const watching = await session.openCdpEndpoint({ role: "observer" });
      const observer = await openCdp(watching.wsUrl, watching.token);
      await observer.send("DOM.getDocument");
      for (const method of [
        "Page.navigate",
        "Input.dispatchMouseEvent",
        "Runtime.evaluate",
        "Network.setCookie",
      ]) {
        await assert.rejects(observer.send(method, { url: sites.origin }), /-32003/, method);
      }
      assert(browser.provider.revokeControlToken?.(session.lease.leaseId, watching.tokenId));
      assert.equal(await observer.closed, 4001);
      return cdp;
    },
    { enableDownloads: true },
  );
  assert.equal(await owner.closed, 4001, "the owner's socket must end with its session");
  return "quiet CDP only, one owner, observer read-only, sockets end with the grant";
};

const encryptedProfiles: Scenario = async ({ browser, visit, sites }) => {
  const store = new EncryptedProfileStore({ keyId: "eval", masterKey: generateProfileMasterKey() });
  const principalId = "tenant-profile-alpha";
  const profile = { store, profileId: "crm", allowedOrigins: [sites.origin] };
  await visit(
    "/tenant",
    async (session) => {
      await evaluate(
        session,
        `() => { document.cookie = "session_auth=human_verified; path=/"; localStorage.setItem("vault", "secret_42"); }`,
      );
      const save = (expectedVersion: number) => session.saveProfile(store, { ...profile, expectedVersion });
      assert.equal((await save(0)).version, 1);
      assert.equal((await save(1)).version, 2);
      await assert.rejects(save(1), { name: "ProfileVersionConflictError" });
    },
    { principalId },
  );
  const record = store.getEncryptedRecord(principalId, profile.profileId);
  assert(record);
  assert.doesNotMatch(JSON.stringify(record), /human_verified|secret_42/);
  assert.throws(() => store.decryptRecord({ ...record, version: 99 }, { principalId, ...profile }), {
    name: "ProfileAuthError",
  });
  const intruder = browser.open({
    principalId: "tenant-profile-beta",
    allow: [sites.origin],
    profile: { ...profile, required: true },
  });
  await assert.rejects(intruder, /not found for principal/);

  return visit(
    "/tenant",
    async (session) => {
      assert.equal(await evaluate(session, "localStorage.vault"), "secret_42");
      assert.deepEqual(await evaluate(session, "async () => (await fetch('/api/protected')).json()"), {
        user: "verified-human",
      });
      const live = await session.openLiveView({ maxWidth: 640, maxHeight: 360 });
      const status = async (init?: RequestInit) => (await fetch(live.streamUrl, init)).status;
      assert.equal(await status(), 401);
      assert.equal(await status({ ...bearer(live.token), method: "POST" }), 405);
      const cdp = await session.openCdpEndpoint({ role: "owner" });
      assert.equal(await status(bearer(cdp.token)), 401);
      await cdp.close();
      await assert.rejects(browser.provider.openControl(session.lease, "read", { token: live.token }));

      const { frame, reader } = await firstFrame(live.streamUrl, live.token);
      assert(isJpeg(frame));
      assert(live.revokeToken(live.tokenId));
      assert(await streamEnds(reader), "a revoked viewer kept its stream");
      assert.equal(await status(bearer(live.token)), 401);
      return "profile restored for its owner only; revoked viewer cut off";
    },
    { principalId, profile },
  );
};

const visibleHandoff: Scenario = async ({ visit, sites }) => {
  const store = new EncryptedProfileStore({ keyId: "eval", masterKey: generateProfileMasterKey() });
  const principalId = "tenant-handoff";
  const profileId = "vault";
  await visit(
    "/handoff-login?access_token=top_secret_qs#secret-fragment",
    async (session) => {
      assert.equal((await session.detectHandoff()).reason, "auth_required");
      const review = await session.openHandoffEndpoint({
        reason: "auth_required",
        profileStore: store,
        profileId,
        allowedOrigins: [sites.origin],
      });
      const auth = bearer(review.token);
      const routes = [
        ["GET", review.url],
        ["GET", review.statusUrl],
        ["GET", review.frameUrl],
        ["POST", review.inputUrl],
        ["POST", review.resumeUrl],
        ["POST", review.cancelUrl],
      ] as const;
      for (const [method, url] of routes) assert.equal((await fetch(url, { method })).status, 401, url);

      const status = await (await fetch(review.statusUrl, auth)).text();
      assert.match(status, /"paused"/);
      assert.doesNotMatch(status, /top_secret_qs|secret-fragment/);
      const page = await (await fetch(review.url, auth)).text();
      assert(page.includes("Resume") && page.includes("Cancel") && !page.includes(review.token));
      assert(isJpeg(Buffer.from(await (await fetch(review.frameUrl, auth)).arrayBuffer())));
      assert.equal((await post(review.inputUrl, review.token, null)).status, 400);

      // Sign in the way a person does: by clicking and typing in the view.
      const { nodes } = await session.snapshot({ readOnly: true });
      const press = async (matches: (node: SnapshotNode) => boolean) => {
        const { rect } = find({ nodes }, matches);
        assert(rect);
        const at = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        assert.equal((await post(review.inputUrl, review.token, { type: "click", ...at })).status, 200);
      };
      await press((n) => n.placeholder === "Operator email");
      await post(review.inputUrl, review.token, { type: "type", text: LOGIN.email });
      await press((n) => n.placeholder === "Password");
      await post(review.inputUrl, review.token, { type: "type", text: LOGIN.password });
      await press((n) => n.name === "Sign In");
      const during = await session.run([{ op: "waitFor", text: "Authenticated Vault" }]);
      assert.equal(during.evidence?.reason, "controller_busy");
      const deadline = Date.now() + 4_000;
      while (!(await session.snapshot({ readOnly: true, diff: false })).tree.includes("authenticated:")) {
        assert(Date.now() < deadline, "the person's sign-in never reached the page");
      }

      const { reader } = await firstFrame(review.streamUrl, review.token);
      assert.equal((await post(review.resumeUrl, review.token, {})).status, 200);
      assert.equal((await review.waitForResolution()).profileSaved, true);
      assert(await streamEnds(reader), "the viewer outlived the review");
      for (const [method, url] of routes)
        assert.equal((await fetch(url, { method, ...auth })).status, 401, url);
      const saved = JSON.stringify(store.getEncryptedRecord(principalId, profileId));
      assert(!saved.includes(SESSION_COOKIE) && !saved.includes(WORKSPACE_KEY));
    },
    { principalId },
  );
  await visit(
    "/handoff-login",
    async (session) => {
      assert.equal(await text(session, "#workspace-key"), WORKSPACE_KEY);
      assert.deepEqual(await evaluate(session, "async () => (await fetch('/api/handoff-vault')).json()"), {
        vault: "unlocked",
      });
    },
    { principalId, profile: { store, profileId, allowedOrigins: [sites.origin] } },
  );
  return "a person signed in through the view; the next session starts signed in";
};

const rerenderReceipts: Scenario = ({ visit }) =>
  visit("/rerender-reliability", async (session) => {
    let page = await session.snapshot();
    const click = (name: string, role = "button") =>
      session.act({ op: "click", target: find(page, named(role, name)).ref, snapshotId: page.snapshotId });
    const first = page;

    // The required field is empty, so the browser blocks the submit and nothing may be claimed.
    const blocked = await click("Save Profile");
    assert.equal(blocked.effect, "suspected_noop");
    assert.equal(blocked.evidence.domMutated, false);
    const email = find(page, (n) => n.role === "textbox").ref;
    const filled = await session.act({ op: "fill", target: email, value: "user@example.test" });
    assert.equal(filled.evidence.valueReadback, "user@example.test");
    assert.equal((await click("Accept Terms", "checkbox")).evidence.checkedFlipped, true);

    assert.equal((await click("Force Re-render")).effect, "confirmed");
    const saved = await click("Save Profile");
    assert.equal(saved.effect, "confirmed");
    assert.equal(saved.rerenderSurvived, true);
    assert.equal(await text(session, "#profile-status"), "saved:user@example.test:agree=true:gen=2");

    page = await session.snapshot({ diff: false });
    const target = find(first, named("button", "Save Profile")).ref;
    const stale = await session.act({ op: "click", target, snapshotId: first.snapshotId });
    assert.equal(stale.evidence.reason, "stale_snapshot");
    await click("Spawn Duplicate Button");
    assert.equal((await click("Save Profile")).evidence.reason, "ambiguous_ref");
    page = await session.snapshot({ diff: false });
    await click("Remove Save Button");
    assert.equal((await click("Save Profile")).evidence.reason, "node_detached");
    return "refs survive a re-render; stale, ambiguous and removed targets refused";
  });

const diffAndOcclusion: Scenario = ({ visit }) =>
  visit("/diff-and-overlay", async (session) => {
    const full = await session.snapshot();
    const click = (name: string) =>
      session.act({
        op: "click",
        target: find(full, named("button", name)).ref,
        snapshotId: full.snapshotId,
      });
    assert.equal((await click("Upgrade Plan")).evidence.reason, "target_occluded");
    assert.equal(await text(session, "#upgrade-status"), "idle");
    assert.equal((await click("Accept Cookies")).effect, "confirmed");
    assert.equal((await click("Upgrade Plan")).effect, "confirmed");
    assert.equal(await text(session, "#upgrade-status"), "upgraded:1");

    const diff = await session.snapshot({ diff: true });
    assert.equal(diff.diffMode, "diff");
    assert.match(diff.tree, /Pro \(\$79\/mo\)/);
    const saved = 1 - diff.estimatedTokens / full.estimatedTokens;
    assert(saved >= 0.6, `the diff saved only ${saved}`);
    const reset = await session.snapshot({ resetDiff: true });
    assert.equal(reset.diffMode, "full");
    const query = await session.snapshot({ query: "Upgrade Plan", diff: false });
    assert(query.tree.includes("Pricing Controls") && !query.tree.includes("worker-node-25"));
    assert(query.estimatedTokens < reset.estimatedTokens * 0.4);
    return `covered target refused; diff ${Math.round(saved * 100)}% smaller than the full page`;
  });

const webMcpAndYield: Scenario = ({ visit }) =>
  visit("/webmcp-and-handoff", async (session) => {
    await session.act({ op: "waitFor", text: "loaded:checkout-api:healthy", timeoutMs: 3_000 });
    const tool = (await session.snapshot()).webMcpTools.find((t) => t.name === "create_deployment");
    assert.equal(tool?.source, "declarative_form");
    assert.deepEqual(tool.inputSchema.required, ["service", "replicas"]);
    assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), [
      "service",
      "replicas",
      "region",
      "canary",
    ]);
    const exported = (await session.exportApiSpec()).toWebMcpTools?.() ?? [];
    assert(exported.some((t) => t.action?.includes("/api/deployments/{deploymentId}") && t.readOnlyHint));

    const click = { op: "click", target: "#handoff-target-btn" } as const;
    const move = { type: "move", x: 120, y: 120 };
    const reasonOf = async (options = {}) => (await session.act(click, options)).evidence.reason;
    await session.act({ op: "click", target: "#handoff-arm-btn" });
    const live = await session.openLiveView({ mode: "interactive" });
    try {
      // While the agent acts, the person waits; once the person has touched the page, the agent waits.
      const acting = session.act({ ...click, timeoutMs: 120 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal((await post(live.inputUrl, live.token, move)).status, 409);
      assert.equal((await acting).evidence.reason, "target_disabled");
      assert.equal((await post(live.inputUrl, live.token, move)).status, 200);
      assert.equal(await reasonOf(), "controller_busy");
    } finally {
      await live.close();
    }
    assert.equal(await reasonOf(), "controller_busy", "closing the view must not hand control back");
    await assert.rejects(session.handoff().resume(), refused("controller_busy"));
    await session.handoff().resume(undefined, { reviewed: true });
    assert.equal(await reasonOf({ expectedHumanInteractionSeq: 0 }), "human_activity_yield");
    assert.equal(session.humanInteractionSeq, 1);
    assert.equal((await session.act(click)).effect, "confirmed");
    assert.equal(await text(session, "#handoff-click-count"), "1");
    return "page tools found; agent and person never act at once";
  });

export const SCENARIOS: ReadonlyArray<[name: string, run: Scenario]> = [
  ["Nested Shadow DOM & Web Components", shadowDom],
  ["Nested iframe read & click", nestedIframe],
  ["Virtualized infinite scroll collection", virtualScroll],
  ["Controlled form, hydration race & redacted capture", reactForm],
  ["API export, then plain HTTP calls", apiExport],
  ["Download capture & cleanup", downloads],
  ["Tenant isolation, egress policy & generation fencing", tenantIsolation],
  ["Headless recording & cleanup", recording],
  ["Signed receipts & hidden 401", signedReceipts],
  ["Scoped control tokens", scopedTokens],
  ["Authenticated CDP bridge", cdpBridge],
  ["Encrypted profiles & live view separation", encryptedProfiles],
  ["Visible human handoff & profile resume", visibleHandoff],
  ["Re-render survival & evidence-backed receipts", rerenderReceipts],
  ["Diff perception & overlay occlusion", diffAndOcclusion],
  ["Page tool discovery & human-activity yield", webMcpAndYield],
];
