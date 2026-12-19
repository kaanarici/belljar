// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a successor sweeps dead sockets and lets an accepted health request finish on the retiring agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-front-"));
  const dir = join(root, "o");
  const locator = join(root, "locator");
  const agents: Bun.Subprocess[] = [];
  const path = (pid: number) => join(dir, `g${pid}.h`);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    BELLJAR_DAEMON_API_KEY: crypto.randomUUID(),
    BELLJAR_AGENT_DEBUG: "1",
  };
  const cmd = [
    process.execPath,
    join(import.meta.dir, "../src/main.ts"),
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--backend",
    "local",
    "--warm-pool",
    "0",
    "--owner-dir",
    dir,
  ];
  async function start() {
    const child = Bun.spawn([...cmd, "--locator-file", locator], {
      env,
      stdout: "ignore",
      stderr: "inherit",
    });
    agents.push(child);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(locator)) {
        const info = JSON.parse(readFileSync(locator, "utf8")) as { pid: number; url: string };
        if (info.pid === child.pid) return { child, url: info.url };
      }
      await Bun.sleep(5);
    }
    throw new Error("agent did not announce itself");
  }
  try {
    const killed = await start();
    const unrelated = path(2_000_000_000);
    writeFileSync(unrelated, "preserve");
    killed.child.kill("SIGKILL");
    await killed.child.exited;
    expect(existsSync(path(killed.child.pid))).toBe(true);
    const old = await start();
    const bytes: string[] = [];
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: Number(new URL(old.url).port),
      socket: { data: (_, buf) => void bytes.push(buf.toString()) },
    });
    socket.write("GET /v1/health HTTP/1.1\r\nHost: localhost\r\n");
    const probe = await fetch(`${old.url}/v1/health`, { keepalive: false });
    expect(await probe.json()).toMatchObject({ state: "accepting" });
    // A real owner slot can also match the legacy a<pid>.h pattern. Its endpoint must survive.
    const slot = "a5000000";
    const owner = Bun.spawn([...cmd, "--owner-slot", slot, "--public-origin", old.url], {
      env,
      stdout: "ignore",
      stderr: "inherit",
    });
    agents.push(owner);
    const readyBy = Date.now() + 2_000;
    // A record announces startup. The private listener announces HTTP readiness.
    while (!existsSync(join(dir, `${slot}.h`)) && Date.now() < readyBy) await Bun.sleep(5);
    expect(existsSync(join(dir, `${slot}.json`))).toBe(true);
    const ownerHealth = async () => {
      const response = await fetch(`${old.url}/v1/health`, {
        unix: join(dir, `${slot}.h`),
        keepalive: false,
      });
      return response.json();
    };
    expect(await ownerHealth()).toMatchObject({ state: "accepting" });
    // Another owner may have bound but not published a record on a rolling upgrade.
    const starting = join(dir, "a7000000.h");
    const socketOnly = Bun.listen({ unix: starting, socket: { data() {} } });
    const successor = await start().finally(() => {
      try {
        expect(existsSync(starting)).toBe(true);
      } finally {
        socketOnly.stop(true);
      }
    });
    expect(await ownerHealth()).toMatchObject({ state: "accepting" });
    expect(successor.url).toBe(old.url);
    socket.write("Connection: close\r\n\r\n");
    expect(await old.child.exited).toBe(0);
    socket.end();
    const log = readFileSync(join(dir, "agent.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(log).toContainEqual(
      expect.objectContaining({ pid: old.child.pid, event: "retire", unsettled: 1 }),
    );
    expect(bytes.join("")).toContain("HTTP/1.1 200");
    expect(bytes.join("")).toContain('"state":"accepting"');
    expect(existsSync(path(killed.child.pid))).toBe(false);
    expect(existsSync(path(old.child.pid))).toBe(false);
    expect(existsSync(path(successor.child.pid))).toBe(true);
    successor.child.kill("SIGTERM");
    expect(await successor.child.exited).toBe(0);
    expect(existsSync(path(successor.child.pid))).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toBe("preserve");
  } finally {
    for (const agent of agents) {
      if (agent.exitCode === null && !agent.signalCode) agent.kill("SIGKILL");
      await agent.exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("idle unauthenticated connections past the pending cap get an immediate 503 and free routing once they leave", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-front-cap-"));
  const locator = join(root, "locator");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    BELLJAR_DAEMON_API_KEY: crypto.randomUUID(),
    BELLJAR_AGENT_MAX_PENDING_CONNECTIONS: "2",
  };
  const agent = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/main.ts"),
      ...["--host", "127.0.0.1", "--port", "0", "--backend", "local", "--warm-pool", "0"],
      ...["--owner-dir", join(root, "o"), "--locator-file", locator],
    ],
    { env, stdout: "ignore", stderr: "inherit" },
  );
  const idle: Bun.Socket[] = [];
  try {
    const deadline = Date.now() + 5_000;
    while (!existsSync(locator) && Date.now() < deadline) await Bun.sleep(5);
    const { url } = JSON.parse(readFileSync(locator, "utf8")) as { url: string };
    const port = Number(new URL(url).port);
    for (let i = 0; i < 2; i++) {
      idle.push(await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }));
    }
    await Bun.sleep(50);
    const refused = await fetch(`${url}/v1/health`, { keepalive: false });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { reason: "front_connections_full" } });
    idle.pop()?.end();
    await Bun.sleep(50);
    const ok = await fetch(`${url}/v1/health`, { keepalive: false });
    expect(await ok.json()).toMatchObject({ state: "accepting" });
  } finally {
    for (const socket of idle) socket.end();
    agent.kill("SIGTERM");
    await agent.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
