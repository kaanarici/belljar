// SPDX-License-Identifier: Apache-2.0
// The browser as programs get it: the DevTools protocol, checked command by command. Each program has a connection of
// its own to Chrome, so they do not disturb each other. While a person has taken over the browser, programs wait.
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import type { Endpoint } from "../network/egress-proxy.ts";
import { hideHttpOnlyCookies } from "../policy/cookies.ts";
import { whyRefused } from "../policy/devtools-commands.ts";
import type { Secrets } from "../policy/secrets.ts";
import type { Params } from "./devtools.ts";
import type { DownloadStart, Downloads } from "./downloads.ts";

const MAX_MESSAGE = 512 * 1024 * 1024;
const MAY_BE_DOWNLOAD = /"(?:Browser|Page)\.download/;

interface DevToolsProxyOptions {
  /** Chrome's own address. */
  readonly chrome: string;
  /** The folder of the room, and where in it downloads go. */
  readonly folder: string;
  readonly downloadFolder: string;
  readonly downloads: Downloads;
  readonly secrets: Secrets;
  readonly hasExtension: boolean;
  /** Where to listen; at any free port if left out. */
  readonly socketFile?: string;
  /** Copies a file as a program in the room would read it, to where such programs cannot change it. */
  readonly stage: (path: string) => Promise<string>;
  /** A program has downloads go somewhere: the room has to say so too, to go on hearing of them. */
  readonly onDownloadBehavior: (params: Params) => Promise<unknown>;
  readonly onPerson: (what: "took over" | "handed back") => void;
  /** Whenever somebody has left. */
  readonly onLeft: () => void;
}

/** A program in the room, one of whoever opened it, or a person at the live view. */
type Role = "program" | "owner" | "person";

export interface DevToolsProxy {
  /** For programs in the room: the address, and the port and endpoint behind it. */
  readonly address: string;
  readonly port: number;
  readonly endpoint: Endpoint;
  /** For the others, as this computer reaches them. */
  readonly owner: string;
  readonly person: string;
  /** Whether somebody could answer a dialog: a program, or a person who has taken over. */
  isInUse(): boolean;
  /** When somebody was last connected; now, if one is. */
  lastUse(): number;
  close(): void;
}

function isInside(folder: string, path: string): boolean {
  try {
    return `${realpathSync(path)}${sep}`.startsWith(`${realpathSync(folder)}${sep}`);
  } catch {
    return false;
  }
}
/** A folder in the room's, by what it is and not by its name, which could lead elsewhere a moment later. */
function pinned(folder: string, path: string): string | undefined {
  const { dev, ino } = statSync(path, { throwIfNoEntry: false }) ?? {};
  // On Linux Chrome's sandbox has nothing else to write to.
  const itself = process.platform === "darwin" ? `/.vol/${dev}/${ino}` : path;
  return isInside(folder, itself) ? itself : undefined;
}

/** People who have taken over the browser. */
class Holders {
  readonly #all = new Set<object>();
  #free = Promise.withResolvers<void>();

  constructor(private readonly onChange: (what: "took over" | "handed back") => void) {}

  get isHeld(): boolean {
    return this.#all.size > 0;
  }
  async whenFree(): Promise<void> {
    while (this.isHeld) await this.#free.promise;
  }
  set(person: object, isHolding: boolean): void {
    if (this.#all.has(person) === isHolding) return;
    const wasHeld = this.isHeld;
    if (isHolding) this.#all.add(person);
    else this.#all.delete(person);
    if (this.isHeld === wasHeld) return;
    this.onChange(this.isHeld ? "took over" : "handed back");
    if (this.isHeld) return;
    this.#free.resolve();
    this.#free = Promise.withResolvers();
  }
}

/** One connection, from a program to Chrome and back. */
class Connection {
  readonly #chrome: WebSocket;
  /** What came before Chrome was there. */
  readonly #early: string[] = [];
  /** Sessions with the whole browser: the connection itself, which has no name, and those attached to it. */
  readonly #browserSessions = new Set<string | undefined>([undefined]);
  /** Commands that attach such a session, until they are answered. */
  readonly #attaching = new Set<unknown>();
  /** Messages keep their order in each direction, though some take a moment. */
  #toChrome = Promise.resolve();
  #fromChrome?: Promise<void>;

  constructor(
    private readonly options: DevToolsProxyOptions,
    readonly role: Role,
    private readonly holders: Holders,
    private readonly client: Bun.ServerWebSocket<unknown>,
  ) {
    this.#chrome = new WebSocket(options.chrome);
    this.#chrome.onopen = () => {
      for (const message of this.#early.splice(0)) this.#chrome.send(message);
    };
    this.#chrome.onmessage = ({ data }) => this.#onChromeMessage(String(data));
    this.#chrome.onclose = () => client.close(1001, "the room is closed");
  }
  close(): void {
    this.#chrome.close();
    this.holders.set(this, false);
  }

