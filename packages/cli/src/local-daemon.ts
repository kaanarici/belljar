// SPDX-License-Identifier: Apache-2.0
// The private daemon that `browse` starts for itself. The Python and Go clients start and find it by the same files.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HTTP_V1_ROUTES,
  ignored,
  ignoredSettings,
  isProcessAlive,
  messageOf,
  readSecretFile,
  selfCommand,
  writeAtomicPrivateFile,
} from "@belljar/contracts";
import { isProcessGroupAlive, signalProcessGroup } from "@belljar/engine";

import { validateRemoteEndpointUrl } from "@belljar/sdk/internal";
import {
  CliError,
  type Command,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_REFUSED,
  type Flags,
  flag,
  option,
} from "./command.ts";
import { readIfThere, until, withLock } from "./lock.ts";
import { SavedSessions } from "./saved-sessions.ts";

const LOCK_LIMIT_MS = 20_000;
const START_LIMIT_MS = 15_000;
const LOOK_AGAIN_MS = 40;
/** A daemon takes up to 10 s to end the sessions of its owners. */
const STOP_LIMIT_MS = 13_000;
const KILL_LIMIT_MS = 2_000;
const IDLE_MS = 60_000;

/** Where this user's daemon and sessions are kept. */
export function runtimeDir(): string {
  const given = (name: string) => process.env[name]?.trim();
  const [dir, home, xdg] = ["BELLJAR_RUNTIME_DIR", "BELLJAR_HOME", "XDG_RUNTIME_DIR"].map(given);
  if (dir || home) return dir || join(home ?? "", "run");
  return xdg ? join(xdg, "belljar") : join(homedir(), ".belljar", "run");
}

export interface Server {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly isLocal: boolean;
}
interface Locator {
  readonly url: string;
  readonly pid: number;
  readonly startedAtMs: number;
  readonly settings?: Readonly<Record<string, string>>;
}

/** Python and Go say the same. */
const ignoredSetting = (name: string) =>
  `Your private Belljar server already runs, and was started without this ${name}, so it would ignore it. "belljar daemon stop" ends it and its sessions, and the next one follows it. To keep both, set BELLJAR_RUNTIME_DIR to another folder`;

export class LocalDaemon {
  readonly #dir = runtimeDir();
  readonly #locator = join(this.#dir, "daemon.json");
  readonly #key = join(this.#dir, "daemon.key");
  readonly #owners = join(this.#dir, "o");

