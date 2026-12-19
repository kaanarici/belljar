// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { routerUsage, runRouterMain } from "../src/main.ts";

const local = "http://127.0.0.1:4123/events";
// Registration validates IP literals locally. No delivery is triggered.
const globalUrl = "https://1.1.1.1/events";

async function register(flags: string[], urls: string[], env: Record<string, string> = {}) {
  const statuses: number[] = [];
  const code = await runRouterMain(
    [
      "--nodes",
      "local=http://127.0.0.1:1",
      "--port",
      "0",
      "--allow-ephemeral-intents",
      "--allow-ephemeral-secret",
      ...flags,
    ],
    { BELLJAR_FLEET_API_KEYS: "tenant:test:fixture-key", ...env },
    {
      async onServerReady(server, shutdown) {
        try {
          for (const url of urls) {
            const response = await fetch(`${server.origin}/v1/webhooks`, {
              method: "POST",
              headers: { authorization: "Bearer fixture-key", "content-type": "application/json" },
              body: JSON.stringify({ url, events: ["lease.created"] }),
            });
            statuses.push(response.status);
            await response.body?.cancel();
          }
        } finally {
          await shutdown();
        }
      },
    },
  );
  expect(code).toBe(0);
  return statuses;
}

test("CLI refuses all webhook registrations without a policy", async () => {
  expect(await register([], [local, globalUrl])).toEqual([403, 403]);
});

test("only exact HTTPS hosts match, without implicitly enabling loopback", async () => {
  expect(
    await register(
      ["--webhook-allow-hosts", "hooks.test, 1.1.1.1,127.0.0.1"],
      [globalUrl, "https://1.1.1.1:444/", "https://sub.hooks.test/", "http://1.1.1.1/", local],
    ),
  ).toEqual([201, 403, 403, 403, 403]);
});

test("loopback opt-in enables both registration gates without enabling public destinations", async () => {
  expect(await register(["--webhook-allow-loopback"], [local, globalUrl])).toEqual([201, 403]);
});

test("environment settings, false values and CLI precedence", async () => {
  const env = { BELLJAR_FLEET_WEBHOOK_ALLOW_HOSTS: "1.1.1.1", BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK: "yes" };
  expect(await register([], [globalUrl, local], env)).toEqual([201, 201]);
  expect(
    await register(["--webhook-allow-hosts", "hooks.test"], [globalUrl, local], {
      ...env,
      BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK: "false",
    }),
  ).toEqual([403, 403]);
});

test("invalid host entries fail closed", async () => {
  for (const host of ["*.test", "user@host.test", "example.test/path", "https://example.test"]) {
    expect(
      await runRouterMain(
        [
          "--webhook-allow-hosts",
          host,
          "--nodes",
          "http://127.0.0.1:1",
          "--allow-ephemeral-intents",
          "--allow-ephemeral-secret",
        ],
        { BELLJAR_FLEET_API_KEYS: "fixture-key" },
        { onServerReady: (_, stop) => stop() },
      ),
    ).toBe(1);
  }
});

test("help lists flags and environment settings", () => {
  for (const key of [
    "--webhook-allow-hosts <csv>",
    "--webhook-allow-loopback",
    "BELLJAR_FLEET_WEBHOOK_ALLOW_HOSTS",
    "BELLJAR_FLEET_WEBHOOK_ALLOW_LOOPBACK",
  ])
    expect(routerUsage()).toContain(key);
});
