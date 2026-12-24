// SPDX-License-Identifier: Apache-2.0
// Rooms for others, over HTTP. Whoever has a key opens rooms; each room is one link, and whoever has the link has that
// room and nothing else. The server itself remembers nothing: rooms are processes of their own and outlast it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ForwardedConnection, forwardWebSockets, liveViewPage } from "./browser/live-view.ts";
import { forgetLogin, isLoginName, listLogins } from "./browser/saved-login.ts";
import { TIMELINE_FILE, timelineScript } from "./browser/timeline.ts";
import { instructions } from "./instructions.ts";
import { parseRequest, type RoomRequest } from "./options.ts";
import { makeProgramsFolder, startProgram, stop } from "./sandbox/programs.ts";
import { HOME } from "./storage/home.ts";
import { lastRoomIn, REQUEST_LOG, summaryFrom } from "./storage/request-log.ts";
import { endRoom, findRoom, homeOf, listRooms, type RoomState, startRoom } from "./supervision/rooms.ts";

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

const HOUR_MS = 3_600_000;
const MAX_UPLOAD = 4 * 1024 ** 3;

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
/** A room's name on this computer. The link cannot be told from it. */
const idOf = (token: string) => digest(token).slice(0, 16);
const folderOf = (id: string) => join(HOME, "folders", id);
/** Not in the room's folder: whoever watches is to see what the room made, not a program in it. */
const recordingOf = (id: string) => join(HOME, "recordings", id);
/** Removes what a closed room left. */
const forgetRoom = (id: string) => {
  for (const place of [folderOf(id), recordingOf(id)]) rmSync(place, { recursive: true, force: true });
};

/** An extension that the owner of this server put there. */
function extensionFolder(name: string): string {
  const place = join(HOME, "extensions", name);
  if (!isLoginName(name) || !existsSync(join(place, "manifest.json")))
    throw new Error(
      `This server has no extension "${name}": its owner puts the folder into ${dirname(place)}`,
    );
  return realpathSync(place);
}

const problem = (status: number, error: string, headers?: Record<string, string>) =>
  Response.json({ error }, { status, headers });
const done = () => new Response(null, { status: 204 });
const notFound = () => problem(404, "Not found");
const inputOf = ({ body }: Request) => (body ? new Response(body) : "ignore");
/** Ends a program with the request it is for. */
const endWith = ({ signal }: Request, { pid }: { pid: number }) =>
  signal.addEventListener("abort", () => stop(pid));

/** Output as text while it is one, and from the first byte that is none in base64: {"out"} or {"out", "base64"}. */
async function* encodeOutput(name: "out" | "err", from: ReadableStream<Uint8Array>): AsyncGenerator<object> {
  let isText = true;
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of from) {
    const bytes: Buffer = Buffer.concat([rest, chunk]);
    // A character may come in two pieces: up to three bytes wait for the next.
    const lead = bytes.subarray(-3).findLastIndex((byte) => byte >= 0xc0);
    const end: number = isText && lead >= 0 ? bytes.length - Math.min(3, bytes.length) + lead : bytes.length;
    const whole: string = bytes.subarray(0, end).toString();
    isText &&= !whole.includes("\ufffd");
    rest = isText ? bytes.subarray(end) : Buffer.alloc(0);
    if (!isText) yield { [name]: bytes.toString("base64"), base64: true };
    else if (whole) yield { [name]: whole };
  }
  if (rest.length) yield { [name]: rest.toString("base64"), base64: true };
}

/** Lines of JSON: what the command prints as it comes, and {"exit", "room"} last. */
function run(state: RoomState, command: string, request: Request): Response {
  const summary = summaryFrom(join(state.sandbox.folder, REQUEST_LOG));
  const child = startProgram(state, ["/bin/sh", "-c", command], inputOf(request), "pipe");
  endWith(request, child);
  const lines = new ReadableStream<string>({
    async start(to) {
      const say = (line: object) => to.enqueue(`${JSON.stringify(line)}\n`);
      const pass = async (name: "out" | "err", from: ReadableStream<Uint8Array>) => {
        for await (const line of encodeOutput(name, from)) say(line);
      };
      await Promise.all([pass("out", child.stdout), pass("err", child.stderr)]);
      const exit = await child.exited;
      say({ exit, room: await summary(state.until) });
      to.close();
    },
    cancel: () => stop(child.pid),
  });
  return new Response(lines.pipeThrough(new TextEncoderStream()), {
    headers: { "content-type": "application/x-ndjson" },
  });
}

