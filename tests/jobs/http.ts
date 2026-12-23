// SPDX-License-Identifier: Apache-2.0
// Raw HTTP, as docs/ARCHITECTURE.md and docs/DEPLOYMENT.md describe it.
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  daemon,
  eq,
  fleet,
  has,
  hasNot,
  http,
  type Json,
  job,
  KEY,
  keyFile,
  ok,
  runJobs,
  sendMuch,
  sleep,
  startSite,
  until,
} from "./lib.ts";

/** Create, wait for ready, attach. */
async function lease(url: string, origin: string, body: Json = {}) {
  const c = await http(`${url}/v1/leases?waitMs=1000`, "POST", {
    key: KEY,
    headers: { "idempotency-key": randomUUID() },
    body: {
      ttlMs: 60_000,
      egress: origin.startsWith("https") ? { allowedOrigins: [origin] } : { allowLoopbackOrigins: [origin] },
      ...body,
    },
  });
  ok(c.status === 201 || c.status === 202, `create ${c.status} ${c.text.slice(0, 200)}`);
  const id = c.json.handle;
  const st = await until(
    async () => {
      const r = await http(`${url}/v1/leases/${id}?waitMs=2000&include=owner`, "GET", { key: KEY });
      return r.json?.ready && r.json.owner ? r.json : undefined;
    },
    "ready",
    20_000,
  );
  const g = `"g${st.owner.generation}"`;
  const a = await http(`${url}/v1/leases/${id}/control`, "POST", {
    key: st.owner.token,
    headers: { "if-match": g },
    body: { op: "attach", capability: "full" },
  });
  ok(a.status < 300, `attach ${a.status} ${a.text.slice(0, 200)}`);
  const token = a.json.grant.token;
  const etag = `"g${a.json.grant.generation}"`;
  return {
    id,
    owner: st.owner,
    token,
    etag,
    base: `${url}/v1/leases/${id}`,
    op: (op: string, args: Json = {}, h: Json = {}) =>
      http(`${url}/v1/leases/${id}/ops`, "POST", {
        key: token,
        headers: {
          "if-match": etag,
          "idempotency-key": randomUUID(),
          "x-belljar-catalog-version": "1.1",
          ...h,
        },
        body: { op, args },
      }),
    end: () => http(`${url}/v1/leases/${id}`, "DELETE", { key: KEY, headers: { "if-match": etag } }),
  };
}
job("http: health, readiness, metrics, capacity, drain", async ({ tmp }) => {
  await using d = await daemon(tmp, [
    "--admin-token-file",
    keyFile(tmp, "admin.key", "admin-token-0123456789"),
    "--capacity-key-file",
    keyFile(tmp, "cap.key", "cap-key-0123456789"),
  ]);
  eq((await http(`${d.url}/livez`)).status, 200, "livez");
  eq((await http(`${d.url}/readyz`)).status, 200, "readyz");
  eq((await http(`${d.url}/v1/health`)).json.state, "accepting", "health");
  const m = await http(`${d.url}/metrics`);
  has(m.headers.get("content-type"), "text/plain; version=0.0.4");
  has(m.text, "belljar_");
  eq((await http(`${d.url}/v1/capacity`)).status, 401, "capacity needs its key");
  const cap = await http(`${d.url}/v1/capacity`, "GET", { key: "cap-key-0123456789" });
  const { maxActiveSlots, refusing, lifecycleState } = cap.json;
  // How many there are depends on the machine, but there is room for one.
  ok(maxActiveSlots >= 1 && refusing === undefined && lifecycleState === "healthy", "capacity");
  ok(
    (await http(`${d.url}/v1/admin/drain`, "POST", { key: "cap-key-0123456789" })).status >= 401,
    "capacity key cannot drain",
  );
  eq(
    (await http(`${d.url}/v1/admin/drain?graceMs=500`, "POST", { key: "admin-token-0123456789" })).status,
    202,
    "drain",
  );
  eq((await http(`${d.url}/readyz`)).status, 503, "not ready");
  eq((await http(`${d.url}/livez`)).status, 200, "still alive");
  const r = await http(`${d.url}/v1/leases`, "POST", {
    key: KEY,
    headers: { "idempotency-key": "a" },
    body: { ttlMs: 60_000 },
  });
  ok(r.status === 429 || r.status === 503, `create while draining ${r.status}`);
});
job("http: a request that is too large gets an answer, from daemon and router", async ({ tmp }) => {
  await using d = await daemon(tmp);
  await using f = await fleet(tmp, 1);
  for (const url of [d.url, f.url])
    for (const mib of [2, 5, 20])
      eq(await sendMuch(`${url}/v1/fetch`, KEY, mib * 2 ** 20), "413", `${mib} MiB to ${url}`);
});

