// SPDX-License-Identifier: Apache-2.0
// Loses no work and tells no lies while parts of it die: agents send forms, each once, through two routers on
// one Postgres and three daemons, while everything is killed, frozen and cut off at random. Linux with Docker;
// routed sessions never reach the host itself, so the site needs a public-looking address bound on it:
//   sudo ip addr add 1.2.3.4/32 dev lo && bun scripts/self-host/storm.ts --site-ip 1.2.3.4 [--seed 7]
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { createBrowser } from "@belljar/sdk";
import type { Subprocess } from "bun";
import { apply, received, startSite } from "./job.ts";

const TTL_MS = 60_000;
const AGENTS_PER_CLIENT = 4;
type Verdict = "done" | "not sent" | "may have happened";
interface Said {
  readonly job: string;
  /** Left out when the job begins. */
  readonly verdict?: Verdict;
  readonly leaseId?: string;
  readonly error?: string;
}

// A client: agents that do one job after the other, and say on stdout what they were told.
if (process.argv[2] === "client") {
  const [, , , name, endpoint, origin = "", jobs] = process.argv;
  const browser = createBrowser({ endpoint, apiKey: process.env.BELLJAR_API_KEY });
  const say = (said: Said) => writeSync(1, `${JSON.stringify(said)}\n`);
  let next = 0;
  const attempt = async (job: string): Promise<Said> => {
    let step = "";
    let leaseId: string | undefined;
    try {
      const session = await browser.open({ allow: [origin], ttlMs: TTL_MS, waitMs: 30_000 });
      ({ leaseId } = session.lease);
      say({ job, leaseId });
      try {
        await apply(session, origin, job, (done) => {
          step = done;
        });
        return { job, leaseId, verdict: "done" };
      } finally {
        await session.close("completed").catch(() => {});
      }
    } catch (error) {
      const { code = "", name, message } = error as Error & { code?: string };
      // Only a click sends the form. After one that worked, no news of it is no news.
      const isUnknown = step === "click" || (step === "fill" && code === "ACTION_UNKNOWN_AFTER_DISPATCH");
      const verdict = isUnknown ? "may have happened" : step === "confirm" ? "done" : "not sent";
      return { job, leaseId, verdict, error: `${step || "open"}: ${name} ${code} ${message}`.slice(0, 300) };
    }
  };
  const agent = async () => {
    while (next < Number(jobs)) {
      const job = `${name}-${next++}`;
      say({ job });
      let said = await attempt(job);
      // What was not sent is sent again: if that was a lie, the site gets it twice.
      for (let tries = 1; said.verdict === "not sent" && tries < 10; tries++) {
        say({ job, leaseId: said.leaseId, error: said.error });
        await Bun.sleep(500 * tries);
        said = await attempt(job);
      }
      say(said);
    }
  };
  await Promise.all(Array.from({ length: AGENTS_PER_CLIENT }, agent));
  await browser.close().catch(() => {});
  process.exit(0);
}

const { values } = parseArgs({
  options: {
    "site-ip": { type: "string" },
    seed: { type: "string", default: `${randomBytes(3).readUIntBE(0, 3)}` },
    clients: { type: "string", default: "9" },
    sessions: { type: "string", default: "1000" },
    laps: { type: "string", default: "10" },
    minutes: { type: "string", default: "12" },
    keep: { type: "boolean", default: false },
  },
});
const { seed } = values;
console.log(`seed ${seed}`);
let state = Number(seed);
/** Mulberry32: the same seed breaks the same things in the same order. */
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const between = (low: number, high: number) => low + random() * (high - low);
const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(random() * list.length)];

// Short: Chrome keeps a socket below it, and a socket's path may not be long.
const dir = mkdtempSync(join(tmpdir(), "bjs-"));
const temp = join(dir, "t");
mkdirSync(temp);
const secret = () => randomBytes(24).toString("hex");
const file = (name: string, content: string) => {
  writeFileSync(join(dir, name), content, { mode: 0o600 });
  return join(dir, name);
};
const apiKey = `belljar_sk_${secret()}`;
const freePort = async () => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
};
const until = async (what: string, ms: number, isSo: () => unknown) => {
  for (const end = Date.now() + ms; !(await isSo()); await Bun.sleep(250))
    if (Date.now() > end) return problems.push(`${what} did not happen within ${ms / 1_000} s`);
};
const problems: string[] = [];
const isUp = (port: number, path = "readyz") =>
  fetch(`http://127.0.0.1:${port}/${path}`, { signal: AbortSignal.timeout(2_000) }).then(
    ({ ok }) => ok,
    () => false,
  );

