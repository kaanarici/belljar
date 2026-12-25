// SPDX-License-Identifier: Apache-2.0
// Rooms over HTTP. Whoever has a key can open rooms. Each room has a link, which gives access to that room and to
// nothing else. Rooms are separate processes and outlive the server.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { answerPerson, type ForwardedConnection, forwardWebSockets } from "./browser/live-view.ts";
import { forgetLogin, isLoginName, listLogins } from "./browser/saved-login.ts";
import { TIMELINE_FILE, timelineScript } from "./browser/timeline.ts";
import { instructions } from "./instructions.ts";
import { parseRequest, type RoomRequest } from "./options.ts";
import { type RoomRecord, RoomRecords } from "./room-records.ts";
import { makeProgramsFolder, startProgram, stop } from "./sandbox/programs.ts";
import { HOME } from "./storage/home.ts";
import { lastHandBackIn, lastRoomIn, REQUEST_LOG, summaryFrom } from "./storage/request-log.ts";
import { endRoom, findRoom, homeOf, listRooms, type RoomState, startRoom } from "./supervision/rooms.ts";

interface ServerOptions {
  /** Each of them can open rooms: with two, one can be replaced while the other still works. */
  readonly keys: readonly string[];
  readonly host: string;
  readonly port: number;
  /** The public address of this server, for its links. Without it, they use the address the request was sent to. */
  readonly address?: string;
  /** How many rooms may be open at once. */
  readonly rooms: number;
  readonly allowsPrivate: boolean;
  /** For how many days the files of a room are kept after it has ended. */
  readonly keep: number;
}

const HOUR_MS = 3_600_000;
const MAX_UPLOAD = 4 * 1024 ** 3;

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
/** The id of a room on this computer. It does not reveal the link. */
const idOf = (token: string) => digest(token).slice(0, 16);
const folderOf = (id: string) => join(HOME, "folders", id);
/** Not in the room's folder: viewers have to see what the room recorded, and not what a program in it wrote. */
const recordingOf = (id: string) => join(HOME, "recordings", id);
const logOf = (id: string) => join(folderOf(id), REQUEST_LOG);

/** The server's own log: a line of JSON for whatever its owner may want to be told about. It never has a link. */
const say = (
  event: "opened" | "closed" | "not opened" | "refused",
  { id, note, site, why }: Partial<RoomRecord>,
) => console.log(JSON.stringify({ at: new Date().toISOString(), event, id, note, site, why }));

/** The folder of an extension that the owner of this server installed. */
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
/** Ends a program when the request it serves is cancelled. */
const endWith = ({ signal }: Request, { pid }: { pid: number }) =>
  signal.addEventListener("abort", () => stop(pid));

/** Yields {"out"} while the output is valid UTF-8, and {"out", "base64"} from the first invalid chunk on. */
async function* encodeOutput(name: "out" | "err", from: ReadableStream<Uint8Array>): AsyncGenerator<object> {
  let isText = true;
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of from) {
    const bytes: Buffer = Buffer.concat([rest, chunk]);
    // A character may be split between two chunks, so up to three bytes wait for the next one.
    const lead = bytes.subarray(-3).findLastIndex((byte) => byte >= 0xc0);
    const end: number = isText && lead >= 0 ? bytes.length - Math.min(3, bytes.length) + lead : bytes.length;
    const whole: string = bytes.subarray(0, end).toString();
    isText &&= !whole.includes("\ufffd");
    rest = isText ? bytes.subarray(end) : Buffer.alloc(0);
    if (!isText) yield { [name]: bytes.toString("base64"), base64: true };
    else if (whole) yield { [name]: whole };
  }
  const text = rest.toString();
  if (text.includes("\ufffd")) yield { [name]: rest.toString("base64"), base64: true };
  else if (text) yield { [name]: text };
}

