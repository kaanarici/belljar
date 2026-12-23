// SPDX-License-Identifier: Apache-2.0
// One plan, run by a local browser client, a daemon and a router: all three treat it the same.
import { afterAll, describe, expect, test } from "bun:test";
import { startRouter } from "@belljar/fleet";
import { type BelljarBrowser, createBrowser, qualifyGraduatedRead } from "@belljar/sdk";
import type { GraduatedReadPlan } from "@belljar/sdk/internal";
import { Daemon, KEY } from "../../packages/daemon/test/harness.ts";

let hasDrifted = false;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const season = new URL(req.url).searchParams.get("season");
    return Response.json({ ok: true, rows: hasDrifted ? "withdrawn" : [{ season, leader: "Norris" }] });
  },
});
const upstream = `http://127.0.0.1:${site.port}`;
const [service, capacityKey] = ["service-token-0123456789", "capacity-key"];
const daemon = new Daemon({
  nodeId: "node",
  allowLoopbackGraduatedReads: true,
  routerServiceTokens: [{ token: service, allowAnyLoopback: true }],
});
const router = startRouter({
  nodes: [{ nodeId: "node", origin: daemon.server.origin }],
  apiKeys: [{ key: KEY, principalId: "tenant-a", keyId: "a" }],
  nodeServiceToken: service,
  capacityKey,
  routeSecret: "s".repeat(32),
  intentsDb: ":memory:",
  allowLoopbackGraduatedReads: true,
});
afterAll(async () => {
  await router.close();
  await daemon.server.close();
  site.stop(true);
});

function planOf(planId: string): GraduatedReadPlan {
  const expectedSchema = {
    type: "object",
    properties: { ok: { type: "boolean" }, rows: { type: "array", items: { type: "mixed" } } },
  } as const;
  const url = `${upstream}/standings?season={{season}}`;
  const step = {
    kind: "http_replay",
    seq: 1,
    method: "GET",
    url,
    expectedStatus: 200,
    expectedSchema,
  } as const;
  const qualified = qualifyGraduatedRead(
    { traceId: "trace", steps: [step] },
    {
      policy: { allowedOrigins: [], allowLoopbackOrigins: [upstream] },
      predicates: { 1: { requiredKeys: ["ok"], nonEmptyArrayPath: "rows", equals: { ok: true } } },
      planId,
    },
  );
  if (!qualified.ok) throw new Error(`${qualified.reason}: ${qualified.detail}`);
  return qualified.plan;
}

const clients: [string, () => BelljarBrowser][] = [
  ["local", () => createBrowser()],
  ["daemon", () => createBrowser({ endpoint: daemon.server.origin, apiKey: KEY })],
  ["router", () => createBrowser({ endpoint: router.origin, apiKey: KEY })],
];

describe.each(clients)("graduated reads through a %s client", (name, open) => {
  test("run without a browser, ask for an audit, and stop at the first drift", async () => {
    await router.ready;
    await using browser = open();
    const planId = `standings_${name}`;
    const plan = planOf(planId);
    const known = { planId, planDigest: plan.planDigest };
    expect(await browser.registerGraduatedRead(plan, { auditEveryN: 2 })).toMatchObject({
      ...known,
      auditEveryN: 2,
      quarantined: false,
    });
    const read = (season: string) => browser.executeGraduatedRead(planId, { params: { season } });
    expect(await read("2026")).toMatchObject({ ok: true, auditRequested: false });
    expect(await read("2025")).toMatchObject({
      ok: true,
      auditRequested: true,
      steps: [{ data: { ok: true, rows: [{ season: "2025", leader: "Norris" }] } }],
    });
    hasDrifted = true;
    expect(await read("2024")).toMatchObject({ ok: false, quarantine: true, reason: "schema_drift" });
    hasDrifted = false;
    expect(await read("2024")).toMatchObject({ ok: false, quarantine: true, reason: "plan_quarantined" });
    const [listed] = (await browser.listGraduatedReads()).filter((one) => one.planId === planId);
    expect(listed).toMatchObject({ ...known, quarantined: true, quarantineReason: "schema_drift", hits: 2 });
    expect(await browser.deleteGraduatedRead(planId)).toBe(true);
    expect(await browser.deleteGraduatedRead(planId)).toBe(false);
    await expect(browser.executeGraduatedRead(planId)).rejects.toMatchObject({
      status: 404,
      code: "graduated_read_not_found",
    });
    await expect(browser.registerGraduatedRead({ ...plan, traceId: "edited" })).rejects.toMatchObject({
      status: 400,
      reason: "plan_digest_mismatch",
    });
  });
});
