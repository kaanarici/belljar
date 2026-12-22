// SPDX-License-Identifier: Apache-2.0
// The CLI in this process, on a daemon with made-up browsers, and what stands between the two.
import { afterAll } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, KEY } from "../../daemon/test/harness.ts";
import { runCli } from "../src/cli.ts";

type Env = Readonly<Record<string, string | undefined>>;
function setEnv(env: Env): Env {
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(env))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  return before;
}

/** Runs one command here, and keeps what it prints. */
export async function run(args: readonly string[], env: Env = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  const before = setEnv(env);
  console.log = console.error = (...said: unknown[]) => lines.push(said.map(String).join(" "));
  try {
    return { code: await runCli(args), out: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error });
    setEnv(before);
  }
}

/** Runs one in a process of its own, as it has to be to start a daemon or to read what is piped in. */
export async function spawned(args: readonly string[], env: Env = {}, input = "") {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { ...process.env, ...env },
    stdin: new Blob([input]),
    ...{ stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL" },
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export interface Passed {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  // biome-ignore lint/suspicious/noExplicitAny: tests read whatever was sent
  readonly body: any;
}

/** Hands requests on to a daemon, unless the test has an answer of its own, or lets the daemon's get lost. */
export class Relay {
  readonly passed: Passed[] = [];
  instead: (request: Passed) => Response | "lost" | undefined = () => undefined;
  readonly #server = http.createServer(async (req, res) => {
    const { method = "GET", url: path = "/", headers } = req;
    const raw = Buffer.concat(await Array.fromAsync(req));
    const isJson = headers["content-type"] === "application/json";
    const request = { method, path, headers, body: isJson ? JSON.parse(raw.toString()) : raw };
    this.passed.push(request);
    const instead = this.instead(request);
    const { host: _, connection: __, ...kept } = headers;
    const init = { method, headers: kept as Record<string, string>, body: raw.length ? raw : undefined };
    const reply =
      instead instanceof Response ? instead : await fetch(`${this.daemon.server.origin}${path}`, init);
    if (instead === "lost") return req.socket.destroy();
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  });
  constructor(readonly daemon: Daemon) {}

  async start(): Promise<string> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  /** The requests whose path ends so. */
  to = (end: string) => this.passed.filter(({ path }) => (path.split("?")[0] ?? "").endsWith(end));
  op = (name: string) => this.to("/ops").filter(({ body }) => body.op === name);
  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

/** Every reply about a session says how the page is now. */
export const META = { latestSnapshotId: 3, humanInteractionSeq: 1, turn: 2, handoffState: "active" };
export const SITE = "https://a.test/";
type Ops = Readonly<Record<string, unknown>>;

/** Answers commands about the page as one would that does what it is told. */
export const page =
  (ops: Ops = {}): Relay["instead"] =>
  ({ path, body }) => {
    if (!path.endsWith("/ops")) return undefined;
    const { op, args } = body;
    const { step } = args;
    const usual: Ops = {
      goto: { finalUrl: args.url, status: 200, navMs: 5, receipt: { outcome: "ok", url: args.url } },
      act: step && { ok: true, op: step.op, effect: "confirmed", url: SITE, evidence: {} },
    };
    const value = { ...usual, ...ops }[op];
    if (value instanceof Response || value === undefined) return value;
    return Response.json({ value: typeof value === "function" ? value(args) : value, meta: META });
  };

/** `belljar browse` with folders of its own, on a daemon behind a relay. */
export class Browse {
  readonly dir = mkdtempSync(join(tmpdir(), "belljar-browse-"));
  readonly daemon = new Daemon();
  readonly relay = new Relay(this.daemon);
  endpoint = "";

  static async start(ops?: Ops): Promise<Browse> {
    const browse = new Browse();
    writeFileSync(join(browse.dir, "key"), KEY, { mode: 0o600 });
    await browse.daemon.server.ready;
    browse.endpoint = await browse.relay.start();
    browse.relay.instead = page(ops);
    return browse;
  }
  saved = (name = "default") => join(this.dir, "run", "sessions", `${name}.json`);
  /** What is remembered of a session. */
  kept = (name?: string) =>
    existsSync(this.saved(name)) && JSON.parse(readFileSync(this.saved(name), "utf8"));

  text = (args: readonly string[], env: Env = {}) => {
    const own = {
      BELLJAR_RUNTIME_DIR: join(this.dir, "run"),
      BELLJAR_ENDPOINT: this.endpoint,
      BELLJAR_API_KEY_FILE: join(this.dir, "key"),
    };
    return run(["browse", ...args], { ...own, ...env });
  };
  // biome-ignore lint/suspicious/noExplicitAny: tests read whatever a command prints
  json = async (args: readonly string[], env?: Env): Promise<any> => {
    const { code, out } = await this.text([...args, "--json"], env);
    return { code, ...JSON.parse(out), exit: code };
  };
  open = (...flags: string[]) => this.json(["open", SITE, ...flags]);

  async [Symbol.asyncDispose](): Promise<void> {
    this.relay.close();
    await this.daemon.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A folder for the tests of one file. */
export function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "belljar-cli-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