/** A process that is started again whenever it dies, as systemd would. */
class Service {
  process!: Subprocess;
  isStopping = false;
  readonly #log: number;
  constructor(
    readonly name: string,
    readonly port: number,
    readonly args: readonly string[],
  ) {
    this.#log = openSync(join(dir, `${name}.log`), "a");
    this.#start();
  }
  #start(): void {
    const command = [process.execPath, join(import.meta.dir, "../../packages/cli/src/cli.ts"), ...this.args];
    const env = { ...process.env, TMPDIR: temp, HOME: dir, NODE_DEBUG: process.env.NODE_DEBUG };
    this.process = Bun.spawn([...command, "--port", `${this.port}`], {
      env,
      stdout: this.#log,
      stderr: this.#log,
    });
    const started = this.process;
    void started.exited.then(async (code) => {
      if (this.isStopping) return;
      if (started.signalCode !== "SIGKILL") problems.push(`${this.name} died by itself with ${code}`);
      await Bun.sleep(1_000);
      if (!this.isStopping) this.#start();
    });
  }
  get memoryMiB(): number {
    const [, kib = "0"] =
      /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${this.process.pid}/status`, "utf8")) ?? [];
    return Math.round(Number(kib) / 1_024);
  }
}

/** Connections that can be cut. Goes to the next address when one does not take them, as a load balancer does. */
function wire(ports: readonly number[]) {
  const open = new Set<net.Socket>();
  let turn = 0;
  const server = net.createServer((client) => {
    open.add(client);
    const first = turn++;
    const join = (tried: number) => {
      if (tried === ports.length) return void client.destroy();
      let isTaken = false;
      const upstream = net.connect(ports[(first + tried) % ports.length] ?? 0, "127.0.0.1");
      upstream.on("error", () => {});
      upstream.once("connect", () => {
        isTaken = true;
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      });
      upstream.once("close", () => isTaken || client.destroyed || join(tried + 1));
    };
    client.on("error", () => {});
    client.on("close", () => open.delete(client));
    join(0);
  });
  server.listen(0, "127.0.0.1");
  return {
    server,
    get port() {
      return (server.address() as net.AddressInfo).port;
    },
    cut(share: number) {
      const cut = [...open].filter(() => random() < share);
      for (const socket of cut) socket.destroy();
      return cut.length;
    },
  };
}

const postgres = `belljar-storm-${randomBytes(3).toString("hex")}`;
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const pgPort = await freePort();
docker(
  "run",
  "-d",
  "--name",
  postgres,
  "-e",
  "POSTGRES_HOST_AUTH_METHOD=trust",
  "-p",
  `127.0.0.1:${pgPort}:5432`,
  "postgres:16",
);
const databaseUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
const pgIsUp = () => {
  try {
    return docker("exec", postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-Atc", "select 1") === "1";
  } catch {
    return false;
  }
};
await until("Postgres", 60_000, pgIsUp);

const capacity = secret();
const daemonFlags = ["daemon", "--max-concurrent", "14", "--api-key-file", file("api.key", apiKey)];
const fleetFlags = [
  "--capacity-key-file",
  file("capacity.key", capacity),
  "--router-service-token-file",
  file("service.key", secret()),
];
const nodes = await Promise.all(
  ["n1", "n2"].map(async (name) => {
    const own = [
      "--node-id",
      name,
      "--journal-db",
      join(dir, `${name}-journal.sqlite`),
      "--audit-db",
      join(dir, `${name}-audit.sqlite`),
    ];
    return new Service(name, await freePort(), [...daemonFlags, ...fleetFlags, ...own]);
  }),
);
const ownerDir = join(dir, "o");
const owner = new Service("n3", await freePort(), [
  ...daemonFlags,
  "--node-id",
  "n3",
  "--owner-dir",
  ownerDir,
]);
const daemons = [...nodes, owner];
const nodeWires = nodes.map(({ port }) => wire([port]));
const routerFlags = [
  "router",
  "--nodes",
  nodeWires.map(({ port }, i) => `n${i + 1}=http://127.0.0.1:${port}`).join(","),
  "--database-url-file",
  file("database.url", databaseUrl),
  "--route-secret-file",
  file("route.key", secret()),
  "--api-keys-file",
  file("api-keys", `tenant:key:${apiKey}`),
  "--capacity-key-file",
  join(dir, "capacity.key"),
  "--node-service-token-file",
  join(dir, "service.key"),
];
const routers = await Promise.all(
  ["r1", "r2"].map(
    async (name) => new Service(name, await freePort(), [...routerFlags, "--router-id", name]),
  ),
);
const services = [...daemons, ...routers];
process.on("exit", () => {
  for (const service of services) service.process.kill("SIGKILL");
});
await Promise.all(
  services.map(({ name, port }) => until(`${name} was ready, which`, 60_000, () => isUp(port))),
);

