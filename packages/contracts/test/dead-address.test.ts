// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { deadAddress, GIVEN_AWAY_FROM } from "./dead-address.ts";

test("an address without a server does not get one while others start", async () => {
  const dead = await deadAddress();
  const servers = Array.from({ length: 50 }, () =>
    Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("here") }),
  );
  // What one server left, another may get. This one was never among those.
  for (const { port = 0 } of servers) expect(port).toBeGreaterThanOrEqual(GIVEN_AWAY_FROM);
  expect(Number(new URL(dead).port)).toBeWithin(1_024, GIVEN_AWAY_FROM);
  await expect(fetch(dead)).rejects.toThrow();
  await Promise.all(servers.map((server) => server.stop(true)));
});