job("http: drain is off without an admin token", async ({ tmp }) => {
  await using d = await daemon(tmp);
  const r = await http(`${d.url}/v1/admin/drain`, "POST", { key: KEY });
  eq([r.status, r.json.error.reason], [403, "admin_drain_disabled"], "drain");
});
job("http: creates are idempotent, conflicts and bad input are refused", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const body = { ttlMs: 60_000, egress: { allowLoopbackOrigins: [origin] } };
  const make = (key: string, b: Json) =>
    http(`${d.url}/v1/leases?waitMs=1000`, "POST", {
      key: KEY,
      headers: { "idempotency-key": key },
      body: b,
    });
  const all = await Promise.all(Array.from({ length: 5 }, () => make("same", body)));
  eq(new Set(all.map((r) => r.json.handle)).size, 1, "one lease");
  eq((await http(`${d.url}/v1/leases`, "GET", { key: KEY })).json.leases.length, 1, "one listed");
  const c = await make("same", { ...body, ttlMs: 50_000 });
  eq([c.status, c.json.error.code], [409, "idempotency_conflict"], "conflict");
  eq((await http(`${d.url}/v1/leases`, "POST", { key: KEY, body })).status, 400, "key required");
  for (const [b, why] of [
    [{ ttlMs: 1 }, "invalid_ttlMs"],
    [{ ttlMs: 60_000, nope: 1 }, "unknown_field:nope"],
    [{ ttlMs: 60_000, egress: { maxBytes: -1 } }, "invalid_maxBytes"],
  ] as const) {
    const r = await make(randomUUID(), b);
    eq([r.status, r.json.error.code, r.json.error.reason], [400, "bad_request", why], why);
  }
  eq((await http(`${d.url}/v1/leases`, "GET")).status, 401, "auth");
});
job("http: stale generations and revoked grants are refused", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const l = await lease(d.url, origin);
  eq((await l.op("goto", { url: `${origin}/` })).status, 200, "goto");
  const s = await http(`${l.base}/ops`, "POST", {
    key: l.token,
    headers: { "if-match": '"g1"', "x-belljar-catalog-version": "1.1" },
    body: { op: "snapshot", args: {} },
  });
  eq([s.status, s.json.error.code], [409, "stale_generation"], "stale");
  eq(
    (
      await http(`${l.base}/ops`, "POST", {
        key: "belljar_g1_nope",
        headers: { "if-match": l.etag },
        body: { op: "tabList", args: {} },
      })
    ).status,
    401,
    "unknown grant",
  );
  const snap = await l.op("snapshot");
  has(snap.json.value.tree, "Press me");
  const e = await l.end();
  eq(e.status, 200, "ended");
  const dead = await l.op("tabList");
  ok(dead.status >= 400 && dead.status < 500, `dead after end ${dead.status} ${dead.text}`);
  const again = await l.end();
  ok(again.status === 200 && again.json.idempotentReplay === true, "end is idempotent");
});
job("http: read and interact ceilings hold", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const c = await http(`${d.url}/v1/leases?waitMs=1000`, "POST", {
    key: KEY,
    headers: { "idempotency-key": "r" },
    body: { ttlMs: 60_000, egress: { allowLoopbackOrigins: [origin] } },
  });
  const id = c.json.handle;
  const st = await until(async () => {
    const r = await http(`${d.url}/v1/leases/${id}?waitMs=2000&include=owner`, "GET", { key: KEY });
    return r.json?.owner ? r.json : undefined;
  }, "ready");
  const et = { "if-match": `"g${st.owner.generation}"`, "x-belljar-catalog-version": "1.1" };
  const a = await http(`${d.url}/v1/leases/${id}/control`, "POST", {
    key: st.owner.token,
    headers: et,
    body: { op: "attach", capability: "read" },
  });
  const op = (o: string, args: Json) =>
    http(`${d.url}/v1/leases/${id}/ops`, "POST", {
      key: a.json.grant.token,
      headers: et,
      body: { op: o, args },
    });
  eq((await op("snapshot", {})).status, 200, "read ok");
  eq((await op("act", { step: { op: "click", target: "#go" } })).status, 403, "act refused");
  eq(
    (
      await http(`${d.url}/v1/leases/${id}/control`, "POST", {
        key: a.json.grant.token,
        headers: et,
        body: { op: "issue", scope: "cdp_owner" },
      })
    ).status,
    403,
    "raw CDP needs full",
  );
});
job("http: grants for live view, CDP and loopback tickets", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const l = await lease(d.url, origin);
  await l.op("goto", { url: `${origin}/live` });
  const issue = (b: Json) =>
    http(`${l.base}/control`, "POST", {
      key: l.token,
      headers: { "if-match": l.etag, "idempotency-key": randomUUID() },
      body: { op: "issue", ...b },
    });
  const v = await issue({ scope: "live_view", mode: "interactive" });
  const lt = { authorization: `Bearer ${v.json.grant.token}` };
  const page = await fetch(`${d.url}${v.json.endpoint.livePath}`);
  eq(page.status, 200, "page");
  has(await page.text(), "Return control");
  eq((await fetch(`${d.url}${v.json.endpoint.framePath}`, { headers: lt })).status, 200, "frame");
  eq(
    (
      await fetch(`${d.url}${v.json.endpoint.inputPath}`, {
        method: "POST",
        headers: { ...lt, "content-type": "application/json" },
        body: '{"type":"move","x":5,"y":5}',
      })
    ).status,
    200,
    "input",
  );
  eq(
    (await http(l.base, "GET", { key: v.json.grant.token })).status >= 401,
    true,
    "a live_view token reads no status",
  );
  const c = await issue({ scope: "cdp_observer", ticketTtlMs: 5000 });
  ok(c.json.ticket?.wsUrl, "ticket");
  has(c.json.ticket.token, "belljar_t1_");
  eq(
    (await fetch(c.json.ticket.discoveryUrl.replace(/\/cdp\?/, "/cdp/json/version?"))).status,
    200,
    "ticket discovery",
  );
  eq((await http(`${l.base}/cdp/json/version?ticket=${KEY}`)).status, 401, "api key in url refused");
  const rv = await http(`${l.base}/control`, "POST", {
    key: l.token,
    headers: { "if-match": l.etag },
    body: { op: "revoke", grantId: v.json.grant.grantId },
  });
  eq(rv.status, 204, "revoke");
  eq((await fetch(`${d.url}${v.json.endpoint.framePath}`, { headers: lt })).status, 401, "revoked");
  await l.end();
});
job("http: screencast recording routes", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const l = await lease(d.url, origin);
  await l.op("goto", { url: `${origin}/live` });
  const rec = (p: string, m = "POST", b: Json = {}) =>
    http(`${l.base}/live/recording${p}`, m, {
      key: l.token,
      headers: { "if-match": l.etag },
      ...(m === "POST" ? { body: b } : {}),
    });
  eq((await rec("/start")).status, 200, "start");
  await sleep(1000);
  const st = await rec("/stop");
  ok(st.json.frameCount > 0, "frames");
  eq((await rec("", "GET")).status, 200, "status");
  if (Bun.which("ffmpeg")) {
    const r = await fetch(`${l.base}/live/recording/export`, {
      headers: { authorization: `Bearer ${l.token}`, "if-match": l.etag },
    });
    eq([r.status, r.headers.get("content-type")], [200, "video/mp4"], "export");
    ok((await r.arrayBuffer()).byteLength > 500, "video bytes");
  }
  await l.end();
});
job(
  "http: durable effects run a keyed action once and survive the lease and the daemon",
  async ({ origin, tmp, site }) => {
    const eff = { BELLJAR_EFFECTS_DIR: join(tmp, "eff") };
    let d = await daemon(tmp, [], eff);
    const l = await lease(d.url, origin);
    await l.op("goto", { url: `${origin}/form` });
    const act = () =>
      l.op(
        "act",
        { step: { op: "click", target: "button", expect: { textContains: "Received" } } },
        { "idempotency-key": "pay-1", "x-belljar-effect-run": "run-1" },
      );
    const a = await act();
    eq(a.status, 200, `act ${a.text.slice(0, 200)}`);
    eq(site.posts("/submit").length, 1, "sent");
    const b = await act();
    eq(b.status, 200, "replay");
    eq(site.posts("/submit").length, 1, "not sent twice");
    await l.end();
    await d.stop();
    d = await daemon(tmp, [], eff);
    try {
      const r = await http(`${d.url}/v1/effects/run-1/pay-1`, "GET", { key: KEY });
      eq(r.status, 200, "record");
      has(r.text, "confirmed");
      const run = await http(`${d.url}/v1/effects/run-1`, "GET", { key: KEY });
      has(run.text, "pay-1");
      eq((await http(`${d.url}/v1/effects/run-1/pay-1`, "GET")).status, 401, "auth");
      eq(
        (
          await http(`${d.url}/v1/effects/run-1/pay-1/settle`, "POST", {
            key: KEY,
            body: { applied: true, proof: "x" },
          })
        ).status,
        409,
        "settled ones cannot change",
      );
    } finally {
      await d.stop();
    }
  },
);
const receiver = async (status = () => 200) => {
  const got: Json[] = [];
  const srv = createServer(async (q, r) => {
    const c: Buffer[] = [];
    for await (const x of q) c.push(x as Buffer);
    got.push({ body: Buffer.concat(c).toString(), headers: q.headers });
    r.statusCode = status();
    r.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return {
    got,
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`,
    close: () => srv.close(),
  };
};
job("http: signed webhooks for a lease's life", async ({ tmp }) => {
  const origin = "https://example.com";
  await using d = await fleet(tmp, 1, ["--webhook-allow-loopback"]);
  const r = await receiver();
  try {
    const w = await http(`${d.url}/v1/webhooks`, "POST", {
      key: KEY,
      body: {
        url: r.url,
        events: ["lease.created", "lease.ended", "handoff.paused", "handoff.resumed", "recording.ready"],
      },
    });
    eq(w.status, 201, `register ${w.text.slice(0, 200)}`);
    const l = await lease(d.url, origin);
    await l.op("goto", { url: `${origin}/` });
    await l.op("handoffPause", { reason: "manual" });
    await l.op("handoffResume", { reviewed: true });
    await http(`${l.base}/live/recording/start`, "POST", {
      key: l.token,
      headers: { "if-match": l.etag },
      body: {},
    });
    await sleep(500);
    await http(`${l.base}/live/recording/stop`, "POST", {
      key: l.token,
      headers: { "if-match": l.etag },
      body: {},
    });
    await l.end();
    await until(() => r.got.length >= 5, `five events, got ${r.got.length}`);
    eq(
      r.got.map((g) => JSON.parse(g.body).event).sort(),
      ["handoff.paused", "handoff.resumed", "lease.created", "lease.ended", "recording.ready"],
      "events",
    );
    for (const g of r.got) {
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(g.headers["x-belljar-signature-256"])!;
      eq(createHmac("sha256", w.json.secret).update(`${t}.${g.body}`).digest("hex"), v1, "signature");
    }
    hasNot((await http(`${d.url}/v1/webhooks`, "GET", { key: KEY })).text, w.json.secret, "list");
    eq(
      (await http(`${d.url}/v1/webhooks/${w.json.webhook.id}`, "DELETE", { key: KEY })).status,
      204,
      "delete",
    );
    eq(
      (
        await http(`${d.url}/v1/webhooks`, "POST", {
          key: KEY,
          body: { url: "https://169.254.169.254/x", events: ["lease.created"] },
        })
      ).status >= 400,
      true,
      "metadata target",
    );
  } finally {
    r.close();
  }
});
job(
  "http: failed deliveries dead-letter, survive a restart with --control-db and can be retried",
  async ({ tmp }) => {
    const origin = "https://example.com";
    let status = 500;
    const r = await receiver(() => status);
    const args = [
      "--webhook-allow-loopback",
      "--control-db",
      join(tmp, "control.sqlite"),
      "--control-encryption-key-file",
      keyFile(tmp, "enc.key", "0".repeat(64)),
    ];
    const d = await fleet(tmp, 1, args);
    try {
      const w = await http(`${d.url}/v1/webhooks`, "POST", {
        key: KEY,
        body: { url: r.url, events: ["lease.created"] },
      });
      eq(w.status, 201, w.text.slice(0, 200));
      const l = await lease(d.url, origin);
      await l.end();
      const dl = await until(
        async () => (await http(`${d.url}/v1/webhooks/dlq`, "GET", { key: KEY })).json.deliveries[0],
        "dead letter",
        20_000,
      );
      await d.restart();
      eq(
        (await http(`${d.url}/v1/webhooks`, "GET", { key: KEY })).json.webhooks.length,
        1,
        "subscription survived",
      );
      eq(
        (await http(`${d.url}/v1/webhooks/dlq`, "GET", { key: KEY })).json.deliveries.length,
        1,
        "dead letter survived",
      );
      status = 200;
      const n = r.got.length;
      eq(
        (await http(`${d.url}/v1/webhooks/dlq/${dl.deliveryId}/retry`, "POST", { key: KEY })).status < 300,
        true,
        "retry",
      );
      await until(() => r.got.length > n, "redelivered");
      await until(
        async () =>
          (await http(`${d.url}/v1/webhooks/dlq`, "GET", { key: KEY })).json.deliveries.length === 0,
        "cleared",
      );
    } finally {
      r.close();
      await d.stop();
    }
  },
);
job("http: a lease journal remembers retired and lost leases", async ({ origin, tmp }) => {
  const args = ["--journal-db", join(tmp, "j.sqlite")];
  let d = await daemon(tmp, args);
  const l = await lease(d.url, origin);
  await l.end();
  const m = await lease(d.url, origin);
  await d.stop("SIGKILL");
  d = await daemon(tmp, args);
  try {
    const r = await http(l.base.replace(/^http:\/\/[^/]+/, d.url), "GET", { key: KEY });
    eq([r.status, r.json.state], [200, "reaped"], "retired");
    const q = await http(m.base.replace(/^http:\/\/[^/]+/, d.url), "GET", { key: KEY });
    eq([q.status, q.json.error?.code], [410, "lease_lost"], "lost");
  } finally {
    await d.stop();
  }
});
job("http: proxy rotation is guarded", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  const l = await lease(d.url, origin);
  const rot = (b: Json, h: Json = {}) =>
    http(`${l.base}/proxy`, "POST", { key: l.token, headers: { "if-match": l.etag, ...h }, body: b });
  eq(
    [(await rot({ proxy: { url: "http://10.0.0.1:3128", tier: "isp" } })).status],
    [403],
    "private proxy host",
  );
  const s = await rot({ proxy: { url: "socks5h://example.com:1080", tier: "isp" } });
  eq([s.status, s.json.error.reason], [403, "remote_proxy_dns_forbidden"], "remote dns");
  eq((await rot({ proxy: null })).status, 200, "direct");
  eq((await rot({ proxy: null }, { "if-match": '"g1"' })).status, 409, "stale");
  await l.end();
});
job("http: session owners survive a daemon restart", async ({ origin, tmp }) => {
  const short = mkdtempSync("/tmp/bjo-");
  const args = ["--owner-dir", short];
  let d = await daemon(tmp, args);
  const port = new URL(d.url).port;
  const l = await lease(d.url, origin);
  try {
    await l.op("goto", { url: `${origin}/login` });
    await l.op("act", { step: { op: "click", target: "button" } });
    await d.stop("SIGKILL");
    d = await daemon(tmp, [...args, "--port", port]);
    const r = await until(
      async () => {
        const q = await l.op("goto", { url: `${origin}/whoami` }).catch(() => undefined);
        return q?.status === 200 ? q : undefined;
      },
      "adopted",
      20_000,
    );
    void r;
    has((await l.op("snapshot")).json.value.tree, "Signed in user");
    eq((await l.end()).status, 200, "ended");
  } finally {
    await d.stop();
    rmSync(short, { recursive: true, force: true });
  }
});
job("http: a session that nobody ends gives its place back when its time is up", async ({ origin, tmp }) => {
  await using d = await daemon(tmp, ["--max-concurrent", "1"]);
  const create = (ttlMs: number) =>
    http(`${d.url}/v1/leases?waitMs=10000`, "POST", {
      key: KEY,
      headers: { "idempotency-key": crypto.randomUUID() },
      body: { ttlMs, egress: { allowLoopbackOrigins: [origin] } },
    });
  const first = await create(3_000);
  ok(first.status < 300, "first");
  eq((await create(3_000)).status, 429, "full");
  await until(async () => (await create(3_000)).status < 300, "a free place", 20_000);
  eq(
    (await http(`${d.url}/v1/leases/${first.json.handle}`, "GET", { key: KEY })).json.state,
    "reaped",
    "first is over",
  );
});
job("http: an operation may take longer than ten seconds", async ({ tmp }) => {
  await using slow = {
    site: await startSite((_req, res, url) => {
      if (url.pathname !== "/slow") return false;
      res.setHeader("content-type", "text/html");
      res.end("<p id=t>waiting</p><script>setTimeout(()=>{t.textContent='finally'},12000)</script>");
      return true;
    }),
    [Symbol.asyncDispose]: async () => slow.site.close(),
  };
  const { origin } = slow.site;
  await using d = await daemon(tmp);
  const l = await lease(d.url, origin);
  await l.op("goto", { url: `${origin}/slow` });
  const waited = await l.op("act", { step: { op: "waitFor", text: "finally", timeoutMs: 20_000 } });
  eq([waited.status, waited.json?.value?.ok], [200, true], "waited");
  await l.end();
});
if (import.meta.main) await runJobs();
