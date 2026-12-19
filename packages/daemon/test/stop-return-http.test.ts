// SPDX-License-Identifier: Apache-2.0
// Over the daemon's real HTTP routes: a stop is undone only by a reviewed resume, never by the live-view
// token's /live/return (R3 G2). The agent that issued the live view holds that token too.
import { expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
} from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { startDaemon } from "../src/index.ts";

test("after stop, /live/return is refused and only resume --reviewed continues", async () => {
  let clicks = 0;
  const fixture = http.createServer((req, res) => {
    if (req.url === "/click") clicks += 1;
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(`<!doctype html><body style="margin:0">
      <button id="b" style="width:400px;height:200px" onclick="fetch('/click')">go</button></body>`);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
  const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  const apiKey = "belljar_sk_stop_return_http_123456";
  const daemon = startDaemon({
    nodeId: "node-stop",
    bootId: "boot-stop",
    hostname: "127.0.0.1",
    port: 0,
    customBackend: {
      provider,
      status: (id: string) => provider.getLeaseStatus(id),
      capacity: () => provider.getCapacity("node-stop", "boot-stop"),
      stopRefill: () => provider.stopRefill(),
      evictRetired: (older?: number, max?: number) => provider.evictRetiredLeases(older, max),
      close: () => provider.close(),
    },
    apiKeys: [{ keyId: "k", key: apiKey, principalId: "p", allowLoopbackOrigins: [fixtureOrigin] }],
  });
  try {
    const created = (await (
      await fetch(`${daemon.origin}/v1/leases?waitMs=2000`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "stop-return",
        },
        body: JSON.stringify({ ttlMs: 60_000, egress: { allowLoopbackOrigins: [fixtureOrigin] } }),
      })
    ).json()) as CreateReply;
    const lease = `${daemon.origin}/v1/leases/${encodeURIComponent(created.handle)}`;
    let status: LeaseStatus = created.status;
    for (let i = 0; i < 15 && (!status.ready || !status.owner); i++) {
      status = (await (
        await fetch(`${lease}?waitMs=2000&include=owner`, { headers: { authorization: `Bearer ${apiKey}` } })
      ).json()) as LeaseStatus;
    }
    const etag = formatGenerationEtag(status.generation);
    const post = (path: string, token: string, body: object, extra: Record<string, string> = {}) =>
      fetch(`${lease}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extra },
        body: JSON.stringify(body),
      });
    const attached = (await (
      await post(
        "/control",
        status.owner?.token ?? "",
        { op: "attach", capability: "full" },
        { "if-match": etag },
      )
    ).json()) as ControlAttachReply;
    const session = attached.grant.token;
    const op = (body: object) => post("/ops", session, body, { "if-match": etag });
    expect(
      (await op({ op: "goto", args: { url: `${fixtureOrigin}/`, options: { waitUntil: "load" } } })).status,
    ).toBe(200);
    const issued = await post(
      "/control",
      session,
      { op: "issue", scope: "live_view", mode: "interactive" },
      {
        "if-match": etag,
      },
    );
    expect(issued.status).toBe(201);
    const person = ((await issued.json()) as { grant: { token: string } }).grant.token;
    const click = () => post("/live/input", person, { type: "click", x: 100, y: 100 });

    // Control: without a stop, the person's own return closes their interval and a plain resume continues.
    expect((await op({ op: "handoffPause", args: { reason: "manual" } })).status).toBe(200);
    expect((await click()).status).toBe(200);
    expect((await post("/live/return", person, {})).status).toBe(200);
    expect((await op({ op: "handoffResume", args: {} })).status).toBe(200);

    // A person is mid-handoff with writes; the operator stops every writer.
    expect((await op({ op: "handoffPause", args: { reason: "manual" } })).status).toBe(200);
    expect((await click()).status).toBe(200);
    expect((await op({ op: "handoffStop", args: {} })).status).toBe(200);
    await Bun.sleep(300); // the person's own click lands before the stop
    const clicksAtStop = clicks;

    const ret = await post("/live/return", person, {});
    expect(ret.status).toBe(409);
    expect(await ret.text()).toContain("controller_busy");
    expect((await click()).status).toBe(409);
    expect((await op({ op: "handoffResume", args: {} })).status).toBe(409);
    const automation = await op({ op: "act", args: { step: { op: "click", target: "#b" } } });
    expect(((await automation.json()) as { value?: { ok?: boolean } }).value?.ok).toBe(false);
    await Bun.sleep(300);
    expect(clicks).toBe(clicksAtStop);

    const reviewed = await op({ op: "handoffResume", args: { reviewed: true } });
    expect(reviewed.status).toBe(200);
    expect(
      ((await reviewed.json()) as { value: { interval?: { outcome?: string } } }).value.interval?.outcome,
    ).toBe("held");

    // A stop with no interval at all is still undone only by a reviewed resume.
    expect((await op({ op: "handoffStop", args: {} })).status).toBe(200);
    expect((await op({ op: "handoffResume", args: {} })).status).toBe(409);
    expect((await op({ op: "handoffResume", args: { reviewed: true } })).status).toBe(200);
  } finally {
    await daemon.close();
    fixture.close();
  }
}, 120_000);
