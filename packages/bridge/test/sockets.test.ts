// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CdpGateway, GatewaySocket } from "../src/gateway.ts";
import { cdpSockets, type SocketData } from "../src/sockets.ts";

/** Gateway stand-in: "wait:<id>" stays pending (an in-page awaitPromise) until "go" releases every wait. */
function waitingGateway() {
  const waits: Array<() => void> = [];
  let dispatched = 0;
  const gateway = {
    attach: () => undefined,
    detach: () => {},
    async handle(socket: GatewaySocket, text: string): Promise<void> {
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
  return {
    gateway,
    dispatchedCount: () => dispatched,
    release: () => {
      for (const done of waits.splice(0)) done();
    },
  };
}

async function serve(gateway: CdpGateway) {
  const { websocket } = cdpSockets(() => {});
  const server = Bun.serve<SocketData>({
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

describe("commands on one CDP socket", () => {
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

test("a pipelined multi-tab init queues behind busy dispatch slots and a flood is still refused", async () => {
  const { gateway, dispatchedCount, release } = waitingGateway();
  const s = await serve(gateway);
  try {
    for (let i = 0; i < 8; i++) s.client.send(`wait:${i}`);
    const init = (id: number) => JSON.stringify({ id, sessionId: "tab", method: "Target.getTargetInfo" });
    for (let i = 0; i < 96; i++) s.client.send(init(i));
    s.client.send("go");
    await Bun.sleep(30);
    release();
    expect(await until(() => s.received.includes("released"), 1_000)).toBe(true);
    expect(s.received.some((msg) => msg.includes("Too many in-flight"))).toBe(false);
    expect(dispatchedCount()).toBe(105);
    for (let i = 0; i < 8; i++) s.client.send(`wait:${i}`);
    for (let i = 0; i < 512; i++) s.client.send(init(i));
    expect(await until(() => s.received.some((msg) => msg.includes("Too many in-flight")), 1_000)).toBe(true);
    const refusal = s.received.find((msg) => msg.includes("Too many in-flight"));
    expect(JSON.parse(refusal ?? "{}")).toMatchObject({ sessionId: "tab", error: { code: -32000 } });
  } finally {
    release();
    await Bun.sleep(0);
    s.stop();
  }
});

test("a saturated CDP socket caps active commands and waiting bytes independently", async () => {
  const { gateway, dispatchedCount, release } = waitingGateway();
  const s = await serve(gateway);
  try {
    for (let i = 0; i < 64; i++) s.client.send(`wait:${i}`);
    expect(await until(() => dispatchedCount() === 64, 3_000)).toBe(true);
    // Each command fits the 8 MiB frame limit. Only the first two fit the 16 MiB wait queue.
    const payload = "x".repeat(6 * 1024 * 1024);
    for (const id of [1, 2, 3]) s.client.send(JSON.stringify({ id, payload }));
    expect(await until(() => s.received.length > 0, 2_000)).toBe(true);
    expect(JSON.parse(s.received[0] ?? "{}")).toMatchObject({ id: 3, error: { code: -32000 } });
    expect(dispatchedCount()).toBe(64);
    release();
    expect(await until(() => dispatchedCount() === 66, 1_000)).toBe(true);
    s.client.send(JSON.stringify({ id: 4, payload }));
    expect(await until(() => dispatchedCount() === 67, 1_000)).toBe(true);
  } finally {
    release();
    s.stop();
  }
}, 10_000);

test("a flood of what is not JSON harms neither the server nor the client that sent it", async () => {
  const { gateway, release } = waitingGateway();
  const [flooding, other] = [await serve(gateway), await serve(gateway)];
  try {
    for (let i = 0; i < 8; i++) flooding.client.send(`wait:${i}`);
    for (let i = 0; i < 600; i++) flooding.client.send("{not json");
    other.client.send("go");
    expect(await until(() => other.received.includes("released"), 5_000)).toBe(true);
    release();
    const areDone = () => flooding.received.filter((message) => message.startsWith("done:")).length === 8;
    expect(await until(areDone, 5_000)).toBe(true);
  } finally {
    flooding.stop();
    other.stop();
  }
});