/** Responds with lines of JSON: the output of the command as it arrives, and {"exit", "room"} last. */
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
// Files are read and written by a program in the sandbox, so these requests cannot reach more than such programs can.
async function writeFile(room: FileAccess, path: string, request: Request): Promise<Response> {
  const write = 'mkdir -p "$(dirname "$1")" && cat > "$1"';
  const child = startProgram(room, ["/bin/sh", "-c", write, "sh", path], inputOf(request), "pipe");
  endWith(request, child);
  return (await child.exited) ? problem(409, (await new Response(child.stderr).text()).trim()) : done();
}
async function readFile(room: FileAccess, path: string, request: Request): Promise<Response> {
  // Reading another kind of file, such as a named pipe, might never end.
  const read =
    'if [ -d "$1" ]; then ls -1p "$1"; elif [ -e "$1" ] && [ ! -f "$1" ]; then echo "$1: not a file" >&2; exit 1; else cat "$1"; fi';
  const child = startProgram(room, ["/bin/sh", "-c", read, "sh", path], "ignore", "pipe");
  endWith(request, child);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  // No output at all: the file is empty or does not exist.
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

/** Serves the recording. Its URL ends in a slash, so that the relative paths of its pictures work. */
function recording(id: string, name: string, url: URL): Response {
  if (!existsSync(recordingOf(id))) return problem(404, "This room has no recording");
  if (!name && !url.pathname.endsWith("/")) return Response.redirect(`${url.pathname}/`, 302);
  // Generated for each request, because the room may still be open.
  if (name === TIMELINE_FILE)
    return new Response(timelineScript(logOf(id)), {
      headers: { "content-type": "text/javascript" },
    });
  if (!/^(?:\d+\.jpg|\w+\.js)?$/.test(name)) return notFound();
  return new Response(Bun.file(join(recordingOf(id), name || "index.html")));
}

/** The part of an address that is a secret of the room: the one for a person gives them the browser and nothing else. */
const secretForPerson = ({ personAddress }: RoomState) =>
  personAddress.slice(personAddress.lastIndexOf("/") + 1);
const isSame = (one: string, other: string) =>
  timingSafeEqual(Buffer.from(digest(one)), Buffer.from(digest(other)));
async function end(state: RoomState): Promise<Response> {
  const trouble = await endRoom(state);
  return trouble ? Response.json({ trouble }) : done();
}

/** The files of closed rooms, until their time to be kept is over. */
class ClosedRooms {
  /** The home folder for the programs that read the files of closed rooms. */
  readonly #home = join(HOME, "reading");

  constructor(
    private readonly keepDays: number,
    private readonly records: RoomRecords,
  ) {
    makeProgramsFolder(this.#home);
    this.#tidy();
    setInterval(() => this.#tidy(), HOUR_MS).unref();
  }
  /** Deletes old folders. The age is that of the log, because the room writes to it last. */
  #tidy(): void {
    const place = join(HOME, "folders");
    mkdirSync(place, { recursive: true, mode: 0o700 });
    for (const id of readdirSync(place)) {
      const log = statSync(logOf(id), { throwIfNoEntry: false });
      const { mtimeMs } = log ?? statSync(join(place, id));
      if (Date.now() - mtimeMs > this.keepDays * 24 * HOUR_MS && !findRoom(homeOf(id))) this.forget(id);
    }
  }
  forget(id: string): void {
    this.records.forget(id);
    for (const place of [folderOf(id), recordingOf(id)]) rmSync(place, { recursive: true, force: true });
  }
  /** Read-only access, whether the room is open, ending or closed. */
  read(id: string, path: string, request: Request): Promise<Response> | Response {
    const folder = folderOf(id);
    if (!existsSync(folder)) return problem(404, "There is no such room");
    return readFile({ sandbox: { folder, readOnly: [folder], env: {} }, home: this.#home }, path, request);
  }
  answer(id: string, action: string | undefined, path: string, { method }: Request): Response {
    const folder = folderOf(id);
    if (!existsSync(folder)) return problem(404, "There is no such room");
    // Ending a room again changes nothing. Its files are deleted only on request, and only all at once.
    if (method === "DELETE" && !action) return done();
    if (method === "DELETE" && action === "files" && path === "./") {
      this.forget(id);
      return done();
    }
    const why = lastRoomIn(logOf(id))?.why ?? "it failed";
    return problem(410, `This room is closed: ${why}. Its files can still be read`);
  }
}

export function serveRooms({ keys, host, port, address, rooms, allowsPrivate, keep }: ServerOptions) {
  const records = new RoomRecords(logOf, (record) => say("closed", record));
  const closedRooms = new ClosedRooms(keep, records);
  /** Rooms that are still opening, which are not in the list yet. */
  const opening = new Set<string>();
  const isKey = (request: Request) => {
    const given = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
    return keys.some((key) => isSame(given, key));
  };
  /** A reverse proxy in front of this server may have terminated TLS. */
  const publicOrigin = ({ headers }: Request) =>
    address ?? `${headers.get("x-forwarded-proto") ?? "http"}://${headers.get("host")}`;
  const linkOf = (token: string, request: Request) => `${publicOrigin(request)}/r/${token}`;
  const forCallers = (id: string, state: RoomState, request: Request) => ({
    note: state.note,
    until: new Date(state.until).toISOString(),
    show: `${publicOrigin(request)}/show/${id}/${secretForPerson(state)}`,
  });

  const open = async (request: Request): Promise<Response> => {
    const isFull = new Set([...listRooms().map(([id]) => id), ...opening]).size >= rooms;
    if (isFull) {
      const why = `All ${rooms} rooms are taken`;
      say("not opened", { why });
      return problem(503, why, { "retry-after": "10" });
    }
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
    const site = new URL(asked.start).origin;
    const record = { id, token, site, note: asked.note, opened: new Date().toISOString() };
    opening.add(id);
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      records.save(record);
      const room = await startRoom({
        ...rest,
        ...extensionOptions,
        ...(recording && { recordingFolder: recordingOf(id) }),
        folder,
        home: homeOf(id),
        allowsPrivate,
        sharesDisk: true,
      });
      records.follow(record);
      say("opened", record);
      const { page, refused, sandbox, login } = room;
      const link = linkOf(token, request);
      const placeholders = (asked.secrets ?? []).map(({ name }) => [name, sandbox.env[name]]);
      return Response.json(
        {
          link,
          browser: `${link.replace(/^http/, "ws")}/browser`,
          folder: sandbox.folder,
          // Null if the page takes too long to load.
          page: page ?? null,
          refused,
          // The placeholder for each secret, from the environment variables of the room.
          secrets: Object.fromEntries(placeholders),
          login,
          // No programs run in a room with an extension, so it needs the browser's address and no instructions.
          ...(extension
            ? { inside: sandbox.env.BROWSER }
            : { instructions: instructions(asked, "The run command", room) }),
          ...forCallers(id, room, request),
        },
        { status: 201 },
      );
    } catch (error) {
      // The request was valid, but the site or this computer could not fulfill it.
      const why = (error as Error).message;
      closedRooms.forget(id);
      say("not opened", { ...record, why });
      return problem(502, why);
    } finally {
      opening.delete(id);
    }
  };

  /** Handles /rooms and /logins, for clients with a key. */
  const manage = async (request: Request, area: string, name?: string): Promise<Response> => {
    const { method } = request;
    if (!isKey(request)) {
      say("refused", { why: `a wrong key, or none, for ${method} /${area}` });
      return problem(401, "Send the server's key: Authorization: Bearer …");
    }
    if (area === "rooms" && !name) {
      if (method === "POST") return open(request);
      const all = listRooms().map(([id, state]) => {
        const token = records.tokenOf(id);
        return { id, link: token && linkOf(token, request), ...forCallers(id, state, request) };
      });
      return method === "GET" ? Response.json({ rooms: all, most: rooms }) : notFound();
    }
    if (area === "rooms" && name === "closed" && method === "GET") {
      const all = records.closed().map(({ token, ...rest }) => ({ ...rest, link: linkOf(token, request) }));
      return Response.json({ rooms: all });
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

  /** Handles requests to an open room, for clients with its link. */
  const use = (request: Request, id: string, state: RoomState, action = "", path: string, url: URL) => {
    const { method } = request;
    switch (`${method} ${action}`) {
      case "GET ":
        return Response.json({
          ...forCallers(id, state, request),
          handedBack: lastHandBackIn(join(state.sandbox.folder, REQUEST_LOG)) ?? null,
        });
      case "DELETE ":
        return end(state);
      case "PUT files":
        // Without the browser, because writing a file does not need it.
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
      if (area === "show") {
        const state = /^[\w-]+$/.test(name ?? "") && findRoom(homeOf(name ?? ""));
        if (state && !rest.length && isSame(action ?? "", secretForPerson(state)))
          return answerPerson(request, server, state.personAddress);
        return problem(404, "This room is closed, or this is not its address");
      }
      if (area !== "r" || !name) return notFound();
      const id = idOf(name);
      if (action === "recording") return recording(id, rest.join("/"), url);
      const path = `./${rest.join("/")}`;
      if (action === "files" && request.method === "GET") return closedRooms.read(id, path, request);
      const state = findRoom(homeOf(id));
      if (!state) return closedRooms.answer(id, action, path, request);
      if (rest.length && action !== "files") return notFound();
      if (action === "browser") {
        const data: ForwardedConnection = { address: state.ownerAddress, early: [] };
        if (server.upgrade(request, { data })) return undefined;
        return problem(426, "Connect to this with Playwright or Puppeteer, over CDP");
      }
      return use(request, id, state, action, path, url);
    },
    websocket: forwardWebSockets,
    // For example, a URL with an invalid percent encoding.
    error: (error) => problem(400, error.message),
  });
}