const front = wire(routers.map(({ port }) => port));
const ownerFront = wire([owner.port]);
const site = startSite(values["site-ip"]);

const begun = new Set<string>();
const told = new Map<string, Said>();
const opened = new Set<string>();
const errors = new Map<string, number>();
const clients = new Set<Subprocess>();
let clientCount = 0;
let isOver = false;
async function runClient(slot: number, jobs = Number.MAX_SAFE_INTEGER): Promise<void> {
  // Every third client talks to the daemon whose sessions outlive it.
  const { port } = slot % 3 === 2 ? ownerFront : front;
  const args = [`c${++clientCount}`, `http://127.0.0.1:${port}`, site.url.origin, `${jobs}`];
  const client = Bun.spawn([process.execPath, import.meta.path, "client", ...args], {
    env: { ...process.env, BELLJAR_API_KEY: apiKey },
    stdout: "pipe",
    stderr: "inherit",
  });
  clients.add(client);
  for await (const line of createInterface({ input: Readable.fromWeb(client.stdout as never) })) {
    const said = JSON.parse(line) as Said;
    begun.add(said.job);
    if (said.leaseId) opened.add(said.leaseId);
    if (said.verdict) told.set(said.job, said);
    if (said.error) {
      const kind = said.error.replace(/[0-9a-f-]{8,}/g, "…").slice(0, 160);
      errors.set(kind, (errors.get(kind) ?? 0) + 1);
    }
  }
  await client.exited;
  clients.delete(client);
}

/** Processes whose command line has this in it, by id. */
const running = (what: string, isWanted = (_line: string) => true): number[] => {
  try {
    const lines = execFileSync("pgrep", ["-af", "--", what], { encoding: "utf8" }).split("\n");
    return lines.flatMap((line) => (line && isWanted(line) ? [Number.parseInt(line, 10)] : []));
  } catch {
    return [];
  }
};
const chromes = () => running(`--user-data-dir=${temp}`, (line) => !line.includes("--type="));
const signal = (pid: number | undefined, name: NodeJS.Signals) => {
  try {
    if (pid) process.kill(pid, name);
  } catch {
    // It is gone already.
  }
};
const frozen = new Set<Service>();
let isDatabaseDown = false;
const waiting = new Set<Promise<unknown>>();
const later = (work: Promise<unknown>) => {
  waiting.add(work);
  void work.finally(() => waiting.delete(work));
};
const faults: Record<string, () => string> = {
  "kill a router"() {
    const router = pick(routers);
    signal(router?.process.pid, "SIGKILL");
    return router?.name ?? "";
  },
  "kill a daemon"() {
    const daemon = pick(daemons.filter((one) => !frozen.has(one)));
    signal(daemon?.process.pid, "SIGKILL");
    return daemon?.name ?? "";
  },
  "kill a Chrome"() {
    const pid = pick(chromes());
    signal(pid, "SIGKILL");
    return `${pid ?? "none"}`;
  },
  "kill a session's own process"() {
    const pid = pick(running(ownerDir).filter((one) => one !== owner.process.pid));
    signal(pid, "SIGKILL");
    return `${pid ?? "none"}`;
  },
  "stop Postgres"() {
    if (isDatabaseDown) return "is down";
    isDatabaseDown = true;
    const ms = between(2_000, 10_000);
    const how = random() < 0.5 ? "kill" : "stop";
    docker(how, postgres);
    later(
      Bun.sleep(ms).then(() => {
        docker("start", postgres);
        isDatabaseDown = false;
      }),
    );
    return `${how}, for ${Math.round(ms / 1_000)} s`;
  },
  "freeze a daemon"() {
    const daemon = pick(daemons.filter((one) => !frozen.has(one)));
    if (!daemon || frozen.size) return "one is frozen";
    const { pid } = daemon.process;
    frozen.add(daemon);
    signal(pid, "SIGSTOP");
    later(
      Bun.sleep(20_000).then(() => {
        signal(pid, "SIGCONT");
        frozen.delete(daemon);
      }),
    );
    return daemon.name;
  },
  "cut connections of clients": () => `${front.cut(0.5) + ownerFront.cut(0.5)}`,
  "cut connections between servers": () => `${nodeWires.reduce((sum, one) => sum + one.cut(0.5), 0)}`,
  "kill a client"() {
    const client = pick([...clients]);
    signal(client?.pid, "SIGKILL");
    return `${client?.pid ?? "none"}`;
  },
};

