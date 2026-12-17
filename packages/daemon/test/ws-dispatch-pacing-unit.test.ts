// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { BoundedWsAdapter, CdpGateway } from "@belljar/bridge";
import { createDaemonSockets, type DaemonWsData } from "../src/daemon-sockets.ts";
import type { DaemonLeaseManager } from "../src/leases.ts";

/** Gateway stand-in: "wait:<id>" stays pending (an in-page awaitPromise) until "go" releases every wait. */
function waitingGateway() {
  const waits: Array<() => void> = [];
  let dispatched = 0;
  const gateway = {
    attachSocket: () => ({ ok: true }),
    detachSocket: () => {},
    async handleMessage(socket: BoundedWsAdapter, text: string): Promise<void> {
      dispatched += 1;
      if (text.startsWith("wait:")) {
        await new Promise<void>((resolve) => waits.push(resolve));
        socket.send(`done:${text.slice(5)}`);
      } else if (text === "go") {
        socket.send("released");
        for (const release of waits.splice(0)) release();
      } else if (text.startsWith("big:")) {
        socket.send("b".repeat(Number(text.slice(4))));
      }
    },
  } as unknown as CdpGateway;
  return { gateway, dispatchedCount: () => dispatched };
}

async function serve(gateway: CdpGateway) {
  const { websocket } = createDaemonSockets({} as DaemonLeaseManager, () => {});
  const server = Bun.serve<DaemonWsData>({
    port: 0,
    fetch(req, srv) {
      return srv.upgrade(req, { data: { gateway } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket,
  });
  const client = new WebSocket(`ws://127.0.0.1:${server.port}`);
  const received: string[] = [];
  client.onmessage = (ev) => received.push(String(ev.data));
  await new Promise((resolve) => {
    client.onopen = resolve;
  });
  return {
    client,
    received,
    stop() {
      client.close();
      server.stop(true);
    },
  };
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(5);
  }
  return check();
}

describe("daemon CDP socket dispatch pacing", () => {
  test("more than 8 pending in-page waits never block the command that releases them", async () => {
    const { gateway } = waitingGateway();
    const s = await serve(gateway);
    try {
      for (let i = 0; i < 12; i++) s.client.send(`wait:${i}`);
      await Bun.sleep(50);
      s.client.send("go");
      // All 12 waits sit ahead of "go", so it starts within a few starve windows instead of never.
      expect(await until(() => s.received.includes("released"), 1_500)).toBe(true);
      expect(await until(() => s.received.filter((m) => m.startsWith("done:")).length === 12, 1_500)).toBe(
        true,
      );
    } finally {
      s.stop();
    }
  });

  test("a large reply in flight does not stop a later command for a reader that keeps up", async () => {
    const { gateway } = waitingGateway();
    const s = await serve(gateway);
    try {
      s.client.send(`big:${3 * 1024 * 1024}`);
      s.client.send("go");
      expect(await until(() => s.received.includes("released"), 1_500)).toBe(true);
      expect(s.received.some((m) => m.length === 3 * 1024 * 1024)).toBe(true);
    } finally {
      s.stop();
    }
  });
});