type FileAccess = Pick<RoomState, "sandbox" | "home">;
// Files are read and written as a program in the room would: what it cannot reach, these cannot either.
async function writeFile(room: FileAccess, path: string, request: Request): Promise<Response> {
  const write = 'mkdir -p "$(dirname "$1")" && cat > "$1"';
  const child = startProgram(room, ["/bin/sh", "-c", write, "sh", path], inputOf(request), "pipe");
  endWith(request, child);
  return (await child.exited) ? problem(409, (await new Response(child.stderr).text()).trim()) : done();
}
async function readFile(room: FileAccess, path: string, request: Request): Promise<Response> {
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
    return problem(404, path.startsWith("./downloads/") ? `${why}. ${hint}` : why);
  }
  const stream = new ReadableStream({
    start: (to) => (first.value ? to.enqueue(first.value) : to.close()),
    async pull(to) {
      const { done, value } = await reader.read();
      if (done) to.close();
      else to.enqueue(value);
    },
    cancel: () => stop(child.pid),
  });
  return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
}

/** The recording, at …/recording/ so that its pictures are beside it. */
function recording(id: string, name: string, url: URL): Response {
  if (!existsSync(recordingOf(id))) return problem(404, "This room has no recording");
  if (!name && !url.pathname.endsWith("/")) return Response.redirect(`${url.pathname}/`, 302);
  // As it is now: the room may still be open.
  if (name === TIMELINE_FILE)
    return new Response(timelineScript(join(folderOf(id), REQUEST_LOG)), {
      headers: { "content-type": "text/javascript" },
    });
  if (!/^(?:\d+\.jpg|\w+\.js)?$/.test(name)) return notFound();
  return new Response(Bun.file(join(recordingOf(id), name || "index.html")));
}

const forCallers = ({ note, until }: RoomState) => ({ note, until: new Date(until).toISOString() });
async function end(state: RoomState): Promise<Response> {
  const trouble = await endRoom(state);
  return trouble ? Response.json({ trouble }) : done();
}

/** The folders of closed rooms, for as long as they are kept. */
class ClosedRooms {
  /** Where programs are written down that read what a closed room left. */
  readonly #home = join(HOME, "reading");

