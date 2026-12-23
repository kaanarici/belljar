#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// belljar open | run | show | close | serve
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sinceThen } from "./record.ts";
import { endRoom, findRoom, homeOf, startRoom } from "./rooms.ts";
import { serveRooms } from "./server.ts";
import { inRoom } from "./shell.ts";
import { showHere } from "./show.ts";

const USAGE = `belljar open <url> [--allow <site>]... [--secret NAME@<site>]... [--login <name>] [--minutes 60] [--requests <n>]
  A browser at <url> and this folder, with a wall around both. It reaches the url's site and those of --allow, for
  example https://cdn.example or "*.example.com"; "*" is every public site. The value of a secret is taken from the
  variable NAME; it goes to addresses that begin with <site> only, so https://shop.example/login is safer than
  https://shop.example. An otpauth:// address there gives one-time codes. --login starts from a saved login, if there
  is one, and saves it when the room ends. BELLJAR_PROXY=http://user:password@host:port is a proxy to go through.
belljar run <command>
  Runs a command in the room: bun, node, python3, a shell line. With BELLJAR_ROOM=<link>, in that room of a server.
belljar show
  Prints an address where a person sees the browser live, and can take it over to sign in or to decide something.
  Programs in the room wait meanwhile. It ends when they hand the browser back.
belljar close
belljar serve [--port 8790] [--host 127.0.0.1] [--rooms <n>] [--private]
  Rooms for others over HTTP. The variable BELLJAR_KEY is the key that opens them. With --private they may name this
  computer and addresses of its network as sites.`;

const fail = (why: string): never => {
  console.error(why);
  process.exit(2);
};
const folder = realpathSync(process.cwd());
const home = homeOf(createHash("sha256").update(folder).digest("base64url").slice(0, 16));
const number = (text: string | undefined) => {
  if (text !== undefined && !(Number(text) > 0)) fail(`Not a number above 0: ${text}`);
  return text === undefined ? undefined : Number(text);
};

async function open(args: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      allow: { type: "string", multiple: true, default: [] },
      secret: { type: "string", multiple: true, default: [] },
      login: { type: "string" },
      minutes: { type: "string" },
      requests: { type: "string" },
    },
  });
  const [start = ""] = positionals;
  if (!URL.canParse(start)) fail(USAGE);
  if (findRoom(home)) fail("This folder has a room already. `belljar close` ends it.");
  const secrets = values.secret.map((entry) => {
    const [, name = "", site = ""] =
      /^(\w+)@(https?:\/\/.+)$/.exec(entry) ?? fail(`--secret takes NAME@https://site, not ${entry}`);
    return {
      name,
      site: new URL(site).href,
      value: process.env[name] ?? fail(`The variable ${name} is not set`),
    };
  });
  const [minutes, requests] = [number(values.minutes), number(values.requests)];
  const { page } = await startRoom({
    folder,
    home,
    start,
    sites: values.allow,
    secrets,
    login: values.login,
    proxy: process.env.BELLJAR_PROXY,
    minutes,
    requests,
    mayBePrivate: true,
  });
  const about = secrets.map(({ name, site }) => `$${name} for ${site}`).join(", ");
  const sites = [...new Set([new URL(start).origin, ...values.allow])].join(", ");
  const at = page ? `${page.url}${page.title && `, "${page.title}"`}` : `${start}, which is still loading`;
  console.log(`You have a browser and this folder, with a wall around both. The browser is at ${at}.
\`belljar run <command>\` runs anything in there: bun, node, python3, a shell line. page.ts exports the browser's
Playwright \`page\`; $BROWSER is its CDP address for anything else. The browser stays as you leave it between runs.
It reaches ${values.allow.includes("*") ? "every public site" : `${sites} and nothing else`}, and only the browser does: a script's own fetch or page.request goes
nowhere, a fetch inside the page does. Files outside this folder do not exist in there.${
    about
      ? `\nSecrets: ${about}. The variable holds a stand-in: use it like the real value, which is put in on its way out.`
      : ""
  }
record.jsonl has every request the browser sent and what the site said to each write, also from before you came.
How you work is up to you.`);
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
  const link = process.env.BELLJAR_ROOM;
  if (link) return runThere(link, more.length ? args.map(quoted).join(" ") : first);
  const state = findRoom(home) ?? fail("No room is open in this folder. `belljar open <url>` opens one.");
  const recordFile = join(folder, "record.jsonl");
  const { size } = statSync(recordFile);
  const { command, env } = inRoom(state.shell, more.length ? args : ["/bin/sh", "-c", first]);
  const child = Bun.spawn(command, { cwd: folder, env, stdio: ["inherit", "inherit", "inherit"] });
  const code = await child.exited;
  console.error(sinceThen(recordFile, size, state.until));
  process.exit(code);
}

async function show(): Promise<void> {
  const state = findRoom(home) ?? fail("No room is open in this folder.");
  const { url, done } = showHere(state.browser);
  console.log(url);
  await done;
  console.log("They have handed the browser back.");
  process.exit(0);
}

const close = () => endRoom(findRoom(home) ?? fail("No room is open in this folder."));

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      rooms: { type: "string" },
      private: { type: "boolean", default: false },
    },
  });
  const key = process.env.BELLJAR_KEY ?? "";
  if (key.length < 16) fail("Set BELLJAR_KEY to 16 characters or more, for example $(openssl rand -hex 24)");
  // A page of some weight takes about this much.
  const fits = Math.max(1, Math.min(Math.floor(totalmem() / 700e6), cpus().length * 8));
  const rooms = number(values.rooms) ?? fits;
  const server = serveRooms({
    key,
    host: values.host,
    port: number(values.port) ?? 8790,
    rooms,
    mayBePrivate: values.private,
  });
  console.log(`Rooms at ${server.url}, ${rooms} at once at most.`);
}

const [verb = "", ...rest] = process.argv.slice(2);
const verbs: Record<string, (args: string[]) => Promise<void>> = { open, run, show, close, serve };
try {
  await (verbs[verb] ?? (async () => fail(USAGE)))(rest);
} catch (error) {
  fail((error as Error).message);
}
