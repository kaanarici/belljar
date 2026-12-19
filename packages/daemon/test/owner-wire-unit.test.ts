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

test("the relay disconnects a permanently stalled reader after pausing at the cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-relay-"));
  const path = join(dir, "up.sock");
  // Upstream floods; the client below never reads, so the relay's client-side queue must hit the cap.
  let flood: ReturnType<typeof setInterval> | undefined;
  const up = Bun.listen({
    unix: path,
    socket: {
      open(s) {
        const chunk = new Uint8Array(256 * 1024);
        flood = setInterval(() => s.write(chunk), 1);
        flood.unref();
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
  clearInterval(flood);
  stalled.end();
  front.stop(true);
  up.stop(true);
  expect(done).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test("a complete reply survives upstream EOF before the client socket opens", async () => {
  const relay = new Relay();
  const received: string[] = [];
  let finished = false;
  const listener = Bun.listen<RelayData>({
    hostname: "127.0.0.1",
    port: 0,
    data: { relay, side: 0 },
    socket: relayHandlers,
  });
  try {
    relay.push(1, Buffer.from("receipt"));
    relay.closed(1);
    const client = await Bun.connect({
      hostname: "127.0.0.1",
      port: listener.port,
      socket: {
        data: (_, bytes) => void received.push(bytes.toString()),
        close: () => {
          finished = true;
        },
      },
    });
    const deadline = Date.now() + 1_000;
    while (!finished && Date.now() < deadline) await Bun.sleep(5);
    client.end();
    expect(received.join("")).toBe("receipt");
    expect(finished).toBe(true);
  } finally {
    listener.stop(true);
  }
});

test("a queued client fd stays live until the matching receipt and is released on channel loss", async () => {
  const fp = await loadFdPass();
  const dir = mkdtempSync(join(tmpdir(), "bj-transfer-"));
  const base = join(dir, "c");
  const channels: FdChannel[] = [];
  const server = await serveControl(base, {
    onRaw: (ch) => void channels.push(ch),
    onBell(bell, msg) {
      if (msg.t === "ack") bell.send({ t: "received", id: msg.id });
    },
  });
  const client = await connectControl(
    base,
    () => {},
    () => {},
  );
  const [peer, fd] = fp.socketpair();
  const [other, second] = fp.socketpair();
  try {
    client.handoff("prefix", fd);
    client.handoff("other", second);
    const deadline = Date.now() + 1_000;
    while (!channels.length && Date.now() < deadline) await Bun.sleep(1);
    // Closing unrelated Unix sockets while the descriptor is in transit triggers GC on Darwin.
    for (let i = 0; i < 5; i++) for (const sock of fp.socketpair()) fp.close(sock);
    await Bun.sleep(5);
    expect(fp.peek(fd, 1)).toBeNull();
    const raw = channels[0] as FdChannel;
    const frames = raw.read(100);
    expect(frames.map(({ msg }) => msg.prefix)).toEqual(["prefix", "other"]);
    for (const { fds } of frames) for (const received of fds) fp.close(received);
    client.bell.send({ t: "ack", id: frames[0]?.msg.id });
    while (client.pending === 2 && Date.now() < deadline) await Bun.sleep(1);
    expect(client.pending).toBe(1);
    expect(fp.peek(peer, 1)?.length).toBe(0);
    expect(fp.peek(other, 1)).toBeNull();
    client.bell.close();
    expect(client.pending).toBe(0);
    expect(fp.peek(other, 1)?.length).toBe(0);
  } finally {
    client.bell.close();
    for (const ch of channels) ch.close();
    fp.close(peer);
    fp.close(other);
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the control bell delivers an adoption snapshot larger than its Unix send buffer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-bell-"));
  const base = join(dir, "c");
  const raw: FdChannel[] = [];
  const count = 4096;
  const server = await serveControl(base, {
    onRaw: (ch) => void raw.push(ch),
    onBell: (bell) => {
      for (let i = 0; i < count; i++)
        bell.send({ t: "ticket", hash: i.toString(16).padStart(64, "0"), expiresAtMs: Date.now() + 60000 });
      bell.send({ t: "hello" });
    },
  });
  const seen = new Set<string>();
  let hello = false;
  const client = await connectControl(
    base,
    (msg) => {
      if (msg.t === "ticket") seen.add(String(msg.hash));
      if (msg.t === "hello") hello = true;
    },
    () => {},
  );
  try {
    client.bell.send({ t: "hello" });
    const deadline = Date.now() + 1_000;
    while (!hello && Date.now() < deadline) await Bun.sleep(5);
    expect(hello).toBe(true);
    expect(seen.size).toBe(count);
  } finally {
    client.bell.close();
    for (const ch of raw) ch.close();
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a busy owner receives a bounded window, then one queued fd per receipt in order", async () => {
  const fp = await loadFdPass();
  const dir = mkdtempSync(join(tmpdir(), "bj-window-"));
  const channels: FdChannel[] = [];
  const base = join(dir, "w");
  const server = await serveControl(base, {
    onRaw: (ch) => void channels.push(ch),
    onBell(bell, msg) {
      if (msg.t === "ack") bell.send({ t: "received", id: msg.id });
    },
  });
  const client = await connectControl(
    base,
    () => {},
    () => {},
  );
  const peers: number[] = [];
  try {
    for (let i = 0; i < 10; i++) {
      const [peer, fd] = fp.socketpair();
      peers.push(peer);
      client.handoff(String(i), fd);
    }
    const until = Date.now() + 1_000;
    while (!channels.length && Date.now() < until) await Bun.sleep(1);
    const raw = channels[0] as FdChannel;
    const take = () =>
      raw.read(100).map(({ msg, fds }) => {
        for (const fd of fds) fp.close(fd);
        return msg;
      });
    const first = take();
    expect(first.map((msg) => msg.prefix)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
    expect(client.canHandoff(16 * 1024 * 1024)).toBe(false);
    client.bell.send({ t: "ack", id: first[4]?.id });
    while (client.pending === 10 && Date.now() < until) await Bun.sleep(1);
    expect(take().map((msg) => msg.prefix)).toEqual(["8"]);
    client.bell.close();
    expect(client.pending).toBe(0);
    for (const peer of peers) expect(fp.peek(peer, 1)?.length).toBe(0);
  } finally {
    client.bell.close();
    for (const peer of peers) fp.close(peer);
    for (const ch of channels) ch.close();
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bell wakes the owner while a raw frame larger than the Unix send buffer is in progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bj-raw-"));
  const base = join(dir, "r");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {serveControl} from "./owner-wire.ts";
    let channel;
    const drain=()=> {
      for (const {msg} of channel?.read(0)??[]) {
        if(msg.t==="large") process.stdout.write(msg.payload);
      }
    };
    await serveControl(process.env.BASE,{onRaw(ch){channel=ch;drain();Bun.write(process.env.BASE+".accepted","ok");},onBell(){drain();}});
    await Bun.write(process.env.BASE+".ready","ok");
  `,
    ],
    {
      cwd: join(import.meta.dir, "../src"),
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, BASE: base },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  try {
    const until = Date.now() + 2000;
    while (!(await Bun.file(`${base}.ready`).exists()) && Date.now() < until) await Bun.sleep(5);
    const client = await connectControl(
      base,
      () => {},
      () => {},
    );
    const payload = "a".repeat(65536);
    try {
      const accepted = Bun.file(`${base}.accepted`);
      while (!(await accepted.exists()) && Date.now() < until) await Bun.sleep(5);
      expect(await accepted.exists()).toBe(true);
      client.post({ t: "large", payload });
      const reader = child.stdout.getReader();
      let reply = "";
      while (reply.length < payload.length) {
        const { value, done } = await reader.read();
        if (done) break;
        reply += new TextDecoder().decode(value);
      }
      expect(reply === payload).toBe(true);
    } finally {
      client.bell.close();
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 6000);

test("a timed-out handoff answers 503 only when never posted; a posted one just drops the agent's copy", async () => {
  const fp = await loadFdPass();
  const dir = mkdtempSync(join(tmpdir(), "bj-time-"));
  const base = join(dir, "c");
  const raw: FdChannel[] = [];
  const control = await serveControl(base, { onRaw: (ch) => void raw.push(ch), onBell() {} });
  const client = await connectControl(
    base,
    () => {},
    () => {},
  );
  const pairs = Array.from({ length: 10 }, () => fp.socketpair());
  try {
    for (const [, fd] of pairs) client.handoff("", fd);
    const deadline = Date.now() + 5800;
    while (client.pending && Date.now() < deadline) await Bun.sleep(10);
    expect(client.pending).toBe(0);
    const frames = raw.flatMap((ch) => ch.read());
    const posted = new Set(frames.map(({ msg }) => msg.id));
    for (const { fds } of frames) for (const fd of fds) fp.close(fd);
    expect(posted.size).toBe(8);
    const answered: string[] = [];
    for (const [peer] of pairs) {
      const got = fp.recv(peer, 4096, 100);
      // Every copy is closed by now, so a null (still open) would mean the agent leaked its fd.
      expect(got).not.toBeNull();
      const response = Buffer.from(got?.payload ?? []).toString();
      // The owner may already be writing to a posted socket, so the agent must add no bytes: plain EOF.
      if (response === "") continue;
      expect(response).toStartWith("HTTP/1.1 503");
      const { error } = JSON.parse(response.split("\r\n\r\n")[1] ?? "");
      expect(error).toMatchObject({
        code: "service_unavailable",
        reason: "owner_handoff_timeout",
        retryable: true,
      });
      expect(posted.has(error.requestId)).toBe(false);
      answered.push(error.requestId);
    }
    expect(answered.length).toBe(pairs.length - posted.size);
  } finally {
    client.bell.close();
    for (const [peer] of pairs) fp.close(peer);
    for (const ch of raw) ch.close();
    control.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 7000);