  constructor(private readonly keepDays: number) {
    makeProgramsFolder(this.#home);
    this.#tidy();
    setInterval(() => this.#tidy(), HOUR_MS).unref();
  }
  /** A folder's time is that of its log, which its room wrote last. */
  #tidy(): void {
    const place = join(HOME, "folders");
    mkdirSync(place, { recursive: true, mode: 0o700 });
    for (const id of readdirSync(place)) {
      const log = statSync(join(place, id, REQUEST_LOG), { throwIfNoEntry: false });
      const { mtimeMs } = log ?? statSync(join(place, id));
      if (Date.now() - mtimeMs > this.keepDays * 24 * HOUR_MS && !findRoom(homeOf(id))) forgetRoom(id);
    }
  }
  /** To read only, whether its room is open, ending or closed. */
  read(id: string, path: string, request: Request): Promise<Response> | Response {
    const folder = folderOf(id);
    if (!existsSync(folder)) return problem(404, "There is no such room");
    return readFile({ sandbox: { folder, readOnly: [folder], env: {} }, home: this.#home }, path, request);
  }
  answer(id: string, action: string | undefined, path: string, { method }: Request): Response {
    const folder = folderOf(id);
    if (!existsSync(folder)) return problem(404, "There is no such room");
    // Ending it again changes nothing. Only asking for its files does away with them, all of them.
    if (method === "DELETE" && !action) return done();
    if (method === "DELETE" && action === "files" && path === "./") {
      forgetRoom(id);
      return done();
    }
    const why = lastRoomIn(join(folder, REQUEST_LOG))?.why ?? "it failed";
    return problem(410, `This room is closed: ${why}. Its files can still be read`);
  }
}

export function serveRooms({ keys, host, port, address, rooms, mayBePrivate, keep }: ServerOptions) {
  const closedRooms = new ClosedRooms(keep);
  /** Rooms on their way: they are not in the list yet. */
  const opening = new Set<string>();
  const isKey = (request: Request) => {
    const given = digest(request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "");
    return keys.some((key) => timingSafeEqual(Buffer.from(given), Buffer.from(digest(key))));
  };
  /** A proxy in front of this server may have taken the TLS off. */
  const publicOrigin = ({ headers }: Request) =>
    `${headers.get("x-forwarded-proto") ?? "http"}://${headers.get("host")}`;

  const open = async (request: Request): Promise<Response> => {
    const isFull = new Set([...listRooms().map(([id]) => id), ...opening]).size >= rooms;
    if (isFull) return problem(503, `All ${rooms} rooms are taken`, { "retry-after": "10" });
    let asked: RoomRequest;
    let extensionOptions = {};
    try {
      asked = parseRequest(await request.json().catch(() => undefined));
      if (asked.extension) extensionOptions = { extensionFolder: extensionFolder(asked.extension) };
    } catch (error) {
      return problem(400, (error as Error).message);
    }
    const token = randomBytes(24).toString("base64url");
    const id = idOf(token);
    const folder = folderOf(id);
    const { recording, extension, ...rest } = asked;
    opening.add(id);
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const room = await startRoom({
        ...rest,
        ...extensionOptions,
        ...(recording && { recordingFolder: recordingOf(id) }),
        folder,
        home: homeOf(id),
        mayBePrivate,
      });
      const { page, refused, sandbox } = room;
      const link = `${address ?? publicOrigin(request)}/r/${token}`;
      const placeholders = (asked.secrets ?? []).map(({ name }) => [name, sandbox.env[name]]);
      return Response.json(
        {
          link,
          browser: `${link.replace(/^http/, "ws")}/browser`,
          // None yet if it takes long.
          page: page ?? null,
          refused,
          // What to type for each: the variables of the room.
          secrets: Object.fromEntries(placeholders),
          // Either somebody works in the room, or an extension does.
          ...(extension
            ? { inside: sandbox.env.BROWSER }
            : { instructions: instructions(asked, "The run command", room) }),
          until: forCallers(room).until,
        },
        { status: 201 },
      );
    } catch (error) {
      // What was asked for is right, but its site or this computer does not give it.
      return problem(502, (error as Error).message);
    } finally {
      opening.delete(id);
    }
  };

  /** /rooms and /logins, for whoever has a key. */
  const manage = async (request: Request, area: string, name?: string): Promise<Response> => {
    if (!isKey(request)) return problem(401, "Send the server's key: Authorization: Bearer …");
    const { method } = request;
    if (area === "rooms" && !name) {
      if (method === "POST") return open(request);
      const all = listRooms().map(([id, state]) => ({ id, ...forCallers(state) }));
      return method === "GET" ? Response.json({ rooms: all, most: rooms }) : notFound();
    }
    if (area === "logins" && !name)
      return method === "GET" ? Response.json({ logins: listLogins() }) : notFound();
    if (method !== "DELETE" || !name) return notFound();
    if (area === "rooms") {
      const state = findRoom(homeOf(name));
      return state ? end(state) : problem(404, "No such room is open");
    }
    if (!listLogins().includes(name)) return problem(404, "No such login");
    return forgetLogin(name)
      ? done()
      : problem(409, "An open room has this login and will save it: end that first");
  };

  /** What can be done with an open room, for whoever has its link. */
  const use = (request: Request, state: RoomState, action: string | undefined, path: string, url: URL) => {
    const { method } = request;
    switch (`${method} ${action ?? ""}`) {
      case "GET ":
        return Response.json(forCallers(state));
      case "DELETE ":
        return end(state);
      case "GET show":
        return liveViewPage();
      case "PUT files":
        // Without the browser, which writing a file has no use for.
        return writeFile({ ...state, sandbox: { ...state.sandbox, browser: undefined } }, path, request);
      case "DELETE files":
        return problem(409, "The room is still open: end it first");
      case "POST run": {
        if (state.hasExtension)
          return problem(409, "No programs run in a room with an extension: they could do all that it may");
        const command = url.searchParams.get("command");
        if (command) return run(state, command, request);
        return problem(
          400,
          "What to run goes into the address: /run?command=bun%20job.ts. The body is its input",
        );
      }
      default:
        return notFound();
    }
  };

  return Bun.serve<ForwardedConnection>({
    hostname: host,
    port,
    idleTimeout: 0,
    maxRequestBodySize: MAX_UPLOAD,
    async fetch(request, server) {
      const url = new URL(request.url);
      const [area, name, action, ...rest] = url.pathname.split("/").slice(1).map(decodeURIComponent);
      if (!area) return new Response("Belljar\n");
      if (area === "rooms" || area === "logins") return action ? notFound() : manage(request, area, name);
      if (area !== "r" || !name) return notFound();
      const id = idOf(name);
      if (action === "recording") return recording(id, rest.join("/"), url);
      const path = `./${rest.join("/")}`;
      if (action === "files" && request.method === "GET") return closedRooms.read(id, path, request);
      const state = findRoom(homeOf(id));
      if (!state) return closedRooms.answer(id, action, path, request);
      if (rest.length && action !== "files") return notFound();
      if (action === "browser" || action === "person") {
        const data: ForwardedConnection = {
          address: action === "browser" ? state.ownerAddress : state.personAddress,
          early: [],
        };
        if (server.upgrade(request, { data })) return undefined;
        return problem(426, "Connect to this with Playwright or Puppeteer, over CDP");
      }
      return use(request, state, action, path, url);
    },
    websocket: forwardWebSockets(),
    // An address with a wrong % in it, for one.
    error: (error) => problem(400, error.message),
  });
}
