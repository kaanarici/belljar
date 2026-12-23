// SPDX-License-Identifier: Apache-2.0
// The same work on one machine, in turns, by Belljar, plain Playwright and a self-hosted Steel. See docs/BENCHMARKS.md.
//   sudo ip addr add 1.2.3.4/32 dev lo && bun run bench [speed] [memory] [sessions] [reading]
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ariaSnapshot,
  CONTESTANTS,
  type Contestant,
  type Running,
  readers,
  type Session,
} from "./contestants.ts";
import { descendants, freeMB, usedMB } from "./memory.ts";
import { type Attempt, jobTable, spread, table, turns } from "./report.ts";
import { openShop } from "./shop.ts";

type Shop = Awaited<ReturnType<typeof openShop>>;
interface Result {
  readonly raw: unknown;
  readonly text: string;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const JOB_LIMIT_MS = 120_000;
let jobs = 0;
/** What takes part from elsewhere, once it has run. */
const others: Record<string, string> = {};
async function stop(name: string, { about, stop }: Running) {
  if (about) others[name] = about();
  await stop();
}

/** One order, timed by step, that counts when the shop has got it exactly once. */
async function attempt(
  who: string,
  shop: Shop,
  work: (id: string, lap: (step: string) => void) => Promise<void>,
) {
  const id = `order ${++jobs}`;
  const stepsMs: Record<string, number> = {};
  const startedAt = performance.now();
  let last = startedAt;
  const lap = (step: string) => {
    const now = performance.now();
    stepsMs[step] = now - last;
    last = now;
  };
  let error: string | undefined;
  const isLate = new AbortController();
  try {
    await Promise.race([
      work(id, lap),
      sleep(JOB_LIMIT_MS, undefined, { signal: isLate.signal }).then(() => {
        throw new Error(`not done after ${JOB_LIMIT_MS / 1_000} s`);
      }),
    ]);
    if (shop.arrived(id) !== 1) error = `the shop got the order ${shop.arrived(id)} times`;
  } catch (caught) {
    error = messageOf(caught);
  } finally {
    isLate.abort();
  }
  const totalMs = performance.now() - startedAt;
  return { who, ok: !error, ...(error ? { error } : {}), totalMs, stepsMs } satisfies Attempt;
}

/** The whole job, from nothing to nothing, everybody in turns. */
async function speed(shop: Shop, rounds = 20): Promise<Result> {
  const all: { name: string; running: Running }[] = [];
  for (const { name, start } of CONTESTANTS.speed) all.push({ name, running: await start() });
  const job = (name: string, running: Running) =>
    attempt(name, shop, async (id, lap) => {
      const session = await running.open();
      lap("session");
      try {
        await session.order(id, lap);
      } finally {
        await session.close();
        lap("close");
      }
    });
  // Nobody pays for what only the first job on a machine pays for: reading Chrome from the disk.
  const first: Attempt[] = [];
  for (const { name, running } of all) first.push(await job(name, running));
  const attempts: Attempt[] = [];
  for (let round = 0; round < rounds; round++)
    for (const { name, running } of turns(all, round)) {
      // What the one before left to be done, such as a browser for the next session, is not this one's.
      await sleep(1_500);
      attempts.push(await job(name, running));
    }
  for (const { name, running } of all) await stop(name, running);
  return { raw: { first, attempts }, text: jobTable(attempts) };
}

/** Opens one after the other, each with an order placed, until there are enough or there is no more room. */
async function fill(running: Running, shop: Shop, most: number, sessions: Session[] = []) {
  while (sessions.length < most) {
    // Below this the machine itself is in danger, and with it the measurement.
    if (freeMB() < 1_024) return { sessions, stoppedBy: "1 GB of memory left" };
    try {
      const session = await running.open();
      const before = sessions.at(-1);
      const isAlone = await before?.ping().then(
        () => false,
        () => true,
      );
      if (isAlone) {
        sessions.splice(0, sessions.length, session);
        return { sessions, stoppedBy: "the new session ended the one before" };
      }
      const { error } = await attempt("", shop, (id) => session.order(id));
      if (error) {
        await session.close();
        return { sessions, stoppedBy: error };
      }
      sessions.push(session);
    } catch (error) {
      return { sessions, stoppedBy: messageOf(error) };
    }
  }
  return { sessions, stoppedBy: `${most} were enough` };
}

/** Each of them alone on the machine, in turns. */
async function alone<T>(
  rounds: number,
  measure: (who: Contestant, running: Running) => Promise<T>,
): Promise<T[]> {
  const found: T[] = [];
  for (let round = 0; round < rounds; round++)
    for (const who of turns(CONTESTANTS.many, round)) {
      const running = await who.start();
      try {
        found.push(await measure(who, running));
      } finally {
        await stop(who.name, running);
      }
      await sleep(2_000);
    }
  return found;
}

const closeAll = (sessions: readonly Session[]) =>
  Promise.all(sessions.map((session) => session.close().catch((error) => console.error(messageOf(error)))));

const rowsOf = <T extends { who: string }>(found: readonly T[], row: (own: T[]) => (string | number)[]) =>
  CONTESTANTS.many.map(({ name }) => [name, ...row(found.filter(({ who }) => who === name))]);

async function memory(shop: Shop, rounds = 3): Promise<Result> {
  const MANY = 5;
  const raw = await alone(rounds, async ({ name }, running) => {
    const used = async () => {
      await sleep(5_000);
      const below = descendants(running.pid);
      const pids = running.pid === process.pid ? below : [running.pid, ...below];
      return { mb: usedMB(pids), processes: pids.length };
    };
    const none = await used();
    const { sessions } = await fill(running, shop, 1);
    const one = await used();
    const { stoppedBy } = await fill(running, shop, MANY, sessions);
    const many = sessions.length === MANY ? await used() : undefined;
    await closeAll(sessions);
    return { who: name, none, one, many, stoppedBy };
  });
  const text = table(
    ["Megabytes", "n", "No session", "One session", `${MANY} sessions`, "Each further session"],
    rowsOf(raw, (own) => {
      const many = own.flatMap(({ many }) => many ?? []);
      const further = own.flatMap(({ one, many }) => (many ? (many.mb - one.mb) / (MANY - 1) : []));
      const [none, one] = [own.map(({ none }) => none.mb), own.map(({ one }) => one.mb)];
      return [own.length, spread(none), spread(one), spread(many.map(({ mb }) => mb)), spread(further)];
    }),
  );
  return { raw, text };
}

async function sessions(shop: Shop, rounds = 3): Promise<Result> {
  const raw = await alone(rounds, async ({ name }, running) => {
    const before = freeMB();
    const { sessions, stoppedBy } = await fill(running, shop, 200);
    const eachMB = (before - freeMB()) / sessions.length;
    const together = await Promise.all(
      sessions.map((session) => attempt(name, shop, (id) => session.order(id))),
    );
    await closeAll(sessions);
    return { who: name, held: sessions.length, stoppedBy, eachMB, together };
  });
  const text = table(
    [
      "",
      "n",
      "Sessions open at once",
      "Memory each, MB",
      "Orders when all order at once",
      "Seconds for one of those",
      "Stopped by",
    ],
    rowsOf(raw, (own) => {
      const together = own.flatMap(({ together }) => together);
      return [
        own.length,
        spread(own.map(({ held }) => held)),
        spread(own.map(({ eachMB }) => eachMB)),
        `${together.filter(({ ok }) => ok).length} of ${together.length}`,
        spread(
          together.map(({ totalMs }) => totalMs / 1_000),
          1,
        ),
        [...new Set(own.map(({ stoppedBy }) => stoppedBy))].join("; "),
      ];
    }),
  );
  return { raw, text };
}

const PAGES = [
  "https://news.ycombinator.com/",
  "https://en.wikipedia.org/wiki/Web_browser",
  "https://developer.mozilla.org/en-US/docs/Web/HTTP",
  "https://github.com/microsoft/playwright",
  "https://books.toscrape.com/",
];

const VISIBLE_TEXT = "() => document.body.innerText";
const wordsIn = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** How much there is to read, and how many of the different words a person sees on the page are in it. */
function reading(visible: string, text: string) {
  const [seen, read] = [wordsIn(visible), wordsIn(text)];
  if (seen.size < 50) throw new Error(`the page shows ${seen.size} words only: ${visible.slice(0, 100)}`);
  return { characters: text.length, words: [...seen].filter((word) => read.has(word)).length / seen.size };
}

/** What an agent gets to read of a public page. */
async function readingOf(rounds = 3): Promise<Result> {
  const { openBelljar, openPlaywright, stop } = await readers();
  type Read = ReturnType<typeof reading>;
  const ways: Record<string, (url: string) => Promise<Record<string, Read>>> = {
    async playwright(url) {
      const page = await openPlaywright();
      try {
        const response = await page.goto(url);
        if (response?.status() !== 200) throw new Error(`HTTP ${response?.status()}`);
        await sleep(2_000);
        const visible = await page.evaluate<string>(`(${VISIBLE_TEXT})()`);
        return { Playwright: reading(visible, await ariaSnapshot(page)) };
      } finally {
        await page.close();
      }
    },
    async belljar(url) {
      const session = await openBelljar();
      try {
        const { status } = await session.goto(url);
        if (status !== 200) throw new Error(`HTTP ${status}`);
        await sleep(2_000);
        const visible = String((await session.act({ op: "eval", fn: VISIBLE_TEXT })).value);
        const whole = await session.snapshot({ diff: false, maxNodes: 10_000 });
        const usual = await session.snapshot({ diff: false });
        return { Belljar: reading(visible, usual.tree), "Belljar, whole page": reading(visible, whole.tree) };
      } finally {
        await session.close();
      }
    },
  };
  const raw: { url: string; way: string; error?: string; reads: Record<string, Read> }[] = [];
  for (let round = 0; round < rounds; round++)
    for (const url of PAGES)
      for (const [way, read] of turns(Object.entries(ways), round)) {
        const found = await read(url).then(
          (reads) => ({ reads }),
          (error) => ({ reads: {}, error: messageOf(error) }),
        );
        raw.push({ url, way, ...found });
      }
  await stop();
  const columns = ["Playwright", "Belljar", "Belljar, whole page"];
  const text = table(
    ["Characters", "Failed", ...columns.flatMap((column) => [column, "words seen"])],
    PAGES.map((url) => {
      const own = raw.filter((read) => read.url === url);
      const cells = columns.flatMap((column) => {
        const reads = own.flatMap(({ reads }) => reads[column] ?? []);
        const words = spread(reads.map(({ words }) => 100 * words)).split(" ")[0];
        return [spread(reads.map(({ characters }) => characters)), `${words}%`];
      });
      return [new URL(url).host, `${own.filter(({ error }) => error).length} of ${own.length}`, ...cells];
    }),
  );
  return { raw, text };
}

function machine() {
  const say = (command: string, ...args: string[]) =>
    execFileSync(command, args, { encoding: "utf8" }).trim();
  return {
    at: new Date().toISOString(),
    commit: say("git", "rev-parse", "HEAD"),
    cpu: `${os.availableParallelism()} × ${os.cpus()[0]?.model}`,
    memoryGB: Math.round(os.totalmem() / 1e9),
    system: `${os.version()} ${os.release()}`,
    chrome: say("google-chrome-stable", "--version"),
    node: process.version,
    bun: say("bun", "--version"),
  };
}

const PARTS = { speed, memory, sessions, reading: () => readingOf() };

const asked = process.argv.slice(2);
const isPart = (name: string): name is keyof typeof PARTS => Object.hasOwn(PARTS, name);
const unknown = asked.find((name) => !isPart(name));
if (unknown) throw new Error(`no part "${unknown}"; there are ${Object.keys(PARTS).join(", ")}`);
const shop = await openShop();
const out = new URL("results/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const part of asked.length ? asked.filter(isPart) : Object.keys(PARTS).filter(isPart)) {
  const { raw, text } = await PARTS[part](shop);
  const about = { ...machine(), others };
  writeFileSync(new URL(`${part}.json`, out), `${JSON.stringify({ part, machine: about, raw }, null, 1)}\n`);
  const said = `## ${part}\n\n${text}\n\n${JSON.stringify(about)}\n`;
  console.log(said);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${said}\n`);
}
shop.close();
const left = descendants(process.pid);
if (left.length) throw new Error(`left running: ${left.join(", ")}`);
