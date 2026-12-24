// SPDX-License-Identifier: Apache-2.0
// Rooms for others, over HTTP. Whoever has the key opens rooms; each room is one link, and whoever has the link has that
// room and nothing else. The server itself remembers nothing: rooms are processes of their own and outlast it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { aboutRoom } from "./about.ts";
import { type Asked, readAsked } from "./asked.ts";
import { HOME } from "./home.ts";
import { makePlace, startProgram, stop } from "./programs.ts";
import { sinceThen } from "./record.ts";
import { RECORD } from "./room.ts";
import { endRoom, findRoom, homeOf, type RoomState, startRoom } from "./rooms.ts";
import { type Pipe, pipes, showPage } from "./show.ts";

export interface ServerOptions {
  readonly key: string;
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
      to.enqueue(`${JSON.stringify({ exit, room: sinceThen(recordFile, size, state.until) })}\n`);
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
  const read = 'if [ -d "$1" ]; then ls -1p "$1"; else cat "$1"; fi';
  const child = startProgram(room, ["/bin/sh", "-c", read, "sh", path], "ignore", "pipe");
  endWith(request, child);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  // Nothing at all: an empty file, or none.
  if (first.done && (await child.exited)) return say(404, (await new Response(child.stderr).text()).trim());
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

export function serveRooms({ key, host, port, address, rooms, mayBePrivate, keep }: ServerOptions) {
  const isKey = (request: Request) => {
    const given = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
    return timingSafeEqual(Buffer.from(digest(given)), Buffer.from(digest(key)));
  };
  const all = () => {
    const place = join(HOME, "rooms");
    mkdirSync(place, { recursive: true, mode: 0o700 });
    return readdirSync(place).flatMap((id) => {
      const state = findRoom(homeOf(id));
      return state ? [{ id, until: new Date(state.until).toISOString() }] : [];
    });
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
  /** Rooms on their way: they are not in the list yet. */
  const opening = new Set<string>();
  const open = async (request: Request): Promise<Response> => {
    let asked: Asked;
    try {
      asked = readAsked(await request.json().catch(() => undefined));
    } catch (error) {
      return say(400, (error as Error).message);
    }
    if (new Set([...all().map(({ id }) => id), ...opening]).size >= rooms)
      return say(503, `All ${rooms} rooms are taken`);
    const token = randomBytes(24).toString("base64url");
    const id = idOf(token);
    opening.add(id);
    try {
      const folder = folderOf(id);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const { until, page } = await startRoom({
        ...asked,
        film: asked.film ? filmOf(id) : undefined,
        folder,
        home: homeOf(id),
        mayBePrivate,
      });
      const link = `${address ?? askedAt(request)}/r/${token}`;
      return Response.json(
        {
          link,
          browser: `${link.replace(/^http/, "ws")}/browser`,
          page,
          about: aboutRoom(asked, "The run command", page),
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
      if (area === "rooms") {
        if (!isKey(request)) return say(401, "Send the server's key: Authorization: Bearer …");
        if (method === "GET") return Response.json(all());
        if (method === "POST") return open(request);
        const state = method === "DELETE" && findRoom(homeOf(name));
        if (!state) return say(404, "No such room");
        return end(state);
      }
      if (area !== "r") return say(404, "Not found");
      const id = idOf(name);
      const state = findRoom(homeOf(id));
      const path = `./${rest.map(decodeURIComponent).join("/")}`;
      if (what === "film") return film(id, rest.join("/"), url);
      if (!state) {
        const folder = folderOf(id);
        if (!existsSync(folder)) return say(404, "There is no such room");
        // What it left can be read, and be done with.
        if (what === "files" && method === "GET")
          return files({ shell: { folder, readOnly: [folder], env: {} }, home: reading }, path, request);
        if (what || method !== "DELETE") return say(410, "This room is closed. Its files can still be read");
        forget(id);
        return new Response(null, { status: 204 });
      }
      if (what === "show") return showPage();
      if (what === "browser" || what === "person") {
        const data: Pipe = { address: state[what], early: [] };
        return server.upgrade(request, { data })
          ? undefined
          : say(426, "Connect to this with Playwright or Puppeteer, over CDP");
      }
      if (what === "run" && method === "POST")
        return run(state, url.searchParams.get("command") ?? "", request);
      if (what === "files")
        return files({ ...state, shell: { ...state.shell, browser: undefined } }, path, request);
      if (what || !/^(?:GET|DELETE)$/.test(method)) return say(404, "Not found");
      if (method === "GET") return Response.json({ until: new Date(state.until).toISOString() });
      return end(state);
    },
    websocket: pipes(),
    // An address with a wrong % in it, for one.
    error: (error) => say(400, error.message),
  });
}
