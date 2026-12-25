// SPDX-License-Identifier: Apache-2.0
// belljar open | run | show | close | mcp | serve
// `bin/belljar` starts this in / and passes the folder that the user is in as the first argument.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { serveLiveView } from "./browser/live-view.ts";
import { instructions } from "./instructions.ts";
import { serveMcp } from "./mcp.ts";
import { FLAGS_HELP, parseCommandLine, type RoomRequest } from "./options.ts";
import type { RoomOptions } from "./room.ts";
import { RECORDING } from "./room-folder.ts";
import { startProgram, stop } from "./sandbox/programs.ts";
import { serveRooms } from "./server.ts";
import { HOME } from "./storage/home.ts";
import { lastHandBackIn, lastRoomIn, REQUEST_LOG, summaryFrom } from "./storage/request-log.ts";
import { endRoom, findRoom, homeOf, listRooms, startRoom } from "./supervision/rooms.ts";

const HELP = `belljar open <url> [options]
  A browser at <url> and this folder, in a sandbox. It reaches the site of the url and those of --allow.
${FLAGS_HELP}
  BELLJAR_PROXY=http://user:password@host:port is a proxy to go through.
belljar run <command>
  Runs a command in the room, such as bun job.ts or a shell line.
belljar show
  Prints an address where a person sees the browser live, and can take it over to sign in or to decide something.
  Programs in the room wait meanwhile. It ends when they hand the browser back.
belljar close
belljar mcp <url> [options] [--folder <path>]
  The same room for an assistant without a shell, over the Model Context Protocol on stdin and stdout.
belljar serve [--port 8790] [--host 127.0.0.1] [--address <url>] [--rooms <n>] [--keep 7] [--private] [--close-rooms]
  Rooms for others over HTTP. The variable BELLJAR_KEY is the key that opens them, or several with commas
  between. A room's files stay for --keep days after it. --address is where others reach this server, for its links.
  With --private rooms may name this computer and addresses of its network as sites.
  Rooms stay open when the server stops, so that it can be updated. With --close-rooms it closes them first.
  With BELLJAR_ROOM=<link>, run, show and close are about that room.`;

/** A message for the user, and not a fault in the program. */
class UsageError extends Error {}
const DEFAULTS = { port: 8790, host: "127.0.0.1", keep: 7 };
const MIN_KEY = 16;
/** Memory for one room: with six well-known pages, rooms used 320 to 680 MB. */
const ROOM_BYTES = 700e6;
/** How often `show` looks whether the person is done. */
const LOOK_MS = 500;

const note = (text: string) => console.error(`[room] ${text}`);
/** The link to a room on a server, if the command is about one. */
const remote = process.env.BELLJAR_ROOM?.replace(/\/$/, "");
const [here = "", verb = "", ...rest] = process.argv.slice(2);
const homeFor = (folder: string) =>
  homeOf(createHash("sha256").update(folder).digest("base64url").slice(0, 16));

/** Returns the open room of this folder. Throws an error with the reason if there is none. */
function localRoom() {
  const state = findRoom(homeFor(here));
  if (state) return state;
  const { why } = lastRoomIn(join(here, REQUEST_LOG)) ?? {};
  throw new UsageError(
    `${why ? `The room of this folder is closed: ${why}.` : "No room is open in this folder."} \`belljar open <url>\` opens one.`,
  );
}

/** Programs in a room can read and write all of its folder, so it must not contain the home folder, Belljar's own data,
 * or Belljar and the Bun that runs it. */
function checkFolder(folder: string): void {
  const kept = {
    "give its programs your whole home folder": [realpathSync(homedir()), HOME],
    "let its programs change Belljar itself": [resolve(import.meta.dir, ".."), process.execPath],
  };
  for (const [what, places] of Object.entries(kept))
    if (places.some((place) => `${place}/`.startsWith(folder === "/" ? folder : `${folder}/`)))
      throw new UsageError(`A room in ${folder} would ${what}. Create a folder for it and open it there.`);
  // Folders inside it can be on the PATH, as they are read-only in the room.
  const onPath = (process.env.PATH ?? "").split(":").filter((place) => existsSync(place));
  if (onPath.some((place) => realpathSync(place) === folder))
    throw new UsageError(`${folder} is on your PATH, so your shell would run what a room leaves there.`);
}
function localOptions({ recording, extension, ...request }: RoomRequest, folder: string): RoomOptions {
  checkFolder(folder);
  return {
    ...request,
    folder,
    home: homeFor(folder),
    allowsPrivate: true,
    ...(recording && { recordingFolder: join(folder, RECORDING) }),
  };
}

async function open(args: string[]): Promise<void> {
  if (!args.length) throw new UsageError(HELP);
  const { request } = parseCommandLine(args, process.env);
  const options = localOptions(request, here);
  const before = existsSync(join(here, REQUEST_LOG)) ? [] : readdirSync(here);
  const room = await startRoom(options);
  if (before.length) {
    const more = before.length > 8 ? ` and ${before.length - 8} more` : "";
    note(`Programs in it can read what was in this folder: ${before.slice(0, 8).join(", ")}${more}`);
  }
  if (room.refused.length)
    note(
      `The page asked for sites that this room does not reach. If it is empty or broken, open the room with them: ${room.refused.map((site) => `--allow ${site}`).join(" ")}`,
    );
  console.log(instructions(request, "`belljar run <command>`", room));
}

