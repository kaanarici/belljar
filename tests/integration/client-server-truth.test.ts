// SPDX-License-Identifier: Apache-2.0
// What every client says of a session on a server, in real Chrome over real connections. A click that waits
// behind another action when its caller gives up does not happen, and the caller is told so.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { formatGenerationEtag } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { startRouter } from "@belljar/fleet";
import { EncryptedProfileStore } from "@belljar/runtime";
import { ask, Daemon, KEY, until } from "../../packages/daemon/test/harness.ts";
import { buildGo, CLIENTS } from "../../packages/sdk/test/clients.ts";
import { LossyNetwork } from "../../packages/sdk/test/lossy-network.ts";

const SERVICE = "service-token-0123456789";
let clicks = 0;
let gate = Promise.withResolvers<void>();
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/gate") await gate.promise;
    if (pathname === "/clicked") clicks += 1;
    if (pathname !== "/") return new Response("ok");
    const page = `<button id="go" onclick="fetch('/clicked')">Go</button>`;
    return new Response(page, { headers: { "content-type": "text/html", "set-cookie": "theme=dark" } });
  },
});
const { origin } = site.url;
const daemon = startDaemon({
  nodeId: "n",
  apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true }],
  routerServiceTokens: [{ token: SERVICE, allowAnyLoopback: true }],
  capacityReaderKeys: [SERVICE],
  profiles: new EncryptedProfileStore({ masterKey: new Uint8Array(32).fill(7) }),
  local: { warmPoolSize: 0, maxConcurrent: 2 },
});
const router = startRouter({
  nodes: [{ nodeId: "n", origin: daemon.origin }],
  apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a" }],
  routeSecret: "s".repeat(32),
  intentsDb: ":memory:",
  capacityKey: SERVICE,
  nodeServiceToken: SERVICE,
});
beforeAll(() => router.ready);
beforeAll(buildGo, 300_000);
afterAll(async () => {
  await router.close();
  await daemon.close();
  site.stop(true);
});

/** The one open session, for whoever wants to do something in it besides its client. */
async function besides() {
  const [lease] = [...daemon.manager.leases.values()].filter(({ isOver }) => !isOver);
  if (!lease) throw new Error("no session");
  const at = `${daemon.origin}/v1/leases/${lease.leaseId}`;
  const { generation, owner } = (await ask(`${at}?include=owner`)).body;
  const headers = { "if-match": formatGenerationEtag(generation) };
  const body = { op: "attach", capability: "full" };
  const { token } = (await ask(`${at}/control`, "POST", { token: owner.token, headers, body })).body.grant;
  const post = (path: string, body: object) => ask(`${at}${path}`, "POST", { token, headers, body });
  return { post, op: (op: string, args: object) => post("/ops", { op, args }) };
}

describe.each(CLIENTS)("%s", (_name, connect) => {
  test.each(["daemon", "router", "a proxy that keeps the connection"])(
    "through %s",
    async (way) => {
      const network = new LossyNetwork(daemon.origin);
      const servers: Record<string, string> = { daemon: daemon.origin, router: router.origin };
      const to = servers[way] ?? (await network.up());
      const client = connect(to, origin);
      try {
        expect(await client.tell("open")).toMatchObject({ ok: true });
        const { op } = await besides();
        expect((await op("goto", { url: `${origin}/` })).status).toBe(200);
        clicks = 0;
        gate = Promise.withResolvers();
        const expression = "fetch('/gate').then(() => 'open')";
        const before = op("controlEvaluateIsolated", { expression });
        await Bun.sleep(200);
        const said = await client.tell("click-briefly");
        expect(said.code).not.toBe("action_unknown_after_dispatch");
        // It was called off, or, in Python, it can safely be tried again.
        expect(said.isCancelled || said.retryable).toBe(true);
        gate.resolve();
        expect((await before).body.value).toBe("open");
        // Whatever still waited in the queue has had its turn once this has.
        expect((await op("controlEvaluateIsolated", { expression: "1" })).status).toBe(200);
        await Bun.sleep(200);
        expect(clicks).toBe(0);
        expect(await client.tell("click")).toMatchObject({ ok: true });
        await until(() => clicks === 1);
      } finally {
        gate.resolve();
        await client.tell("close");
        await client.stop();
        await network.down();
      }
    },
    60_000,
  );

  test("a session says which version of its saved profile it got", async () => {
    const client = connect(router.origin, origin);
    try {
      expect((await client.tell("open")).profile ?? undefined).toBeUndefined();
      const { post, op } = await besides();
      await op("goto", { url: `${origin}/` });
      await op("controlEvaluateIsolated", { expression: "document.cookie = 'sid=1'" });
      const body = { profileId: "work", allowedOrigins: [origin] };
      const { version } = (await post("/profile/save", body)).body;
      expect((await post("/profile/save", body)).body.version).toBe(version + 1);
      expect(await client.tell("open-with-profile")).toMatchObject({ ok: true, profile: version + 1 });
    } finally {
      await client.tell("close");
      await client.stop();
    }
  }, 60_000);
});

test.each(CLIENTS)(
  "%s: what a router's daemon did not answer may have happened",
  async (_name, connect) => {
    const token = "service-token-0123456789";
    await using daemon = new Daemon({ routerServiceTokens: [{ token, allowAnyLoopback: true }] });
    const between = new LossyNetwork(`http://127.0.0.1:${daemon.server.port}`);
    const router = startRouter({
      nodes: [{ nodeId: "node-1", origin: await between.up() }],
      apiKeys: [{ key: KEY, principalId: "tenant-a", keyId: "a" }],
      routeSecret: "s".repeat(32),
      intentsDb: ":memory:",
      capacityKey: "capacity-key",
      nodeServiceToken: token,
    });
    await router.ready;
    const client = connect(router.origin);
    expect((await client.tell("open")).ok).toBe(true);
    between.lose = ({ route }) => (route === "POST /v1/leases/:id/ops" ? "reply" : undefined);
    expect(await client.tell("act")).toMatchObject({ code: "action_unknown_after_dispatch" });
    // Never got there: it did not happen, and trying again is safe.
    between.lose = ({ route }) => (route === "POST /v1/leases/:id/ops" ? "request" : undefined);
    expect((await client.tell("act")).code).not.toBe("action_unknown_after_dispatch");
    between.lose = () => undefined;
    expect((await client.tell("close")).ok).toBe(true);
    await client.stop();
    await router.close();
    await between.down();
  },
  60_000,
);
