// SPDX-License-Identifier: Apache-2.0
// Rooms for others, over HTTP. Whoever has a key opens rooms; each room is one link, and whoever has the link has that
// room and nothing else. The server itself remembers nothing: rooms are processes of their own and outlast it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { aboutRoom } from "./about.ts";
import { type Asked, readAsked } from "./asked.ts";
import { RECORD } from "./folder.ts";
import { HOME } from "./home.ts";
import { forgetLogin, isLoginName, listLogins } from "./login.ts";
import { makePlace, startProgram, stop } from "./programs.ts";
import { readEntries, sinceThen } from "./record.ts";
import { endRoom, findRoom, homeOf, listRooms, type RoomState, startRoom } from "./rooms.ts";
import { type Pipe, pipes, showPage } from "./show.ts";

interface ServerOptions {
  /** Each opens rooms: with two, one can be replaced while the other still works. */
  readonly keys: readonly string[];
  readonly host: string;
  readonly port: number;
  /** Where others reach this server, for its links. Without it they name the address they were asked at. */
  readonly address?: string;
  /** How many rooms may be open at once. */
  readonly rooms: number;
  readonly mayBePrivate: boolean;
  /** For how many days the files of a room stay after it. */
  readonly keep: number;
}

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
/** A room's name on this computer. The link cannot be told from it. */
const idOf = (token: string) => digest(token).slice(0, 16);
const folderOf = (id: string) => join(HOME, "folders", id);
/** Not in the room's folder: whoever watches is to see what the room made, not a program in it. */
const filmOf = (id: string) => join(HOME, "films", id);
/** Removes what a closed room left. */
const forget = (id: string) => {
  for (const place of [folderOf(id), filmOf(id)]) rmSync(place, { recursive: true, force: true });
};
/** An extension that the owner of this server put there. */
function extensionOf(name: string): string {
  const place = join(HOME, "extensions", name);
  if (!isLoginName(name) || !existsSync(join(place, "manifest.json")))
    throw new Error(
      `This server has no extension "${name}": its owner puts the folder into ${dirname(place)}`,
    );
  return realpathSync(place);
}
const DAY_MS = 24 * 3_600_000;
const say = (status: number, error: string) => Response.json({ error }, { status });

/** A proxy in front of this one may have taken the TLS off. */
const askedAt = ({ headers }: Request) =>
  `${headers.get("x-forwarded-proto") ?? "http"}://${headers.get("host")}`;

const inputOf = ({ body }: Request) => (body ? new Response(body) : "ignore");
/** Ends a program with the request it is for. */
const endWith = ({ signal }: Request, { pid }: { pid: number }) =>
  signal.addEventListener("abort", () => stop(pid));

/** Lines of JSON: {"out"} and {"err"} as they come, {"exit", "room"} last. */
function run(state: RoomState, command: string, request: Request): Response {
  const recordFile = join(state.shell.folder, RECORD);
  const size = statSync(recordFile).size;
  const child = startProgram(state, ["/bin/sh", "-c", command], inputOf(request), "pipe");
  endWith(request, child);
  const lines = new ReadableStream<string>({
    async start(to) {
      const pass = async (name: "out" | "err", from: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of from)
          to.enqueue(`${JSON.stringify({ [name]: decoder.decode(chunk, { stream: true }) })}\n`);
      };
      await Promise.all([pass("out", child.stdout), pass("err", child.stderr)]);
      const exit = await child.exited;
      const room = await sinceThen(recordFile, size, state.until);
      to.enqueue(`${JSON.stringify({ exit, room })}\n`);
      to.close();
    },
    cancel: () => stop(child.pid),
  });
  return new Response(lines.pipeThrough(new TextEncoderStream()), {
    headers: { "content-type": "application/x-ndjson" },
  });
}