  onMessage(text: string): void {
    this.#toChrome = this.#toChrome.then(async () => {
      let id: unknown;
      let sessionId: string | undefined;
      // Whatever a program sends, sense or not, the room goes on.
      try {
        const message = JSON.parse(text);
        ({ id, sessionId } = message);
        if (this.role === "person" && message.hold !== undefined)
          return this.holders.set(this, Boolean(message.hold));
        if (this.role !== "person") await this.holders.whenFree();
        const { method, params = {} } = message;
        if (method === "Browser.close") return this.#reply({ id, sessionId, result: {} });
        const isForBrowser = this.#browserSessions.has(sessionId);
        const why = whyRefused({ method, params, isForBrowser, hasExtension: this.options.hasExtension });
        if (why) throw new Error(why);
        if (method === "Target.attachToBrowserTarget") this.#attaching.add(id);
        const command = { id, sessionId, method, params: await this.#adjust(method, params) };
        this.#send(JSON.stringify(command));
      } catch (error) {
        this.#reply({ id, sessionId, error: { code: -32000, message: (error as Error).message } });
      }
    });
  }
  #reply(message: object): void {
    this.client.send(JSON.stringify(message));
  }
  #send(text: string): void {
    if (this.#chrome.readyState === WebSocket.CONNECTING) this.#early.push(text);
    else this.#chrome.send(text);
  }

  /** The parameters of a command as Chrome gets them. */
  async #adjust(method: string, params: Params): Promise<Params> {
    const { folder, downloadFolder, stage, onDownloadBehavior } = this.options;
    if (method === "Browser.setDownloadBehavior" && String(params.behavior).startsWith("allow")) {
      // Under names of Chrome's own making, so that no site chooses one.
      const downloadPath = pinned(folder, String(params.downloadPath)) ?? downloadFolder;
      const adjusted = { ...params, behavior: "allowAndName", downloadPath };
      await onDownloadBehavior(adjusted);
      return adjusted;
    }
    // It ends with the program that opened it: the next one is to find the room's own page.
    if (method === "Target.createBrowserContext") return { disposeOnDetach: true };
    if (method === "DOM.setFileInputFiles")
      return { ...params, files: await Promise.all((params.files as string[]).map(stage)) };
    return params;
  }

  /** Most messages are large and pass as they are. Only one that may concern the proxy is read. */
  #onChromeMessage(raw: string): void {
    if (this.#attaching.size) this.#noteAttached(raw);
    if (MAY_BE_DOWNLOAD.test(raw)) this.#onDownloadEvent(JSON.parse(raw), raw);
    else this.#passOn(raw);
  }
  #noteAttached(raw: string): void {
    const { id, result } = JSON.parse(raw);
    if (this.#attaching.delete(id) && result) this.#browserSessions.add(result.sessionId);
  }
  #onDownloadEvent(event: { method?: string; params?: Params }, raw: string): void {
    const { method, params = {} } = event;
    const { downloads } = this.options;
    if (method === "Browser.downloadWillBegin" || method === "Page.downloadWillBegin") {
      // The name it has in the room, which is another one for a second file of the same name.
      const suggestedFilename = downloads.nameOf(params as unknown as DownloadStart);
      this.#passOn(JSON.stringify({ ...event, params: { ...params, suggestedFilename } }));
    } else if (method === "Browser.downloadProgress" && params.state !== "inProgress")
      this.#passOn(raw, downloads.whenFiled(String(params.guid)));
    else this.#passOn(raw);
  }
  /** After what came before it, and after `ready`. */
  #passOn(text: string, ready?: Promise<unknown>): void {
    if (!ready && !this.#fromChrome) {
      this.#toClient(text);
      return;
    }
    const turn = Promise.all([this.#fromChrome, ready]).then(() => {
      this.#toClient(text);
      if (this.#fromChrome === turn) this.#fromChrome = undefined;
    });
    this.#fromChrome = turn;
  }
  #toClient(text: string): void {
    const { secrets, hasExtension } = this.options;
    const redacted = secrets.redactJson(text);
    // Whoever opened the room may save the state of its browser. An extension's room has no programs in it.
    const isTrusted = this.role !== "program" || hasExtension;
    this.client.send(isTrusted ? redacted : hideHttpOnlyCookies(redacted));
  }
}

export function startDevToolsProxy(options: DevToolsProxyOptions): DevToolsProxy {
  const paths = new Map<string, Role>();
  const pathFor = (role: Role) => {
    const path = `/${randomBytes(24).toString("base64url")}`;
    paths.set(path, role);
    return path;
  };
  const [program, owner, person] = [pathFor("program"), pathFor("owner"), pathFor("person")];
  const holders = new Holders(options.onPerson);
  const programs = new Set<Connection>();
  let lastLeft = 0;

  const server = Bun.serve<{ readonly role: Role; connection?: Connection }>({
    ...(options.socketFile ? { unix: options.socketFile } : { hostname: "127.0.0.1", port: 0 }),
    fetch(request, server) {
      const role = paths.get(new URL(request.url).pathname);
      if (!role) return new Response("Not found", { status: 404 });
      return server.upgrade(request, { data: { role } })
        ? undefined
        : new Response("WebSocket only", { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE,
      backpressureLimit: MAX_MESSAGE,
      idleTimeout: 0,
      open(socket) {
        const { role } = socket.data;
        const connection = new Connection(options, role, holders, socket);
        socket.data.connection = connection;
        if (role !== "person") programs.add(connection);
      },
      message: ({ data }, message) => data.connection?.onMessage(String(message)),
      close({ data }) {
        data.connection?.close();
        if (data.connection) programs.delete(data.connection);
        lastLeft = Date.now();
        options.onLeft();
      },
    },
  });
  // Behind a socket file any port will do: the sandbox has them all to itself.
  const port = server.port ?? 9222;
  const inside = `ws://127.0.0.1:${port}`;
  const outside = options.socketFile ? `ws+unix://${options.socketFile}:` : inside;
  return {
    address: inside + program,
    port,
    endpoint: options.socketFile ?? port,
    owner: outside + owner,
    person: outside + person,
    isInUse: () => programs.size > 0 || holders.isHeld,
    lastUse: () => (server.pendingWebSockets ? Date.now() : lastLeft),
    close: () => void server.stop(true),
  };
}
