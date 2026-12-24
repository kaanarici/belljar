#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// belljar open | run | show | close | mcp | serve
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { aboutRoom } from "./about.ts";
import { FILM, RECORD } from "./folder.ts";
import { HOME } from "./home.ts";
import { serveMcp } from "./mcp.ts";
import { isAlive, startProgram, stop } from "./programs.ts";
import { readEntries, sinceThen } from "./record.ts";
import type { RoomOptions } from "./room.ts";
import { endRoom, findRoom, homeOf, startRoom } from "./rooms.ts";
import { serveRooms } from "./server.ts";
import { showHere } from "./show.ts";

const USAGE = `belljar open <url> [--allow <site>]... [--secret NAME@<site>]... [--login <name>] [--read-only]
    [--film] [--minutes 60] [--idle <minutes>] [--requests <n>]
  A browser at <url> and this folder, with a wall around both. It reaches the url's site and those of --allow, for
  example https://cdn.example or "*.example.com"; "*" is every public site.
  --secret     the value is taken from the variable NAME and goes to addresses that begin with <site> only, into
               fields for passwords, keys and tokens. NAME@<site>#<field> names the field, if it is called
               something else. An otpauth:// address in the variable gives one-time codes
  --login      starts from the saved login of that name, if there is one, and saves it when the room ends
  --read-only  nothing that is meant to change something leaves: no POST, PUT, PATCH or DELETE, no WebSocket
  --film       keeps pictures of the browser, which film/index.html plays
  --minutes    after so many it closes, and with --idle after so many in which nobody used it
  --requests   after so many nothing more leaves
  BELLJAR_PROXY=http://user:password@host:port is a proxy to go through.
belljar run <command>
  Runs a command in the room: bun, node, python3, a shell line.
belljar show
  Prints an address where a person sees the browser live, and can take it over to sign in or to decide something.
  Programs in the room wait meanwhile. It ends when they hand the browser back.
belljar close
belljar mcp <url> [the same options] [--folder <path>]
  The same room for an assistant without a shell, over the Model Context Protocol on stdin and stdout.
belljar serve [--port 8790] [--host 127.0.0.1] [--address <url>] [--rooms <n>] [--keep 7] [--private]
  Rooms for others over HTTP. The variable BELLJAR_KEY is the key that opens them, or several with commas
  between. A room's files stay for --keep days after it. --address is where others reach this server, for its links.
  With --private rooms may name this computer and addresses of its network as sites.
  With BELLJAR_ROOM=<link>, run, show and close are about that room.`;

const fail = (why: string): never => {
  console.error(why);
  process.exit(2);
};
const number = (text: string | undefined) => {
  if (text !== undefined && !(Number(text) > 0)) fail(`Not a number above 0: ${text}`);
  return text === undefined ? undefined : Number(text);
};
const whole = (text: string | undefined) => {
  const count = number(text);
  if (count !== undefined && !Number.isInteger(count)) fail(`Not a whole number: ${text}`);
  return count;
};
const link = process.env.BELLJAR_ROOM?.replace(/\/$/, "");
const here = realpathSync(process.cwd());
const homeFor = (folder: string) =>
  homeOf(createHash("sha256").update(folder).digest("base64url").slice(0, 16));
/** How the last room of a folder ended, if there was one. */
const lastRoom = (folder: string) => {
  const file = join(folder, RECORD);
  return existsSync(file) ? readEntries(readFileSync(file, "utf8")).findLast(({ room }) => room) : undefined;
};
/** The room of this folder. */
const mine = () => {
  const state = findRoom(homeFor(here));
  if (state) return state;
  const { why } = lastRoom(here) ?? {};
  return fail(
    `${why ? `The room of this folder is closed: ${why}.` : "No room is open in this folder."} \`belljar open <url>\` opens one.`,
  );
};

/** A room as the options of a command line describe it. */
function readRoom(args: string[]): RoomOptions {
  const text = { type: "string" } as const;
  const list = { type: "string", multiple: true, default: [] as string[] } as const;
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...{ allow: list, secret: list, login: text, minutes: text, idle: text, requests: text, folder: text },
      ...{ film: { type: "boolean" }, "read-only": { type: "boolean" } },
    },
  });
  const [start = "", ...more] = positionals;
  if (!/^https?:\/\//i.test(start) || !URL.canParse(start))
    fail(start ? `Not an address: ${start}. It begins with https:// or http://` : USAGE);
  if (more.length) fail(`One address opens a room. For ${more.join(", ")}, use --allow`);
  const secrets = values.secret.map((entry) => {
    const [, name = "", site = ""] =
      /^(\w+)@(https?:\/\/.+)$/.exec(entry) ??
      // Not what they gave: it may be the password itself.
      fail(
        "--secret takes the name of a variable and an address with https:// or http://: PASSWORD@https://site",
      );
    return {
      name,
      site: new URL(site).href,
      value: process.env[name] ?? fail(`The variable ${name} is not set`),
    };
  });
  if (values.folder) mkdirSync(values.folder, { recursive: true });
  const folder = values.folder ? realpathSync(values.folder) : here;
  // All of the folder is in the room.
  for (const kept of [realpathSync(homedir()), HOME])
    if (`${kept}/`.startsWith(folder === "/" ? folder : `${folder}/`))
      fail(`A room in ${folder} would have all that is yours in it. Make a folder for it and open it there.`);
  return {
    folder,
    home: homeFor(folder),
    start,
    allow: values.allow,
    secrets,
    login: values.login,
    readOnly: values["read-only"],
    film: values.film ? join(folder, FILM) : undefined,
    proxy: process.env.BELLJAR_PROXY,
    minutes: number(values.minutes),
    idle: number(values.idle),
    requests: whole(values.requests),
    mayBePrivate: true,
  };
}

