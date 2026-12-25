// SPDX-License-Identifier: Apache-2.0
// The browser as programs see it: the DevTools protocol, with every command checked. Each program has its own
// connection to Chrome, so that they do not interfere with each other. While a person has taken over the browser,
// programs wait.
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import type { Endpoint } from "../network/egress-proxy.ts";
import { hideHttpOnlyCookies } from "../policy/cookies.ts";
import { whyRefused } from "../policy/devtools-commands.ts";
import type { Secrets } from "../policy/secrets.ts";
import type { PersonEvent } from "../storage/request-log.ts";
import type { Params } from "./devtools.ts";
import type { DownloadStart, Downloads } from "./downloads.ts";

const MAX_MESSAGE = 512 * 1024 * 1024;
const MAY_BE_DOWNLOAD = /"(?:Browser|Page)\.download/;
/** How Chrome begins the message about a new session. */
const ATTACHED = '{"method":"Target.attachedToTarget",';

interface DevToolsProxyOptions {
  /** The address of Chrome's own DevTools server. */
  readonly chrome: string;
  /** The folder of the room, and the one in it for downloads. */
  readonly folder: string;
  readonly downloadFolder: string;
  readonly downloads: Downloads;
  readonly secrets: Secrets;
  readonly hasExtension: boolean;
  /** The socket file to listen on; any free port if left out. */
  readonly socketFile?: string;
  /** Copies a file with the permissions of a program in the room, to a place where no such program can change it. */
  readonly stage: (path: string) => Promise<string>;
  /** Called when a program sets the download folder: the room has to set it too, to keep receiving download events. */
  readonly onDownloadBehavior: (params: Params) => Promise<unknown>;
  readonly onPerson: (what: PersonEvent) => void;
  /** Called whenever a client has disconnected. */
  readonly onLeft: () => void;
}

/** A program in the room, a program of the client that opened it, or a person in the live view. */
type Role = "program" | "owner" | "person";

export interface DevToolsProxy {
  /** For programs in the room: the address, and the port and endpoint behind it. */
  readonly address: string;
  readonly port: number;
  readonly endpoint: Endpoint;
  /** For the other two roles: addresses that work from this computer. */
  readonly owner: string;
  readonly person: string;
  /** Whether anyone could answer a dialog: a connected program, or a person who has taken over. */
  isInUse(): boolean;
  /** When a client was last connected; the current time if one is. */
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
/** A folder inside the room's, by its inode and not by its name, which could lead elsewhere a moment later. */
function pinned(folder: string, path: string): string | undefined {
  const { dev, ino } = statSync(path, { throwIfNoEntry: false }) ?? {};
  // On Linux the name is safe, because Chrome's sandbox has no other folder to write to.
  const itself = process.platform === "darwin" ? `/.vol/${dev}/${ino}` : path;
  return isInside(folder, itself) ? itself : undefined;
}

/** The people who have taken over the browser. */
class Holders {
  readonly #all = new Set<object>();
  #free = Promise.withResolvers<void>();

  constructor(private readonly onChange: (what: PersonEvent) => void) {}

  get isHeld(): boolean {
    return this.#all.size > 0;
  }
  async whenFree(): Promise<void> {
    while (this.isHeld) await this.#free.promise;
  }
  set(person: object, what: PersonEvent): void {
    const isHolding = what === "took over";
    if (this.#all.has(person) === isHolding) return;
    const wasHeld = this.isHeld;
    if (isHolding) this.#all.add(person);
    else this.#all.delete(person);
    if (this.isHeld === wasHeld) return;
    this.onChange(what);
    if (this.isHeld) return;
    this.#free.resolve();
    this.#free = Promise.withResolvers();
  }
}

/** The connection of one client to Chrome. */
class Connection {
  readonly #chrome: WebSocket;
  /** Messages that arrived before the connection to Chrome was open. */
  readonly #early: string[] = [];
  /** Sessions with a page, frame or worker. Any other is with the whole browser, as is the connection itself. */
  readonly #pageSessions = new Set<string>();
  /** These keep messages in order in each direction, although some are handled asynchronously. */
  #toChrome = Promise.resolve();
  #fromChrome?: Promise<void>;