async function mcp(args: string[]): Promise<void> {
  if (!args.length) throw new UsageError(HELP);
  const { request, flags } = parseCommandLine(args, process.env, ["folder"]);
  const path = resolve(here, typeof flags.folder === "string" ? flags.folder : "");
  mkdirSync(path, { recursive: true });
  const folder = realpathSync(path);
  const options = { ...localOptions(request, folder), owner: process.pid };
  await serveMcp(folder, () => startRoom(options), instructions(request, "This tool"));
}

const quoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

async function runRemote(link: string, command: string): Promise<number> {
  const body = process.stdin.isTTY ? undefined : Bun.stdin.stream();
  const answer = await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST", body });
  if (!answer.ok || !answer.body)
    throw new UsageError(`The room did not answer: ${answer.status} ${await answer.text()}`);
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of answer.body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const { out, err, base64, exit, room } = JSON.parse(line);
      const encoding = base64 ? "base64" : "utf8";
      if (out) process.stdout.write(Buffer.from(out, encoding));
      if (err) process.stderr.write(Buffer.from(err, encoding));
      if (exit === undefined) continue;
      console.error(room);
      return exit;
    }
  }
  throw new UsageError("The room was closed while this ran");
}

async function run([first = "", ...more]: string[]): Promise<void> {
  if (!first) throw new UsageError(HELP);
  if (remote)
    process.exit(await runRemote(remote, more.length ? [first, ...more].map(quoted).join(" ") : first));
  const state = localRoom();
  const summary = summaryFrom(join(here, REQUEST_LOG));
  const command = more.length ? [first, ...more] : ["/bin/sh", "-c", first];
  const child = startProgram(state, command, "inherit", "inherit");
  // The program has its own process group, so signals have to be passed on to it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => stop(child.pid, signal));
  const code = await child.exited;
  console.error(await summary(state.until));
  process.exit(code);
}

/** What a server says about its room. Throws an error if the room is closed. */
async function askRemote(link: string): Promise<{ show: string; handedBack: string | null }> {
  const answer = await fetch(link);
  if (!answer.ok) throw new UsageError(`The room did not answer: ${answer.status} ${await answer.text()}`);
  return answer.json() as Promise<{ show: string; handedBack: string | null }>;
}
/** When a person last handed back the browser of this command's room. Throws an error if the room is closed. */
const lastHandBack = async () =>
  remote ? (await askRemote(remote)).handedBack : localRoom() && lastHandBackIn(join(here, REQUEST_LOG));

async function show(): Promise<void> {
  const before = await lastHandBack();
  console.log(remote ? (await askRemote(remote)).show : serveLiveView(localRoom().personAddress));
  while ((await lastHandBack()) === before) await Bun.sleep(LOOK_MS);
  console.log("They have handed the browser back.");
  process.exit(0);
}

async function close(): Promise<void> {
  if (remote) {
    const answer = await fetch(remote, { method: "DELETE" });
    if (!answer.ok) throw new UsageError(`The room did not close: ${answer.status}`);
    const { trouble } = answer.status === 200 ? ((await answer.json()) as { trouble: string }) : {};
    if (trouble) throw new UsageError(trouble);
    return;
  }
  const room = localRoom();
  const trouble = await endRoom(room);
  if (trouble) throw new UsageError(trouble);
  const recording = room.hasRecording ? `, and ${RECORDING}/index.html plays its recording` : "";
  console.log(`Closed. ${REQUEST_LOG} says what left the room${recording}.`);
}

function positive(name: string, text: string | undefined, isWhole = false): number | undefined {
  if (text === undefined) return undefined;
  const number = Number(text);
  if (!(number > 0) || (isWhole && !Number.isInteger(number)))
    throw new UsageError(`--${name} ${text}: it has to be a ${isWhole ? "whole " : ""}number above 0`);
  return number;
}

async function serve(args: string[]): Promise<void> {
  const text = { type: "string" } as const;
  const { values } = parseArgs({
    args,
    options: {
      ...{ port: text, host: text, address: text, rooms: text, keep: text },
      ...{ private: { type: "boolean" }, "close-rooms": { type: "boolean" } },
    },
  });
  const keys = (process.env.BELLJAR_KEY ?? "").split(",");
  if (keys.some((key) => key.length < MIN_KEY))
    throw new UsageError(
      `Set BELLJAR_KEY to ${MIN_KEY} characters or more, for example $(openssl rand -hex 24)`,
    );
  if (values.address !== undefined && !/^https?:\/\//.test(values.address))
    throw new UsageError(`Not an address: ${values.address}. It begins with https://`);
  const fits = Math.max(1, Math.min(Math.floor(totalmem() / ROOM_BYTES), cpus().length * 8));
  const rooms = positive("rooms", values.rooms, true) ?? fits;
  const server = serveRooms({
    keys,
    host: values.host ?? DEFAULTS.host,
    port: positive("port", values.port, true) ?? DEFAULTS.port,
    address: values.address?.replace(/\/$/, ""),
    rooms,
    allowsPrivate: values.private ?? false,
    keep: positive("keep", values.keep) ?? DEFAULTS.keep,
  });
  console.log(`Rooms at ${server.url}, ${rooms} at once at most.`);
  if (!values["close-rooms"]) return;
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, async () => {
      void server.stop();
      await Promise.all(listRooms().map(([, state]) => endRoom(state)));
      process.exit(0);
    });
}

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = { open, run, show, close, mcp, serve };
// After `run`, --help belongs to the command in the room.
if (/^(?:-h|--help|help)$/.test(verb) || (verb !== "run" && rest.includes("--help"))) {
  console.log(HELP);
  process.exit(0);
}
try {
  const command = Object.hasOwn(COMMANDS, verb) ? COMMANDS[verb] : undefined;
  if (!command) throw new UsageError(HELP);
  await command(rest);
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