async function open(args: string[]): Promise<void> {
  const options = readRoom(args);
  const { folder } = options;
  const before = lastRoom(folder) ? [] : readdirSync(folder);
  const room = await startRoom(options);
  if (before.length) {
    const more = before.length > 8 ? ` and ${before.length - 8} more` : "";
    console.error(
      `[room] Programs in it can read what was in this folder: ${before.slice(0, 8).join(", ")}${more}`,
    );
  }
  if (room.refused.length)
    console.error(
      `[room] The page asked for sites that this room does not reach. If it is empty or broken, open the room with them: ${room.refused.map((site) => `--allow ${site}`).join(" ")}`,
    );
  console.log(aboutRoom(options, "`belljar run <command>`", room));
}

async function mcp(args: string[]): Promise<void> {
  const options = readRoom(args);
  await serveMcp(
    options.folder,
    () => startRoom({ ...options, owner: process.pid }),
    aboutRoom(options, "This tool"),
  );
}

const quoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

/** In a room of a server. */
async function runThere(link: string, command: string): Promise<never> {
  const body = process.stdin.isTTY ? undefined : Bun.stdin.stream();
  const answer = await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST", body });
  if (!answer.ok || !answer.body)
    return fail(`The room did not answer: ${answer.status} ${await answer.text()}`);
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of answer.body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const { out, err, exit, room } = JSON.parse(line);
      if (out) process.stdout.write(out);
      if (err) process.stderr.write(err);
      if (exit === undefined) continue;
      console.error(room);
      process.exit(exit);
    }
  }
  return fail("The room was closed while this ran");
}

async function run(args: string[]): Promise<void> {
  const [first = "", ...more] = args;
  if (!first) fail(USAGE);
  if (link) return runThere(link, more.length ? args.map(quoted).join(" ") : first);
  const state = mine();
  const recordFile = join(here, RECORD);
  const { size } = statSync(recordFile);
  const child = startProgram(state, more.length ? args : ["/bin/sh", "-c", first], "inherit", "inherit");
  // It has a group of its own, so what is meant for it has to be passed on.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => stop(child.pid, signal));
  const code = await child.exited;
  console.error(await sinceThen(recordFile, size, state.until));
  process.exit(code);
}

async function show(): Promise<void> {
  if (link) return console.log(`${link}/show`);
  const { person, pid } = mine();
  const { url, done } = showHere(person);
  console.log(url);
  // Without its room there is nothing to see any more, and nobody to wait for.
  const closed = async () => {
    while (isAlive(pid)) await Bun.sleep(250);
    fail(`The room is closed: ${lastRoom(here)?.why ?? "it was killed"}`);
  };
  await Promise.race([done, closed()]);
  console.log("They have handed the browser back.");
  process.exit(0);
}

async function close(): Promise<void> {
  if (!link) {
    const trouble = await endRoom(mine());
    if (trouble) fail(trouble);
    const film = existsSync(join(here, FILM)) ? `, and ${FILM}/index.html plays its film` : "";
    return console.log(`Closed. ${RECORD} says what left the room${film}.`);
  }
  const answer = await fetch(link, { method: "DELETE" });
  if (!answer.ok) fail(`The room did not close: ${answer.status}`);
  const { trouble } = answer.status === 200 ? ((await answer.json()) as { trouble: string }) : {};
  if (trouble) fail(trouble);
}

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      address: { type: "string" },
      rooms: { type: "string" },
      keep: { type: "string" },
      private: { type: "boolean", default: false },
    },
  });
  const keys = (process.env.BELLJAR_KEY ?? "").split(",");
  if (keys.some((key) => key.length < 16))
    fail("Set BELLJAR_KEY to 16 characters or more, for example $(openssl rand -hex 24)");
  // Rooms on six well-known pages took 320 to 680 MB.
  const fits = Math.max(1, Math.min(Math.floor(totalmem() / 700e6), cpus().length * 8));
  const rooms = whole(values.rooms) ?? fits;
  const { host, private: mayBePrivate } = values;
  const keep = number(values.keep) ?? 7;
  const address = values.address?.replace(/\/$/, "");
  if (address !== undefined && !/^https?:\/\//.test(address))
    fail(`Not an address: ${address}. It begins with https://`);
  const server = serveRooms({
    keys,
    host,
    port: number(values.port) ?? 8790,
    address,
    rooms,
    mayBePrivate,
    keep,
  });
  console.log(`Rooms at ${server.url}, ${rooms} at once at most.`);
}

const [verb = "", ...rest] = process.argv.slice(2);
// Not one that is meant for a command in the room.
if (/^(?:-h|--help|help)$/.test(verb) || (verb !== "run" && rest.some((arg) => arg === "--help"))) {
  console.log(USAGE);
  process.exit(0);
}
const verbs: Record<string, (args: string[]) => Promise<void>> = { open, run, show, close, mcp, serve };
try {
  await (verbs[verb] ?? (async () => fail(USAGE)))(rest);
} catch (error) {
  fail((error as Error).message);
}