/** Files are read and written as a program in the room would: what it cannot reach, this cannot either. */
async function files(room: Pick<RoomState, "shell" | "home">, path: string, request: Request) {
  if (request.method === "PUT") {
    const write = 'mkdir -p "$(dirname "$1")" && cat > "$1"';
    const child = startProgram(room, ["/bin/sh", "-c", write, "sh", path], inputOf(request), "pipe");
    endWith(request, child);
    return (await child.exited)
      ? say(409, (await new Response(child.stderr).text()).trim())
      : new Response(null, { status: 204 });
  }
  // Another kind of file, such as a pipe, may never end.
  const read =
    'if [ -d "$1" ]; then ls -1p "$1"; elif [ -e "$1" ] && [ ! -f "$1" ]; then echo "$1: not a file" >&2; exit 1; else cat "$1"; fi';
  const child = startProgram(room, ["/bin/sh", "-c", read, "sh", path], "ignore", "pipe");
  endWith(request, child);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  // Nothing at all: an empty file, or none.
  if (first.done && (await child.exited)) {
    const why = (await new Response(child.stderr).text()).trim();
    const hint = "A download is there once it is complete: in Playwright, after `await download.failure()`";
    return say(404, path.startsWith("./downloads/") ? `${why}. ${hint}` : why);
  }
  return new Response(
    new ReadableStream({
      start: (to) => (first.value ? to.enqueue(first.value) : to.close()),
      async pull(to) {
        const { done, value } = await reader.read();
        if (done) to.close();
        else to.enqueue(value);
      },
      cancel: () => stop(child.pid),
    }),
    { headers: { "content-type": "application/octet-stream" } },
  );
}

const about = ({ note, until }: RoomState) => ({ note, until: new Date(until).toISOString() });

async function end(state: RoomState): Promise<Response> {
  const trouble = await endRoom(state);
  return trouble ? Response.json({ trouble }) : new Response(null, { status: 204 });
}

/** The film, at …/film/ so that its pictures are beside it. */
function film(id: string, name: string, url: URL): Response {
  if (!existsSync(filmOf(id))) return say(404, "This room has no film");
  if (!name && !url.pathname.endsWith("/")) return Response.redirect(`${url.pathname}/`, 302);
  if (name === RECORD) return new Response(Bun.file(join(folderOf(id), name)));
  if (!/^(?:\d+\.jpg|\w+\.js)?$/.test(name)) return say(404, "Not found");
  return new Response(Bun.file(join(filmOf(id), name || "index.html")));
}

