// SPDX-License-Identifier: Apache-2.0
// Router in front of two daemons: docs/DEPLOYMENT.md "Single router". Routed tenants never reach loopback, so pages are public.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import * as B from "@belljar/sdk";
import { eq, fleet, has, http, type Json, job, KEY, ok, runJobs, throws, until } from "./lib.ts";

const site = "https://example.com";
const connect = (url: string, key = KEY) => B.createBrowser({ endpoint: url, apiKey: key });
job("fleet: sessions work through the router and survive its restart", async ({ tmp }) => {
  await using f = await fleet(
    tmp,
    2,
    ["--artifact-store-dir", join(tmp, "art")],
    ["--artifact-store-dir", join(tmp, "art")],
  );
  await using b = connect(f.url);
  const s = await b.open({ allow: [site], labels: { a: "1" } });
  await s.goto(`${site}/`);
  has((await s.snapshot()).tree, "Example Domain");
  const rec = s.startTraceRecording({ traceId: "t1" });
  await s.goto(`${site}/`);
  const { publicKeyPem } = await rec.stop();
  await f.restart("SIGKILL");
  has((await s.snapshot({ diff: false })).tree, "Example Domain");
  eq((await s.act({ op: "press", key: "Tab" })).ok, true, "acts after restart");
  eq((await b.listSessions({ labels: { a: "1" } })).length, 1, "directory");
  const id = s.lease.leaseId;
  await s.uploadFile("a.txt", new TextEncoder().encode("hi"));
  eq((await b.listLeaseUploads(id)).length, 1, "upload");
  await s.close();
  const t = await b.downloadLeaseTrace(id, "t1", undefined, { publicKeyPem });
  eq(t.keyPinned, true, "trace after close");
});
job(
  "fleet: tenants cannot see or use each other's sessions, loopback stays closed",
  async ({ tmp, origin }) => {
    await using f = await fleet(tmp, 1);
    await using a = connect(f.url);
    await using b = connect(f.url, `${KEY}b`);
    const s = await a.open({ allow: [site] });
    eq((await b.listSessions()).length, 0, "b sees none");
    await throws(() => b.attachSession(s.lease.leaseId), /not_found|404/, "b cannot attach");
    const h = (await a.listSessions())[0]!.handle;
    ok(
      [401, 403, 404].includes(
        (await http(`${f.url}/v1/leases/${encodeURIComponent(h)}`, "GET", { key: `${KEY}b` })).status,
      ),
      "b cannot read status",
    );
    ok(
      (await http(`${f.url}/v1/leases/${encodeURIComponent(h)}x`, "GET", { key: KEY })).status === 404,
      "tampered handle",
    );
    await throws(() => a.open({ allow: [origin] }), /loopback|forbidden/i, "loopback refused");
    await s.close();
  },
);
job(
  "fleet: ten creates with one key make one browser; load spreads over nodes; a full fleet refuses",
  async ({ tmp }) => {
    await using f = await fleet(tmp, 2, [], ["--max-concurrent", "1"]);
    const make = (k: string) =>
      http(`${f.url}/v1/leases?waitMs=1000`, "POST", {
        key: KEY,
        headers: { "idempotency-key": k },
        body: { ttlMs: 60_000 },
      });
    const r = await Promise.all(Array.from({ length: 10 }, () => make("one")));
    ok(
      r.every((x) => x.status === 201 || x.status === 202),
      `statuses ${r.map((x) => x.status)}`,
    );
    eq(new Set(r.map((x) => x.json.acquired.leaseId)).size, 1, "one lease");
    const two = await make("two");
    ok(two.status < 300, `second node ${two.status} ${two.text.slice(0, 160)}`);
    const three = await make("three");
    eq([three.status, three.json.error.code], [429, "capacity_refused"], "full");
    ok(three.headers.get("retry-after"), "retry-after");
    const m = await http(`${f.url}/metrics`);
    has(m.text, 'belljar_router_lease_creates_total{outcome="accepted"} 2');
  },
);
job("fleet: intent quotas and ready states", async ({ tmp }) => {
  await using f = await fleet(tmp, 1, ["--max-intents-per-tenant", "2"]);
  const make = () =>
    http(`${f.url}/v1/leases`, "POST", {
      key: KEY,
      headers: { "idempotency-key": randomUUID() },
      body: { ttlMs: 60_000 },
    });
  await make();
  await make();
  const r = await make();
  eq([r.status, r.json.error.code], [429, "operation_busy"], "quota");
  eq((await http(`${f.url}/livez`)).status, 200, "livez");
  eq((await http(`${f.url}/v1/health`)).json.state, "accepting", "health");
  eq(
    (await http(`${f.url}/v1/admin/drain`, "POST", { key: "admin-token-0123456789" })).status < 300,
    true,
    "drain",
  );
  eq((await http(`${f.url}/readyz`)).status, 503, "draining");
  const c = await make();
  eq(c.status, 429, "no creates while draining");
});
job("fleet: a dead node's sessions are lost, the other node keeps serving", async ({ tmp }) => {
  await using f = await fleet(tmp, 2, [], ["--max-concurrent", "1"]);
  const b = connect(f.url);
  const [s1, s2] = await Promise.all([
    b.open({ allow: [site], waitMs: 5000 }),
    b.open({ allow: [site], waitMs: 5000 }),
  ]);
  await f.nodes[0]!.stop("SIGKILL");
  const r = await Promise.allSettled([s1.goto(`${site}/`), s2.goto(`${site}/`)]);
  eq(
    r.filter((x) => x.status === "fulfilled").length,
    1,
    `one survives ${JSON.stringify(r.map((x: Json) => String(x.reason ?? "ok")))}`,
  );
  // Nobody can say what became of the browser over there, so closing must not claim that it is gone.
  const left: Json = await b.close().catch((error: Json) => error);
  const dead = r[0]?.status === "rejected" ? s1 : s2;
  eq(
    [left?.code, left?.leaseIds],
    ["sessions_left_open", [dead.lease.leaseId]],
    "only the dead node's is left",
  );
});
job("fleet: fetch goes through a daemon", async ({ tmp }) => {
  await using f = await fleet(tmp, 2);
  await using b = connect(f.url);
  const r: Json = await b.fetch(`${site}/`, { allowedOrigins: [site] } as Json);
  has(r.content, "documentation examples");
  await throws(
    () => b.fetch("http://10.0.0.1/", { allowPublicInternet: true } as Json),
    /ssrf|forbidden/i,
    "private",
  );
});
job("fleet: secrets and CDP through the router", async ({ tmp }) => {
  await using f = await fleet(tmp, 1);
  await using b = connect(f.url);
  const s = await b.open({ allow: [site] });
  await s.goto(`${site}/`);
  await s.registerSecret("k", "fleet-secret-value", { allowedOrigins: [site] });
  eq((await s.listSecrets()).length, 1, "secret");
  const { wsEndpoint, headers, release } = await s.attach({ compatibility: "playwright" });
  const ws = new WebSocket(wsEndpoint, { headers } as Json);
  await new Promise((r, j) => {
    ws.onopen = r as Json;
    ws.onerror = j as Json;
  });
  const got = new Promise<Json>((r) => {
    ws.onmessage = (m) => {
      const said = JSON.parse(String(m.data));
      if (said.id === 1) r(said);
    };
  });
  ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: `${site}/driven` } }));
  ok((await got).result, "cdp reply");
  ws.close();
  has((await release()).url, "/driven", "release shows the page as the driver left it");
  await s.goto(`${site}/`);
  const v = await s.openLiveView();
  eq(
    (await fetch(v.frameUrl, { headers: { authorization: `Bearer ${v.token}` } })).status,
    200,
    "live frame",
  );
  await s.close();
});
job("fleet: node secrets on argv are refused and plaintext nodes need an opt-in", async ({ tmp }) => {
  const { belljar } = await import("./lib.ts");
  const a = await belljar(["router", "--api-keys", "t:k:v"], { ms: 8000 });
  ok(a.code !== 0 && /argv|--api-keys-file/.test(a.err + a.out), `argv secret ${a.err}`);
  const b = await belljar(
    ["router", "--port", "0", "--nodes", "a=http://10.0.0.5:8790", "--intents-db", join(tmp, "i.sqlite")],
    {
      ms: 8000,
      env: { BELLJAR_FLEET_ROUTE_SECRET: "x".repeat(40), BELLJAR_FLEET_API_KEYS: "t:k:v0123456789" },
    },
  );
  ok(b.code !== 0 && /plaintext|insecure/i.test(b.err + b.out), `plaintext ${b.err}`);
  void until;
});
if (import.meta.main) await runJobs();
