// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFdPass } from "../src/fdpass.ts";
import {
  connectControl,
  connectUpstream,
  FdChannel,
  Relay,
  type RelayData,
  relayHandlers,
  serveControl,
  type WireMsg,
} from "../src/owner-wire.ts";

test("framed messages keep their own fds when the kernel coalesces them", async () => {
  const fp = await loadFdPass();
  const [a, b] = fp.socketpair();
  const [x1, y1] = fp.socketpair();
  const [x2, y2] = fp.socketpair();
  const tx = new FdChannel(fp, a);
  const rx = new FdChannel(fp, b);
  tx.send({ t: "conn", prefix: "x".repeat(6_000) }, [y1]);
  tx.send({ t: "plain" });
  tx.send({ t: "conn", prefix: "z" }, [y2]);
  const got: Array<{ msg: WireMsg; fds: number[] }> = [];
  while (got.length < 3) got.push(...rx.read(1_000));
  expect(got.map((m) => [m.msg.t, m.fds.length])).toEqual([
    ["conn", 1],
    ["plain", 0],
    ["conn", 1],
  ]);
  expect(String(got[0]?.msg.prefix).length).toBe(6_000);
  // Each passed fd is the peer of the socket it was sent with: bytes written on x1 arrive on the first fd.
  fp.send(x1, new TextEncoder().encode("one"));
  fp.send(x2, new TextEncoder().encode("two"));
  const first = fp.recv(got[0]?.fds[0] as number, 8, 1_000);
  const third = fp.recv(got[2]?.fds[0] as number, 8, 1_000);
  expect(new TextDecoder().decode(first?.payload)).toBe("one");
  expect(new TextDecoder().decode(third?.payload)).toBe("two");
  for (const fd of [x1, x2, y1, y2, ...got.flatMap((m) => m.fds)]) fp.close(fd);
  tx.close();
  rx.close();
});

test("a control endpoint answers on the bell of the connection that asked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-wire-"));
  const base = join(dir, "c");
  const server = await serveControl(base, {
    onRaw: () => {},
    onBell: (bell, msg) => bell.send({ t: "echo", n: msg.n as number }),
  });
  const seen: number[][] = [[], []];
  const clients = await Promise.all(
    [0, 1].map((i) =>
      connectControl(
        base,
        (msg) => void seen[i]?.push(msg.n as number),
        () => {},
      ),
    ),
  );
  clients[1]?.bell.send({ t: "ping", n: 1 });
  clients[0]?.bell.send({ t: "ping", n: 0 });
  while (seen[0]?.length === 0 || seen[1]?.length === 0) await Bun.sleep(5);
  expect(seen).toEqual([[0], [1]]);
  for (const c of clients) c?.bell.close();
  server.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("the relay disconnects a reader that falls behind its cap instead of buffering", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-relay-"));
  const path = join(dir, "up.sock");
  // Upstream floods; the client below never reads, so the relay's client-side queue must hit the cap.
  const up = Bun.listen({
    unix: path,
    socket: {
      open(s) {
        const chunk = new Uint8Array(256 * 1024);
        setInterval(() => s.write(chunk), 1).unref();
      },
      data() {},
    },
  });
  let done = false;
  const relay = new Relay(
    () => {
      done = true;
    },
    4 * 1024 * 1024,
  );
  const front = Bun.listen<RelayData>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      ...relayHandlers,
      open(s) {
        s.data = { relay, side: 0 };
        relay.attach(0, s);
        connectUpstream(relay, path);
      },
    },
  });
  const stalled = await Bun.connect({ hostname: "127.0.0.1", port: front.port, socket: { data() {} } });
  stalled.pause?.();
  const deadline = Date.now() + 5_000;
  while (!done && Date.now() < deadline) await Bun.sleep(10);
  expect(done).toBe(true);
  stalled.end();
  front.stop(true);
  up.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
