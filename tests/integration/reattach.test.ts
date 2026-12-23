// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { ReadyLease } from "@belljar/contracts";
import { startRouter } from "@belljar/fleet";
import { createBrowser } from "@belljar/sdk";
import { Daemon, KEY } from "../../packages/daemon/test/harness.ts";

test("a session behind a router can be taken up again while another server is down", async () => {
  const secret = "service-token-0123456789";
  const daemons = ["n0", "n1"].map(
    (nodeId) => new Daemon({ nodeId, routerServiceTokens: [{ token: secret, allowAnyLoopback: true }] }),
  );
  const router = startRouter({
    nodes: daemons.map(({ server }, i) => ({ nodeId: `n${i}`, origin: server.origin })),
    apiKeys: [{ key: KEY, principalId: "tenant-a", keyId: "a" }],
    routeSecret: "s".repeat(32),
    intentsDb: ":memory:",
    capacityKey: "capacity-key",
    nodeServiceToken: secret,
  });
  try {
    await router.ready;
    const [first, second] = [1, 2].map(() => createBrowser({ endpoint: router.origin, apiKey: KEY }));
    const session = await first?.open({ allow: [] });
    const other = daemons.find(({ browsers }) => browsers.active === 0);
    await other?.server.close();
    await expect(second?.listSessions()).rejects.toMatchObject({ reason: "directory_incomplete" });
    const again = await second?.attachSession(session?.lease.leaseId ?? "");
    expect(again?.lease).toEqual(session?.lease as ReadyLease);
    await second?.close();
    await expect(first?.attachSession(session?.lease.leaseId ?? "")).rejects.toMatchObject({
      code: "LEASE_EXPIRED",
    });
    await expect(first?.attachSession("nobody's")).rejects.toMatchObject({ status: 404 });
    await first?.close();
  } finally {
    await router.close();
    await Promise.all(daemons.map(({ server }) => server.close()));
  }
});
