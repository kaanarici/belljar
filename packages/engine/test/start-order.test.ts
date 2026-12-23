// SPDX-License-Identifier: Apache-2.0
// Chrome calls home as it starts. The proxy opens to the lease only once Chrome is up, so none of that leaves.
import { expect, spyOn, test } from "bun:test";
import { QuietCdpClient } from "../src/cdp.ts";
import { HostEgressBroker } from "../src/egress.ts";
import { LocalLeaseProvider } from "../src/index.ts";

test("nothing can leave before Chrome's first page has answered", async () => {
  const order: string[] = [];
  const { send } = QuietCdpClient.prototype;
  const { bind } = HostEgressBroker.prototype;
  using _send = spyOn(QuietCdpClient.prototype, "send").mockImplementation(async function (
    this: QuietCdpClient,
    ...asked
  ) {
    const reply = await send.apply(this, asked);
    order.push(asked[0]);
    return reply as never;
  });
  using _bind = spyOn(HostEgressBroker.prototype, "bind").mockImplementation(function (
    this: HostEgressBroker,
    ...lease
  ) {
    order.push("open to the lease");
    return bind.apply(this, lease);
  });
  await using provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  await provider.acquire({
    principalId: "order",
    renderProfile: { mode: "headless-new" },
    egressPolicy: {},
    deadlineMs: Date.now() + 30_000,
  }).ready;
  const opened = order.indexOf("open to the lease");
  for (const answered of [
    "Page.getFrameTree",
    "Page.enable",
    "Network.enable",
    "Emulation.setUserAgentOverride",
  ])
    expect(order.indexOf(answered)).toBeWithin(0, opened);
}, 60_000);