export function serveRooms({ keys, host, port, address, rooms, mayBePrivate, keep }: ServerOptions) {
  const isKey = (request: Request) => {
    const given = digest(request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "");
    return keys.some((key) => timingSafeEqual(Buffer.from(given), Buffer.from(digest(key))));
  };
  /** Files of rooms that ended long ago. A folder's time is that of its record, which its room wrote last. */
  const tidy = () => {
    const place = join(HOME, "folders");
    mkdirSync(place, { recursive: true, mode: 0o700 });
    for (const id of readdirSync(place)) {
      const record = statSync(join(place, id, RECORD), { throwIfNoEntry: false });
      const { mtimeMs } = record ?? statSync(join(place, id));
      if (Date.now() - mtimeMs > keep * DAY_MS && !findRoom(homeOf(id))) forget(id);
    }
  };
  tidy();
  /** Where programs are written down that read what a closed room left. */
  const reading = join(HOME, "reading");
  makePlace(reading);
  setInterval(tidy, 3_600_000).unref();
  /** What a closed room left can be read, until somebody is done with it or its days are over. */
  const afterwards = (id: string, what: string | undefined, path: string, request: Request) => {
    const { method } = request;
    const folder = folderOf(id);
    if (!existsSync(folder)) return say(404, "There is no such room");
    if (method === "DELETE" && (!what || (what === "files" && path === "./"))) {
      // Ending it again changes nothing: only asking for that does away with its files, all of them.
      if (what) forget(id);
      return new Response(null, { status: 204 });
    }
    const last = readEntries(readFileSync(join(folder, RECORD), "utf8")).findLast(({ room }) => room);
    return say(410, `This room is closed: ${last?.why ?? "it failed"}. Its files can still be read`);
  };
  /** Rooms on their way: they are not in the list yet. */
  const opening = new Set<string>();
  const open = async (request: Request): Promise<Response> => {
    let asked: Asked;
    try {
      asked = readAsked(await request.json().catch(() => undefined));
    } catch (error) {
      return say(400, (error as Error).message);
    }
    if (new Set([...listRooms().map(([id]) => id), ...opening]).size >= rooms)
      return Response.json(
        { error: `All ${rooms} rooms are taken` },
        { status: 503, headers: { "retry-after": "10" } },
      );
    const token = randomBytes(24).toString("base64url");
    const id = idOf(token);
    opening.add(id);
    try {
      const folder = folderOf(id);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const room = await startRoom({
        ...asked,
        film: asked.film ? filmOf(id) : undefined,
        extension: asked.extension && extensionOf(asked.extension),
        folder,
        home: homeOf(id),
        mayBePrivate,
      });
      const { until, page, shell } = room;
      const link = `${address ?? askedAt(request)}/r/${token}`;
      return Response.json(
        {
          link,
          browser: `${link.replace(/^http/, "ws")}/browser`,
          // None yet if it takes long.
          page: page ?? null,
          refused: room.refused,
          // What to type for each secret: the variables of the room.
          secrets: Object.fromEntries((asked.secrets ?? []).map(({ name }) => [name, shell.env[name]])),
          // Either somebody works in the room, or an extension does.
          ...(asked.extension
            ? { inside: shell.env.BROWSER }
            : { about: aboutRoom(asked, "The run command", room) }),
          until: new Date(until).toISOString(),
        },
        { status: 201 },
      );
    } catch (error) {
      return say(400, (error as Error).message);
    } finally {
      opening.delete(id);
    }
  };

  return Bun.serve<Pipe>({
    hostname: host,
    port,
    idleTimeout: 0,
    maxRequestBodySize: 4 * 1024 ** 3,
    async fetch(request, server) {
      const url = new URL(request.url);
      const [, area, name = "", what, ...rest] = url.pathname.split("/");
      const { method } = request;
      if (!area) return new Response("Belljar\n");
      if (area === "rooms" || area === "logins") {
        if (!isKey(request)) return say(401, "Send the server's key: Authorization: Bearer …");
        if (method === "GET" && !name)
          return Response.json(
            area === "rooms"
              ? { rooms: listRooms().map(([id, state]) => ({ id, ...about(state) })), most: rooms }
              : { logins: listLogins() },
          );
        if (area === "rooms" && method === "POST") return open(request);
        if (method !== "DELETE" || !name) return say(404, "Not found");
        if (area === "rooms") {
          const state = findRoom(homeOf(name));
          return state ? end(state) : say(404, "No such room is open");
        }
        const login = decodeURIComponent(name);
        if (!isLoginName(login) || !listLogins().includes(login)) return say(404, "No such login");
        forgetLogin(login);
        return new Response(null, { status: 204 });
      }
      if (area !== "r") return say(404, "Not found");
      const id = idOf(name);
      const state = findRoom(homeOf(id));
      const path = `./${rest.map(decodeURIComponent).join("/")}`;
      if (what === "film") return film(id, rest.join("/"), url);
      // Whether the room is open, ending or closed: its files are there to be read.
      if (what === "files" && method === "GET") {
        const folder = folderOf(id);
        if (!existsSync(folder)) return say(404, "There is no such room");
        return files({ shell: { folder, readOnly: [folder], env: {} }, home: reading }, path, request);
      }
      if (!state) return afterwards(id, what, path, request);
      if (what === "show") return showPage();
      if (what === "browser" || what === "person") {
        const data: Pipe = { address: state[what], early: [] };
        return server.upgrade(request, { data })
          ? undefined
          : say(426, "Connect to this with Playwright or Puppeteer, over CDP");
      }
      if (what === "run" && method === "POST") {
        if (state.hasExtension)
          return say(409, "No programs run in a room with an extension: they could do all that it may");
        const command = url.searchParams.get("command");
        return command
          ? run(state, command, request)
          : say(400, "What to run goes into the address: /run?command=bun%20job.ts. The body is its input");
      }
      if (what === "files" && method === "DELETE") return say(409, "The room is still open: end it first");
      if (what === "files")
        return files({ ...state, shell: { ...state.shell, browser: undefined } }, path, request);
      if (what || !/^(?:GET|DELETE)$/.test(method)) return say(404, "Not found");
      if (method === "DELETE") return end(state);
      return Response.json(about(state));
    },
    websocket: pipes(),
    // An address with a wrong % in it, for one.
    error: (error) => say(400, error.message),
  });
}
