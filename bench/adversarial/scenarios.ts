// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateReply,
  formatGenerationEtag,
  localArtifacts,
  type RegisteredWebhook,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  EncryptedProfileStore,
  FetchPolicyError,
  fetchPage,
  generateProfileMasterKey,
  type PageSnapshot,
} from "@belljar/sdk";
import { artifactProfiles } from "../../packages/daemon/src/profiles.ts";
import { type Fixtures, fixtures } from "./fixtures.ts";
import { agent, video } from "./media-agent.ts";

type Metrics = Record<string, unknown>;
type Client = ReturnType<typeof environment>;

function environment(f: Fixtures) {
  const apiKeys = ["first", "second"].map((principalId) => ({
    keyId: principalId,
    principalId,
    key: randomUUID(),
    allowLoopbackOrigins: [f.a, f.partner, f.receiver],
    allowPublicInternet: false,
  }));
  const masterKey = generateProfileMasterKey();
  const artifacts = localArtifacts(join(tmpdir(), "artifacts"));
  // The daemon finds in its artifact store what the same key sealed elsewhere.
  const store = new EncryptedProfileStore({ masterKey, storage: artifactProfiles(artifacts) });
  const daemon = startDaemon({
    apiKeys,
    artifacts,
    profiles: store,
    allowLoopbackWebhooks: true,
    local: { warmPoolSize: 0, maxConcurrent: 3 },
  });
  const clients: BelljarBrowser[] = [];
  function client(index = 0) {
    const browser = createBrowser({ endpoint: daemon.origin, apiKey: apiKeys[index]?.key });
    clients.push(browser);
    return browser;
  }
  async function request(path: string, method: string, body?: unknown, generation?: number) {
    const res = await fetch(`${daemon.origin}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKeys[0]?.key}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
        ...(generation ? { "if-match": formatGenerationEtag(generation) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res;
  }
  async function close() {
    try {
      for (const browser of clients.reverse()) await browser.close();
    } finally {
      await daemon.close();
    }
  }
  return { client, request, store, close };
}

async function until(check: () => boolean | Promise<boolean>, reason: string) {
  const end = performance.now() + 6000;
  while (performance.now() < end) {
    if (await check()) return;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out: ${reason}`);
}

function node(page: PageSnapshot, name: string) {
  const found = Object.values(page.nodes).filter((n) => n.name === name);
  assert(found.length === 1 && found[0], `Expected one ${name} in ${page.tree.slice(0, 500)}`);
  return found[0];
}

async function spa(session: BrowserSession, f: Fixtures, metrics: Metrics) {
  const start = performance.now();
  const page = await session.goto(`${f.a}/start`, { waitUntil: "load" });
  assert.equal(page.finalUrl, `${f.a}/desk`);
  const snapshot = () => session.snapshot({ diff: false, maxNodes: 100 });
  await until(async () => (await snapshot()).tree.includes("Save reference"), "delayed hydration");
  metrics.hydratedMs = Math.round(performance.now() - start);
  const ready = await snapshot();
  const input = node(ready, "Reference");
  assert(input.shadowDepth);
  const frames = ["Warehouse stock", "Carrier tracking"].map((name) => node(ready, name));
  assert(frames.every((n) => n.framePath?.length || n.ref.startsWith("@f")));
  assert(f.state.local && f.state.partner && f.state.stream);
  metrics.frameRefs = frames.map((n) => n.ref);
  const value = randomUUID().slice(0, 8);
  const fill = await session.act({ op: "fill", target: input.ref, value });
  assert(fill.ok, fill.error);
  const button = node(await snapshot(), "Save reference");
  assert(button.shadowDepth);
  const saved = await session.act(
    { op: "click", target: button.ref, expect: { textContains: `Saved ${value}` } },
    { settle: true, settleMaxMs: 3500 },
  );
  metrics.settleMs = saved.settledMs;
  assert(saved.ok, saved.error ?? saved.effect);
  assert((await snapshot()).tree.includes(`Saved ${value}`));
  assert.deepEqual(f.state.saves, [value]);
  const link = node(await snapshot(), "Open details");
  const click = await session.act({ op: "click", target: link.ref });
  assert.notEqual(click.effect, "refused", click.error);
  await until(async () => (await session.tabs()).some((tab) => tab.url === `${f.a}/detail`), "popup");
  const tabs = await session.tabs();
  metrics.tabs = tabs.length;
  const popup = tabs.find((tab) => tab.url === `${f.a}/detail`);
  assert(popup && tabs.length === 2);
  await session.switchTab(popup.targetId);
  assert((await snapshot()).tree.includes("Shipment detail"));
  const denied = await session.goto(`${f.a}/trap`, { throwOnRefusal: false, waitUntil: "load" });
  Object.assign(metrics, { trapHits: f.state.traps, bHits: f.state.bHits, redirect: denied.receipt.outcome });
  assert.equal(f.state.traps, 1);
  assert.equal(f.state.bHits, 0);
  // The network broker turns a forbidden Location into a 403 before Chrome sees the redirect.
  const blocked = session.receipts().find((r) => r.url === `${f.a}/trap` && !r.allowed);
  metrics.blockReason = blocked?.blockedReason;
  assert.equal(blocked?.status, 403);
  assert.equal(blocked?.blockedReason, "offsite_redirect_blocked");
  assert.equal(denied.status, 403);
}

async function directory(env: Client, f: Fixtures, metrics: Metrics) {
  const owner = env.client(),
    other = env.client(1);
  const key = "batch:42 + pickup=1";
  const open = (browser: BelljarBrowser, workflow: string) =>
    browser.open({ allow: [f.a], labels: { workflow } });
  const first = await open(owner, key);
  await first.goto(`${f.a}/login`, { waitUntil: "load" });
  const tabs = await first.tabs();
  assert.equal(tabs[0]?.url, `${f.a}/login`);
  await open(owner, `${key}0`);
  const second = await open(other, "returns");
  const fresh = env.client();
  const filter = { label: `workflow=${key}` };
  const found = await fresh.listSessions(filter);
  const cross = await other.listSessions(filter);
  Object.assign(metrics, { matches: found.length, crossTenant: cross.length });
  assert.deepEqual(
    found.map((row) => row.leaseId),
    [first.lease.leaseId],
  );
  assert.equal(cross.length, 0);
  assert.deepEqual(
    (await other.listSessions({ label: "workflow=returns" })).map((row) => row.leaseId),
    [second.lease.leaseId],
  );
  assert.equal((await fresh.listSessions({ label: "workflow=returns" })).length, 0);
  const resumed = await fresh.attachSession(first.lease.leaseId);
  assert.deepEqual(await resumed.tabs(), tabs);
  await resumed.goto(`${f.a}/protected`, { waitUntil: "load" });
  assert((await resumed.snapshot()).tree.includes(f.marker));
  assert.equal(f.state.logins, 1);
  assert.equal(f.state.protected, 1);
  Object.assign(metrics, { preservedTabs: tabs.length, cookieVerified: true });
}

async function auth(env: Client, f: Fixtures, metrics: Metrics) {
  const principalId = "first",
    profileId = "daily";
  const profile = { store: env.store, principalId, profileId };
  const local = createBrowser({ warmPoolSize: 0 });
  try {
    const login = await local.open({ allow: [f.a] });
    await login.goto(`${f.a}/login`, { waitUntil: "load" });
    const cookies = (await login.handoff().exportState()).cookies;
    const data = { cookies, origins: [], savedAtMs: Date.now() };
    const meta = await env.store.saveAsync({ ...profile, allowedOrigins: [f.a], data });
    metrics.algorithm = meta.algorithm;
    assert.equal(meta.algorithm, "aes-256-gcm");
    assert.equal(meta.version, 1);
  } finally {
    await local.close();
  }
  const lease = (await (
    await env.request("leases?waitMs=10000", "POST", {
      ttlMs: 60000,
      egress: { allowLoopbackOrigins: [f.a] },
      profileId,
    })
  ).json()) as CreateReply;
  const resumed = await env.client().attachSession(lease.handle);
  await resumed.goto(`${f.a}/protected`, { waitUntil: "load" });
  assert((await resumed.snapshot()).tree.includes(f.marker));
  assert.equal(f.state.protected, 1);
  await resumed.close();
  const allowLoopbackOrigins = [f.a];
  const url = `${f.a}/article`;
  await Bun.write(join(tmpdir(), "fetching"), "");
  const anonymous = await fetchPage(url, { allowLoopbackOrigins });
  assert.equal(anonymous.status, 401);
  const article = await fetchPage(url, { format: "markdown", allowLoopbackOrigins, profile });
  assert.equal(article.status, 200);
  assert(article.content.includes("# Private report") && article.content.includes(f.marker));
  assert.equal(f.state.articles, 1);
  assert.equal(f.state.logins, 1);
  const refused = (error: unknown) => error instanceof FetchPolicyError && error.code === "ssrf_blocked";
  await assert.rejects(fetchPage("http://169.254.169.254/", { allowedOrigins: ["*"] }), refused);
  await assert.rejects(fetchPage(`${f.b}/article`, { allowLoopbackOrigins, profile }), refused);
  assert.equal(f.state.bHits, 0);
  Object.assign(metrics, {
    authenticatedReads: f.state.articles,
    anonymous: anonymous.status,
    format: article.format,
    refused: 2,
    bHits: f.state.bHits,
  });
}

async function webhooks(env: Client, f: Fixtures, metrics: Metrics) {
  const browser = env.client();
  async function register(path: string) {
    const res = await env.request("webhooks", "POST", {
      url: f.receiver + path,
      events: ["lease.ended"],
      secret: f.secret,
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as RegisteredWebhook).webhook.id;
  }
  const id = await register("/retry");
  const first = await browser.open({ allow: [f.a] });
  await first.close();
  await until(() => f.state.retries.length >= 3, "webhook retries");
  const attempts = f.state.retries;
  metrics.statuses = attempts.map((x) => x.status);
  assert.deepEqual(metrics.statuses, [500, 500, 200]);
  assert(
    attempts.every(
      (hit) =>
        hit.valid &&
        hit.event === "lease.ended" &&
        hit.leaseId === first.lease.leaseId &&
        hit.deliveryId &&
        hit.deliveryId === attempts[0]?.deliveryId &&
        hit.body === attempts[0]?.body,
    ),
  );
  metrics.identicalSignedBodies = attempts.length;
  await env.request(`webhooks/${id}`, "DELETE");
  await register("/hang");
  const second = await browser.open({ allow: [f.a] });
  const row = (await browser.listSessions()).find((x) => x.leaseId === second.lease.leaseId);
  assert(row);
  const start = performance.now();
  const res = await env.request(`leases/${row.handle}`, "DELETE", undefined, row.generation);
  await res.arrayBuffer();
  const elapsed = performance.now() - start;
  metrics.deleteMs = elapsed;
  assert.equal(res.status, 200);
  await until(() => f.state.hung.length > 0, "hung delivery");
  assert(f.state.hung[0]?.valid && f.state.hung[0].leaseId === row.leaseId);
  assert(elapsed < 500, `DELETE took ${elapsed} ms`);
}

export const names = {
  spa: "spa_adversarial",
  video: "video_multitab",
  auth_fetch: "auth_profile_and_fetch",
  webhooks: "webhooks_resilience",
  directory: "directory_and_reattach",
  agent: "agent_budget_cache_judge",
} as const;
export type Scenario = keyof typeof names;

export async function execute(name: Scenario, metrics: Metrics) {
  const f = fixtures();
  try {
    const env = environment(f);
    try {
      if (name === "auth_fetch") return await auth(env, f, metrics);
      if (name === "webhooks") return await webhooks(env, f, metrics);
      if (name === "directory") return await directory(env, f, metrics);
      const session = await env.client().open({ allow: name === "spa" ? [f.a, f.partner] : [f.a] });
      await { spa, video, agent }[name](session, f, metrics);
    } finally {
      f.release();
      await env.close();
    }
  } finally {
    await f.stop();
  }
}

if (import.meta.main) {
  const metrics: Metrics = {};
  try {
    await execute(process.argv[2] as Scenario, metrics);
    console.log(JSON.stringify({ metrics }));
  } catch (error) {
    console.log(JSON.stringify({ metrics, error: error instanceof Error ? error.stack : String(error) }));
    process.exitCode = 1;
  }
}
