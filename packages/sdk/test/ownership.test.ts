// SPDX-License-Identifier: Apache-2.0
// Every client, on a network that really cuts connections: a session that was made is in the caller's hands or
// gone, and what was asked for and not answered is never called a failure.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { messageOf } from "@belljar/contracts";
import { Daemon, KEY, until } from "../../daemon/test/harness.ts";
import {
  type BrowserSession,
  createBrowser,
  EncryptedProfileStore,
  type OpenSessionOptions,
} from "../src/index.ts";
import { type Asked, type Loss, LossyNetwork } from "./lossy-network.ts";

type Word = "open" | "open-briefly" | "act" | "act-cancelled" | "end" | "end-cancelled" | "close";
interface Said {
  readonly ok?: boolean;
  readonly error?: string;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly isCancelled?: boolean;
}
interface Client {
  tell(word: Word): Promise<Said>;
  stop(): Promise<void>;
}

const CREATE = "POST /v1/leases";
const ATTACH = "POST /v1/leases/:id/control";
const STATUS = "GET /v1/leases/:id";
const END = "DELETE /v1/leases/:id";
const ACT = "POST /v1/leases/:id/ops";
const SDKS = resolve(import.meta.dir, "../../../sdks");
const dir = mkdtempSync(join(tmpdir(), "belljar-ownership-"));
const goDriver = join(dir, "driver");
beforeAll(() => {
  const args = ["build", "-o", goDriver, "./testdata/ownership"];
  const built = spawnSync("go", args, { cwd: join(SDKS, "go"), encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr);
}, 300_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function typescript(endpoint: string): Client {
  const browser = createBrowser({ endpoint, apiKey: KEY });
  let session: BrowserSession | undefined;
  const press = (signal?: AbortSignal) => session?.act({ op: "press", key: "Enter" }, { signal });
  const does: Partial<Record<Word, () => Promise<unknown> | undefined>> = {
    open: async () => {
      session = await browser.open({ allow: [] });
    },
    act: () => press(),
    "act-cancelled": () => press(AbortSignal.abort()),
    end: () => session?.close(),
    close: () => browser.close(),
  };
  return {
    tell: async (word) => {
      try {
        await does[word]?.();
        return { ok: true };
      } catch (error) {
        const { code, retryable = false } = error as { code?: string; retryable?: boolean };
        return {
          error: messageOf(error),
          code: code?.toLowerCase(),
          retryable,
          isCancelled: code === "aborted",
        };
      }
    },
    stop: async () => {},
  };
}

function driven(command: string, args: string[], env: Record<string, string> = {}): Client {
  const stdio = ["pipe", "pipe", "inherit"] as const;
  const process_ = spawn(command, args, { env: { ...process.env, ...env }, stdio: [...stdio] });
  const { stdin, stdout } = process_;
  if (!stdin || !stdout) throw new Error("no pipes");
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  return {
    tell: async (word) => {
      stdin.write(`${word}\n`);
      return JSON.parse((await lines.next()).value ?? "{}");
    },
    stop: async () => {
      stdin.end();
      if (process_.exitCode === null) await once(process_, "exit");
    },
  };
}
const python = (endpoint: string) =>
  driven("python3", ["-B", join(SDKS, "python/tests/ownership_driver.py"), endpoint, KEY], {
    PYTHONPATH: join(SDKS, "python/src"),
  });
const go = (endpoint: string) => driven(goDriver, [endpoint, KEY]);

/** A daemon, a network in front of it and a client behind that. */
async function setUp(connect: (endpoint: string) => Client) {
  const daemon = new Daemon();
  const network = new LossyNetwork(`http://127.0.0.1:${daemon.server.port}`);
  const client = connect(await network.up());
  return {
    daemon,
    network,
    tell: client.tell,
    /** Loses the first `times` of these. */
    lose(what: NonNullable<Loss>, route: string, times = 1) {
      let left = times;
      network.lose = (asked: Asked) => (asked.route === route && left-- > 0 ? what : undefined);
    },
    async [Symbol.asyncDispose]() {
      await client.stop();
      await network.down();
      await daemon.server.close();
    },
  };
}

describe.each([
  ["TypeScript", typescript],
  ["Python", python],
  ["Go", go],
] as const)("%s", (_name, connect) => {
  test("a create whose first answer was cut off ends in the browser it made", async () => {
    await using it = await setUp(connect);
    it.lose("reply", CREATE);
    expect(await it.tell("open")).toEqual(expect.objectContaining({ ok: true }));
    expect(it.daemon.browsers.calls.acquire).toBe(1);
    const creates = it.network.asked.filter(({ route }) => route === CREATE);
    expect(creates).toHaveLength(2);
    expect(new Set(creates.map(({ key, body }) => `${key} ${body}`)).size).toBe(1);
    expect((await it.tell("close")).ok).toBe(true);
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("a session that cannot be attached to is ended", async () => {
    await using it = await setUp(connect);
    it.lose("request", ATTACH, 99);
    expect((await it.tell("open")).error).toBeDefined();
    expect(it.daemon.browsers.calls.acquire).toBe(1);
    await until(() => it.daemon.browsers.active === 0);
  }, 60_000);

  test("one that was cut off while it started is ended, though its generation has moved on", async () => {
    await using it = await setUp(connect);
    const isUp = Promise.withResolvers<void>();
    it.daemon.browsers.before.ready = () => isUp.promise;
    // Every look at it fails until the client gives up and turns to ending it.
    it.network.lose = ({ route }) => {
      if (route !== STATUS || it.network.times(END)) return undefined;
      isUp.resolve();
      return "reply";
    };
    expect((await it.tell("open")).error).toBeDefined();
    expect((await it.tell("close")).ok).toBe(true);
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("an end whose answer was cut off is asked again", async () => {
    await using it = await setUp(connect);
    await it.tell("open");
    // Bun itself sends a request once more when a kept connection dies.
    it.lose("request", END, 3);
    expect(await it.tell("end")).toEqual(expect.objectContaining({ ok: true }));
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("closing says when a session may still be open, and can be tried again", async () => {
    await using it = await setUp(connect);
    await it.tell("open");
    await it.network.down();
    for (const word of ["end", "close"] as const) expect((await it.tell(word)).error).toBeDefined();
    const said = await it.tell("close");
    expect(said).toMatchObject({ code: "sessions_left_open", retryable: true });
    expect(said.error).toContain([...it.daemon.browsers.leases.keys()][0] as string);
    expect(it.daemon.browsers.active).toBe(1);
    await it.network.up();
    expect((await it.tell("close")).ok).toBe(true);
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("a server that goes away in the middle of it may have done it", async () => {
    await using it = await setUp(connect);
    await it.tell("open");
    it.lose("crash", ACT);
    // The client's own second try is refused, which says nothing about the first.
    expect(await it.tell("act")).toMatchObject({ code: "action_unknown_after_dispatch" });
    await it.network.up();
    it.lose("crash", CREATE);
    const opening = it.tell("open");
    await until(() => it.daemon.browsers.active === 2);
    await Bun.sleep(300);
    await it.network.up();
    expect((await opening).ok).toBe(true);
    expect(it.daemon.browsers.calls.acquire).toBe(2);
    expect((await it.tell("close")).ok).toBe(true);
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("closing the client ends the sessions it opened", async () => {
    await using it = await setUp(connect);
    for (const word of ["open", "open", "close"] as const) expect((await it.tell(word)).ok).toBe(true);
    expect(it.daemon.browsers.calls.acquire).toBe(2);
    expect(it.daemon.browsers.active).toBe(0);
  }, 60_000);

  test("an action whose answer was cut off may have happened, so it is not to be repeated", async () => {
    await using it = await setUp(connect);
    await it.tell("open");
    it.lose("reply", ACT, 3);
    expect(await it.tell("act")).toMatchObject({ code: "action_unknown_after_dispatch", retryable: false });
    // Go itself asks once more, under the same key, so the daemon does it once.
    const keys = it.network.asked.flatMap(({ route, key }) => (route === ACT ? [key] : []));
    expect(new Set(keys).size).toBe(1);
  }, 60_000);
});

describe.each([
  ["TypeScript", typescript],
  ["Go", go],
] as const)("%s", (_name, connect) => {
  test("an action that was cancelled before is never sent", async () => {
    await using it = await setUp(connect);
    await it.tell("open");
    expect(await it.tell("act-cancelled")).toMatchObject({ isCancelled: true });
    expect(it.network.times(ACT)).toBe(0);
  }, 60_000);
});

test("Go: a context that ends does not take the session with it", async () => {
  await using it = await setUp(go);
  await it.tell("open");
  expect((await it.tell("end-cancelled")).ok).toBe(true);
  expect(it.daemon.browsers.active).toBe(0);
  it.network.lose = ({ route }) => (route === ATTACH ? "request" : undefined);
  const { before } = it.daemon.browsers;
  before.ready = () => Bun.sleep(600);
  expect((await it.tell("open-briefly")).error).toBeDefined();
  expect(it.daemon.browsers.calls.acquire).toBe(2);
  await until(() => it.daemon.browsers.active === 0);
}, 60_000);

describe("what a session on a server says of itself", () => {
  const store = new EncryptedProfileStore({ masterKey: new Uint8Array(32).fill(7) });
  const on = (daemon: Daemon) =>
    createBrowser({ endpoint: `http://127.0.0.1:${daemon.server.port}`, apiKey: KEY });

  test("what cannot be sent is refused, and a profile it has not got opens nothing", async () => {
    await using daemon = new Daemon({ profiles: store });
    await using browser = on(daemon);
    const cookie = { name: "sid", value: "1", domain: "a.example", path: "/" };
    const data = { cookies: [cookie], origins: [], savedAtMs: 1 };
    store.save({ principalId: "p", profileId: "work", allowedOrigins: ["https://a.example"], data });
    const local: OpenSessionOptions[] = [
      { principalId: "p", profile: { store, profileId: "work", required: true } },
      { upstreamProxy: { url: "http://proxy.example:8080", tier: "isp" } },
      { egressPolicy: { allowPrivateIps: true } },
    ];
    for (const options of local)
      await expect(browser.open({ allow: [], ...options })).rejects.toMatchObject({
        code: "unsupported_remote_operation",
      });
    const profile = { profileId: "work" };
    await expect(browser.open({ allow: [], profile })).rejects.toMatchObject({ reason: "profile_not_found" });
    expect(daemon.browsers.calls.acquire).toBe(0);
  });
});

test("TypeScript: an action that is cancelled once it was sent is said to be unknown", async () => {
  await using daemon = new Daemon();
  const network = new LossyNetwork(`http://127.0.0.1:${daemon.server.port}`);
  const browser = createBrowser({ endpoint: await network.up(), apiKey: KEY });
  const session = await browser.open({ allow: [] });
  const stop = new AbortController();
  network.lose = ({ route }) => {
    if (route === ACT) stop.abort();
    return undefined;
  };
  const { signal } = stop;
  await expect(session.act({ op: "press", key: "Enter" }, { signal })).rejects.toMatchObject({
    code: "ACTION_UNKNOWN_AFTER_DISPATCH",
    verb: "act",
  });
  await expect(session.goto("https://a.example", { signal })).rejects.toMatchObject({
    code: "aborted",
    message: "navigation_aborted",
  });
  await expect(session.snapshot({ signal })).rejects.toMatchObject({ code: "aborted" });
  await expect(session.run([], { signal })).rejects.toMatchObject({ code: "aborted" });
  expect(network.times(ACT)).toBe(1);
  await browser.close();
  await network.down();
});