const startedAtMs = Date.now();
const since = () => Math.round((Date.now() - startedAtMs) / 1_000);
const slots = Array.from({ length: Number(values.clients) }, async (_, slot) => {
  while (!isOver) await runClient(slot);
});
const counts = new Map<string, number>();
while (opened.size < Number(values.sessions) || since() < Number(values.minutes) * 60) {
  await Bun.sleep(between(1_000, 8_000));
  const fault = pick(Object.keys(faults)) ?? "";
  const what = faults[fault]?.();
  counts.set(fault, (counts.get(fault) ?? 0) + 1);
  console.log(`${since()} s: ${fault} (${what}); ${opened.size} sessions, ${told.size} jobs`);
  if (since() > 3 * Number(values.minutes) * 60) {
    problems.push("it is much too slow");
    break;
  }
}
// The storm is over. Agents finish what they are at; those still waiting have died with their client.
isOver = true;
await Promise.all(waiting);
await Promise.all(
  services.map(({ name, port }) => until(`${name} came back, which`, 60_000, () => isUp(port))),
);
for (const client of clients) client.kill("SIGKILL");
await Promise.all(slots);
const stormS = since();
console.log(`${stormS} s: calm`);

// Calm laps after the storm: everything works at once, and going on costs no more memory.
const memory: number[][] = [];
for (let lap = 0; lap < Number(values.laps); lap++) {
  const before = told.size;
  await Promise.all(Array.from({ length: 6 }, (_, slot) => runClient(slot, 20)));
  const calm = [...told.values()].slice(before);
  if (calm.length !== 120 || calm.some(({ verdict }) => verdict !== "done"))
    problems.push(
      `after the storm only ${calm.filter(({ verdict }) => verdict === "done").length} of 120 jobs worked`,
    );
  memory.push(services.map(({ memoryMiB }) => memoryMiB));
}

// For a minute after the last session a daemon may still start a spare browser. After that there is none.
await Bun.sleep(61_000);

// What nobody ended ends when its time is up.
await until("every place was free again, which", TTL_MS + 30_000, async () => {
  const headers = { authorization: `Bearer ${capacity}` };
  const active = nodes.map(async ({ port }) => {
    const answer = await fetch(`http://127.0.0.1:${port}/v1/capacity`, { headers });
    return ((await answer.json()) as { activeSlots: number }).activeSlots;
  });
  return (await Promise.all(active)).every((count) => count === 0);
});
await until("every Chrome was gone, which", 15_000, () => chromes().length === 0);
await until("every session's own process was gone, which", 30_000, () => running(ownerDir).length <= 1);
await until("every folder was gone, which", 15_000, () => readdirSync(temp).length === 0);
await until("every session's file was gone, which", 15_000, () =>
  readdirSync(ownerDir).every((name) => !name.endsWith(".json")),
);
const left = readdirSync(temp);
if (left.length) problems.push(`folders left: ${left.slice(0, 5).join(", ")} (${left.length})`);

interface Entry {
  readonly event: string;
  readonly lease_id: string;
}
const CREATED_AND_OVER =
  "SELECT event, lease_id FROM belljar_audit WHERE event IN ('lease.created', 'lease.ended', 'lease.lost')";