  constructor(
    private readonly options: DevToolsProxyOptions,
    readonly role: Role,
    private readonly holders: Holders,
    private readonly client: Bun.ServerWebSocket<unknown>,
  ) {
    // Chrome would agree to compress every message, but within one computer that takes longer than it saves.
    const plain = { perMessageDeflate: false } satisfies Bun.WebSocketOptions;
    // The types of the DOM, which the tests need, do not know Bun's options.
    this.#chrome = new WebSocket(options.chrome, plain as never);
    this.#chrome.onopen = () => {
      for (const message of this.#early.splice(0)) this.#chrome.send(message);
    };
    this.#chrome.onmessage = ({ data }) => this.#onChromeMessage(String(data));
    this.#chrome.onclose = () => client.close(1001, "the room is closed");
  }
  close(): void {
    this.#chrome.close();
    this.holders.set(this, "was cut off");
  }

  onMessage(text: string): void {
    this.#toChrome = this.#toChrome.then(async () => {
      let id: unknown;
      let sessionId: string | undefined;
      // No message from a program, however malformed, may end the room.
      try {
        const message = JSON.parse(text);
        ({ id, sessionId } = message);
        if (this.role === "person" && message.hold !== undefined)
          return this.holders.set(this, message.hold ? "took over" : "handed back");
        if (this.role !== "person") await this.holders.whenFree();
        const { method, params = {} } = message;
        if (method === "Browser.close") return this.#reply({ id, sessionId, result: {} });
        const isForBrowser = !this.#pageSessions.has(sessionId ?? "");
        const why = whyRefused({ method, params, isForBrowser, hasExtension: this.options.hasExtension });
        if (why) throw new Error(why);
        // Written anew, so that Chrome cannot read a malformed message differently from how it was checked.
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

  /** Returns the parameters of a command as they are sent to Chrome. */
  async #adjust(method: string, params: Params): Promise<Params> {
    const { folder, downloadFolder, stage, onDownloadBehavior } = this.options;
    if (method === "Browser.setDownloadBehavior" && String(params.behavior).startsWith("allow")) {
      // Chrome generates the file names, so that no site can choose one.
      const downloadPath = pinned(folder, String(params.downloadPath)) ?? downloadFolder;
      const adjusted = { ...params, behavior: "allowAndName", downloadPath };
      await onDownloadBehavior(adjusted);
      return adjusted;
    }
    // The context ends with the program that opened it, so that the next program finds the room's own page.
    if (method === "Target.createBrowserContext") return { disposeOnDetach: true };
    if (method === "DOM.setFileInputFiles")
      return { ...params, files: await Promise.all((params.files as string[]).map(stage)) };
    return params;
  }

  /** Most messages are large and need no change here. Only those that may concern the proxy are parsed. */
  #onChromeMessage(raw: string): void {
    if (raw.startsWith(ATTACHED)) this.#noteAttached(JSON.parse(raw).params);
    if (MAY_BE_DOWNLOAD.test(raw)) this.#onDownloadEvent(JSON.parse(raw), raw);
    else this.#passOn(raw);
  }
  /** Chrome announces every session, whichever command it came from, before a program can use it. */
  #noteAttached({ sessionId, targetInfo }: Params): void {
    if ((targetInfo as { type: string }).type !== "browser") this.#pageSessions.add(String(sessionId));
  }
  #onDownloadEvent(event: { method?: string; params?: Params }, raw: string): void {
    const { method, params = {} } = event;
    const { downloads } = this.options;
    if (method === "Browser.downloadWillBegin" || method === "Page.downloadWillBegin") {
      // The file's name in the room, which differs if there already is a file with the suggested name.
      const suggestedFilename = downloads.nameOf(params as unknown as DownloadStart);
      this.#passOn(JSON.stringify({ ...event, params: { ...params, suggestedFilename } }));
    } else if (method === "Browser.downloadProgress" && params.state !== "inProgress")
      this.#passOn(raw, downloads.whenFiled(String(params.guid)));
    else this.#passOn(raw);
  }
  /** Sends a message after all those before it, and after `ready`. */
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
    // The client that opened the room may save the state of its browser. A room with an extension runs no programs.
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
  // Behind a socket file any port will do, because the sandbox has all ports to itself.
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
