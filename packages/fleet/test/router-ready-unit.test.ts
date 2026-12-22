// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import { createFleetRouterServer } from "../src/router.ts";

test("a router started before its node is ready only once the node answers, and stays ready after", async () => {
  let up = false;
  const server = createFleetRouterServer({
    hostname: "127.0.0.1",
    port: 0,
    nodes: [{ nodeId: "node-1", origin: "http://127.0.0.1:19992", capacityKey: "cap" }],
    routeSecret: "router-ready-signing-key-32-bytes-min!",
    authTokens: [{ keyId: "k", key: "belljar_sk_router_ready_0123456789", principalId: "t" }],
    intentsDbPath: ":memory:",
    pollIntervalMs: 20,
    fetch: (async () => {
      if (!up) throw new Error("connection refused");
      return Response.json({
        nodeId: "node-1",
        bootId: "b",
        state: "accepting",
        activeSlots: 0,
        maxSlots: 1,
      });
    }) as unknown as typeof fetch,
  });
  const readyz = async () => {
    const res = await fetch(`${server.origin}${HTTP_V1_ROUTES.readyz}`);
    const body = (await res.json()) as { error?: { reason: string } };
    return [res.status, body.error?.reason];
  };
  const until = async (status: number) => {
    const deadline = Date.now() + 3_000;
    while ((await readyz())[0] !== status && Date.now() < deadline) await Bun.sleep(10);
    return readyz();
  };
  try {
    expect(await readyz()).toEqual([503, "no_node_reached"]);
    expect((await fetch(`${server.origin}${HTTP_V1_ROUTES.livez}`)).status).toBe(200);
    up = true;
    expect(await until(200)).toEqual([200, undefined]);
    // A load balancer must not drop a router, and its live sessions, because a node went away.
    up = false;
    await Bun.sleep(100);
    expect(await readyz()).toEqual([200, undefined]);
  } finally {
    await server.close();
  }
});