  /** What the last one wrote down when it had started. */
  get last(): Locator | undefined {
    return JSON.parse(readIfThere(this.#locator) ?? "null") ?? undefined;
  }
  /** Its process number may belong to another program by now, so it has to answer, too. */
  async running(): Promise<Locator | undefined> {
    const { last } = this;
    if (!last || !isProcessAlive(last.pid)) return undefined;
    const health = await fetch(`${last.url}${HTTP_V1_ROUTES.health}`, { redirect: "error" }).catch(
      ignored("local daemon"),
    );
    return health?.ok ? last : undefined;
  }

  /** Sessions with processes of their own, which the next daemon takes over. */
  get #hasOwners(): boolean {
    return existsSync(this.#owners) && readdirSync(this.#owners).some((name) => name.endsWith(".json"));
  }
  /** Whether there is anything left that could know a session. */
  async isGone(): Promise<boolean> {
    return !this.#hasOwners && !(await this.running());
  }

  #alone<T>(work: () => Promise<T>): Promise<T> {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    chmodSync(this.#dir, 0o700);
    return withLock(join(this.#dir, "daemon.lock"), LOCK_LIMIT_MS, work);
  }

  /** The one that runs, or a new one. For a new session it has to follow the variables that are set here. */
  connect({ isForNew = false } = {}): Promise<Server> {
    return this.#alone(async () => {
      // Sessions that outlive a daemon know the next one by the same key.
      if (!existsSync(this.#key))
        writeAtomicPrivateFile(this.#key, `belljar_local_${randomBytes(24).toString("base64url")}\n`);
      const running = await this.running();
      const [ignored] = isForNew ? ignoredSettings(running?.settings, process.env) : [];
      if (ignored) throw new CliError("setting_ignored", ignoredSetting(ignored), EXIT_REFUSED);
      const { url } = running ?? (await this.#start());
      return { endpoint: url, apiKey: readSecretFile(this.#key), isLocal: true };
    });
  }

  async #start(): Promise<Locator> {
    const idleMs = Number(process.env.BELLJAR_DAEMON_IDLE_MS);
    const hasOwners = process.env.BELLJAR_SESSION_OWNERS === "1" || this.#hasOwners;
    const flags = {
      host: "127.0.0.1",
      port: 0,
      backend: "local",
      "warm-pool": 0,
      "idle-shutdown-ms": idleMs > 0 ? idleMs : IDLE_MS,
      "api-key-file": this.#key,
      "locator-file": this.#locator,
      "journal-db": join(this.#dir, "daemon-journal.sqlite"),
      ...(hasOwners && { "owner-dir": this.#owners }),
    };
    const [program = "", ...args] = [...selfCommand(), "daemon", "--allow-loopback-egress"];
    for (const [name, value] of Object.entries(flags)) args.push(`--${name}=${value}`);
    rmSync(this.#locator, { force: true });
    const log = join(this.#dir, "daemon.log");
    const out = openSync(log, "w", 0o600);
    const child = spawn(program, args, {
      detached: true,
      stdio: ["ignore", "ignore", out],
      env: process.env,
    });
    closeSync(out);
    child.unref();
    for (const deadline = Date.now() + START_LIMIT_MS; Date.now() < deadline; ) {
      const started = await this.running();
      if (started) return started;
      if (child.exitCode !== null)
        throw new Error(`Your private Belljar server ended at once. ${readFileSync(log, "utf8").trim()}`);
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
    child.kill("SIGKILL");
    throw new Error(
      `Your private Belljar server did not start in ${START_LIMIT_MS / 1000} s. Its log: ${log}`,
    );
  }

  /** Ends it and its sessions. */
  stop(): Promise<{ stopped: boolean; stale: boolean; pid?: number; forced?: boolean; ended: string[] }> {
    return this.#alone(async () => {
      const { pid } = (await this.running()) ?? {};
      const stale = !pid && this.last !== undefined;
      let forced: boolean | undefined;
      if (pid) {
        const isGone = () => !isProcessAlive(pid) && !isProcessGroupAlive(pid);
        process.kill(pid, "SIGTERM");
        forced = !(await until(isGone, STOP_LIMIT_MS));
        if (forced) signalProcessGroup(pid);
        await until(isGone, KILL_LIMIT_MS);
      }
      rmSync(this.#locator, { force: true });
      const saved = new SavedSessions(this.#dir);
      const ended = saved.list().flatMap(({ name, session }) => (session?.isLocal ? [name] : []));
      for (const name of ended) saved.write(name, { isLost: true });
      return { stopped: pid !== undefined, stale, pid, forced, ended };
    });
  }
}

export const LOCAL_DAEMON: Command = {
  usage: "daemon <status|stop> [--json]",
  summary: "Inspect or stop the private local daemon auto-started by `belljar browse`.",
  takes: [1, 1],
  options: { json: flag("Emit JSON output") },
  async run([action]) {
    const daemon = new LocalDaemon();
    if (action === "stop") {
      const { ended, ...stopped } = await daemon.stop();
      const was = `Local daemon was not running${stopped.stale ? "; removed stale locator" : ""}`;
      const lost = ended.length ? `. Sessions that ended with it: ${ended.join(", ")}` : "";
      const text = stopped.stopped
        ? `Stopped local daemon (pid=${stopped.pid}${stopped.forced ? ", forced" : ""})${lost}`
        : was;
      return { payload: { ok: true, ...stopped, endedSessions: ended }, text };
    }
    const found = await daemon.running();
    const { last } = daemon;
    const dir = runtimeDir();
    const liveSessions = new SavedSessions(dir)
      .list()
      .filter(({ session }) => session?.isLocal && session.deadlineMs > Date.now()).length;
    const upS = Math.round((Date.now() - (found?.startedAtMs ?? 0)) / 1000);
    const text = found
      ? `Local daemon running (pid=${found.pid}, url=${found.url}, up ${upS}s, ${liveSessions} live session(s))`
      : `Local daemon not running${last ? ` (stale locator in ${dir})` : ""}`;
    const about = { pid: last?.pid, url: last?.url, startedAtMs: last?.startedAtMs, liveSessions };
    return {
      payload: { ok: true, running: !!found, stale: !found && !!last, runtimeDir: dir, ...about },
      text,
      exitCode: found ? EXIT_OK : EXIT_ERROR,
    };
  },
};

export const SERVER_OPTIONS = {
  endpoint: option("<url>", "Remote daemon or router (or BELLJAR_ENDPOINT; default: the local daemon)"),
  "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
};

export function remoteServer(flags: Flags, endpoint: string): Server {
  const { origin } = validateRemoteEndpointUrl(endpoint);
  const file = flags.text("api-key-file", "BELLJAR_API_KEY_FILE");
  const key = file ? readSecretFile(file, { label: "API key" }) : process.env.BELLJAR_API_KEY;
  if (key?.trim()) return { endpoint: origin, apiKey: key.trim(), isLocal: false };
  throw new Error(
    "Remote --endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY (never pass API keys in argv)",
  );
}
/** The server that `--endpoint` or BELLJAR_ENDPOINT names, if one does. */
export function namedServer(flags: Flags): Server | undefined {
  const endpoint = flags.text("endpoint", "BELLJAR_ENDPOINT");
  return endpoint ? remoteServer(flags, endpoint) : undefined;
}
/** That one, or else this user's own daemon. */
export async function serverFor(flags: Flags): Promise<Server> {
  try {
    return namedServer(flags) ?? (await new LocalDaemon().connect({ isForNew: true }));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("endpoint_unavailable", messageOf(error), EXIT_REFUSED);
  }
}
