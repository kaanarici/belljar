// SPDX-License-Identifier: Apache-2.0
// Rooms for others, over HTTP. Whoever has the key opens rooms; each room is one link, and whoever has the link has that
// room and nothing else. The server itself remembers nothing: rooms are processes of their own and outlast it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./home.ts";
import { sinceThen } from "./record.ts";
import type { RoomOptions } from "./room.ts";
import { endRoom, findRoom, homeOf, type RoomState, startRoom } from "./rooms.ts";
import { inRoom } from "./shell.ts";

export interface ServerOptions {
  readonly key: string;
  readonly host: string;
  readonly port: number;
  /** How many rooms may be open at once. */
  readonly rooms: number;
  readonly mayBePrivate: boolean;
}

const MAX_FRAME = 512 * 1024 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
/** A room's name on this computer. The link cannot be told from it. */
const idOf = (token: string) => digest(token).slice(0, 16);
const say = (status: number, error: string) => Response.json({ error }, { status });
interface Pipe {
  readonly address: string;
  room?: WebSocket;
  readonly early: string[];
}

/** Starts a program in the room with what is sent as its input. It ends with the request, or with the room. */
function start(state: RoomState, command: readonly string[], request: Request, withBrowser: boolean) {
  const { command: whole, env } = inRoom(
    withBrowser ? state.shell : { ...state.shell, browser: undefined },
    command,
  );
  return Bun.spawn(whole, {
    cwd: state.shell.folder,
    env,
    stdin: request.body ? new Response(request.body) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, state.until - Date.now()))]),
  });
}

/** Lines of JSON: {"out"} and {"err"} as they come, {"exit", "room"} last. */
function run(state: RoomState, command: string, request: Request): Response {
  const recordFile = join(state.shell.folder, "record.jsonl");
  const size = statSync(recordFile).size;
  const child = start(state, ["/bin/sh", "-c", command], request, true);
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
    cancel: () => child.kill("SIGKILL"),
  });
  return new Response(lines.pipeThrough(new TextEncoderStream()), {
    headers: { "content-type": "application/x-ndjson" },
  });
}

/** Files are read and written as a program in the room would: what it cannot reach, this cannot either. */
async function files(state: RoomState, path: string, request: Request): Promise<Response> {
  if (request.method === "PUT") {
    const child = start(
      state,
      ["/bin/sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path],
      request,
      false,
    );
    return (await child.exited)
      ? say(409, (await new Response(child.stderr).text()).trim())
      : new Response(null, { status: 204 });
  }
  const child = start(
    state,
    ["/bin/sh", "-c", 'if [ -d "$1" ]; then ls -1p "$1"; else cat "$1"; fi', "sh", path],
    request,
    false,
  );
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
      cancel: () => child.kill("SIGKILL"),
    }),
    { headers: { "content-type": "application/octet-stream" } },
  );
}

export function serveRooms({ key, host, port, rooms, mayBePrivate }: ServerOptions) {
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
  /** Rooms on their way: they are not in the list yet. */
  const opening = new Set<string>();
  const open = async (request: Request): Promise<Response> => {
    const asked = (await request.json().catch(() => undefined)) as Partial<RoomOptions> | undefined;
    if (!asked?.start || !URL.canParse(asked.start))
      return say(
        400,
        'Send {"start": "https://…"}, and "sites", "secrets", "login", "minutes", "requests" as you need them',
      );
    if (new Set([...all().map(({ id }) => id), ...opening]).size >= rooms)
      return say(503, `All ${rooms} rooms are taken`);
    const token = randomBytes(24).toString("base64url");
    const id = idOf(token);
    opening.add(id);
    try {
      const folder = join(HOME, "folders", id);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const { start, sites = [], secrets, login, minutes, requests } = asked;
      const wanted = { start, sites, secrets, login, minutes, requests, mayBePrivate };
      const { until, page } = await startRoom({ folder, home: homeOf(id), ...wanted });
      // A proxy in front of this one may have taken the TLS off.
      const scheme = request.headers.get("x-forwarded-proto") ?? "http";
      const link = `${scheme}://${request.headers.get("host")}/r/${token}`;
      return Response.json(
        {
          link,
          browser: `${link.replace(/^http/, "ws")}/browser`,
          page,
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
        await endRoom(state);
        return new Response(null, { status: 204 });
      }
      const state = area === "r" ? findRoom(homeOf(idOf(name))) : undefined;
      if (!state) return say(404, area === "r" ? "This room is closed, or never was" : "Not found");
      if (what === "browser") {
        const data: Pipe = { address: state.browser, early: [] };
        return server.upgrade(request, { data })
          ? undefined
          : say(426, "Connect to this with Playwright or Puppeteer, over CDP");
      }
      if (what === "run" && method === "POST")
        return run(state, url.searchParams.get("command") ?? "", request);
      if (what === "files") return files(state, `./${rest.map(decodeURIComponent).join("/")}`, request);
      if (what || !/^(?:GET|DELETE)$/.test(method)) return say(404, "Not found");
      if (method === "GET") return Response.json({ until: new Date(state.until).toISOString() });
      await endRoom(state);
      return new Response(null, { status: 204 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME,
      backpressureLimit: MAX_FRAME,
      idleTimeout: 0,
      open(socket) {
        const room = new WebSocket(socket.data.address);
        socket.data.room = room;
        room.onopen = () => {
          for (const message of socket.data.early.splice(0)) room.send(message);
        };
        room.onmessage = ({ data }) => void socket.send(data);
        room.onclose = () => socket.close(1001, "the room is closed");
      },
      message({ data }, message) {
        if (data.room?.readyState === WebSocket.OPEN) data.room.send(message);
        else data.early.push(String(message));
      },
      close: ({ data }) => data.room?.close(),
    },
  });
}