/** Every session of a log began once and ended once. */
function checkLog(name: string, entries: readonly Entry[]): Set<string> {
  const of = (isCreated: boolean) => {
    const seen = new Map<string, number>();
    for (const { event, lease_id } of entries)
      if ((event === "lease.created") === isCreated) seen.set(lease_id, (seen.get(lease_id) ?? 0) + 1);
    return seen;
  };
  const [created, over] = [of(true), of(false)];
  const twice = [...created, ...over].filter(([, times]) => times > 1).length;
  const open = [...created.keys()].filter((id) => !over.has(id));
  const unborn = [...over.keys()].filter((id) => !created.has(id));
  if (twice) problems.push(`${name}: ${twice} sessions began or ended twice`);
  if (open.length)
    problems.push(`${name}: ${open.length} of ${created.size} never ended: ${open.slice(0, 3)}`);
  if (unborn.length) problems.push(`${name}: ${unborn.length} ended and never began: ${unborn.slice(0, 3)}`);
  return new Set(created.keys());
}
const sqlite = (path: string): Entry[] => {
  using db = new Database(path, { readonly: true });
  return db.query<Entry, []>(CREATED_AND_OVER).all();
};
const sql = new Bun.SQL(databaseUrl);
// The routers may still be telling of the last ones.
const isAllTold = async () => {
  const [row] = await sql.unsafe(
    "SELECT COUNT(*)::int AS n FROM belljar_audit a WHERE event = 'lease.created' AND NOT EXISTS (SELECT 1 FROM belljar_audit b WHERE b.lease_id = a.lease_id AND b.event IN ('lease.ended', 'lease.lost'))",
  );
  return row.n === 0;
};
await until("every routed session was told to be over, which", 40_000, isAllTold);
const logged = checkLog("the routers' log", await sql.unsafe(CREATED_AND_OVER));
for (const id of checkLog("the log of n3", sqlite(join(ownerDir, "audit.sqlite")))) logged.add(id);
await sql.close();
// A session a daemon began just before a router died, for a client that died too, is only in the daemon's own log.
const orphans = new Set<string>();
for (const { name } of nodes)
  for (const id of checkLog(`the log of ${name}`, sqlite(join(dir, `${name}-audit.sqlite`))))
    if (!logged.has(id)) orphans.add(id);
const unlogged = [...opened].filter((id) => !logged.has(id));
if (unlogged.length) problems.push(`${unlogged.length} sessions are in no log: ${unlogged.slice(0, 3)}`);

const count = (verdict: Verdict) => [...told.values()].filter((said) => said.verdict === verdict).length;
const repeated = [...received].filter(([, times]) => times > 1);
const missing = [...told.values()].filter(({ job, verdict }) => verdict === "done" && !received.has(job));
const lies = [...told.values()].filter(({ job, verdict }) => verdict === "not sent" && received.has(job));
if (repeated.length)
  problems.push(`${repeated.length} forms arrived twice: ${repeated.slice(0, 5).map(([job]) => job)}`);
for (const { job } of missing) problems.push(`${job} was told done, and its form never arrived`);
for (const { job, error } of lies) problems.push(`${job} was told it was not sent, and it was: ${error}`);
/** Of three laps, as one reading can be off by a tenth. */
const typical = (service: number, lap: number) =>
  memory
    .slice(lap, lap + 3)
    .map((all) => all[service] ?? 0)
    .sort((a, b) => a - b)[1] ?? 0;
for (const [i, { name }] of services.entries()) {
  // By the middle a daemon has forgotten as many sessions as it learns of.
  const [before, after] = [typical(i, (memory.length >> 1) - 2), typical(i, memory.length - 3)];
  if (after > before * 1.1 + 5) problems.push(`${name} grew from ${before} to ${after} MiB in the calm`);
}

for (const service of services) service.isStopping = true;
for (const service of services) service.process.kill("SIGTERM");
await Promise.all(services.map((service) => service.process.exited));
if (chromes().length) problems.push(`${chromes().length} Chromes outlived their daemons`);
if (!problems.length) docker("rm", "-f", postgres);

const report = {
  seed,
  stormS,
  faults: Object.fromEntries(counts),
  sessions: logged.size,
  nobodyWasToldOf: orphans.size,
  jobs: begun.size,
  done: count("done"),
  mayHaveHappened: count("may have happened"),
  ofThoseArrived: [...told.values()].filter(
    ({ job, verdict }) => verdict === "may have happened" && received.has(job),
  ).length,
  notSent: count("not sent"),
  diedWithTheirClient: begun.size - told.size,
  arrivedTwice: repeated.length,
  memoryMiB: Object.fromEntries(services.map(({ name }, i) => [name, memory.map((lap) => lap[i])])),
  errors: Object.fromEntries([...errors].sort(([, a], [, b]) => b - a).slice(0, 25)),
};
console.log(JSON.stringify(report, null, 2));
for (const problem of problems) console.log(`FAIL ${problem}`);
if (problems.length || values.keep) console.log(`logs in ${dir}`);
else rmSync(dir, { recursive: true, force: true });
process.exit(problems.length ? 1 : 0);
