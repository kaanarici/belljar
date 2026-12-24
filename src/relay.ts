// SPDX-License-Identifier: Apache-2.0
// The browser as programs in the room get it: each its own line to Chrome, so they do not disturb each other. All of
// a page is theirs. Kept from them is what reaches past the page: this computer's files, other proxies, the door.
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { keepCookies } from "./cookies.ts";
import type { Params } from "./line.ts";
import type { StandIns } from "./secrets.ts";
import type { ShellOptions } from "./shell.ts";

const PAGE = new Set(
  `Accessibility Animation Audits CSS CacheStorage Console DOM DOMDebugger DOMSnapshot DOMStorage Debugger Emulation
  EventBreakpoints Fetch HeapProfiler IO IndexedDB Input Inspector LayerTree Log Media Memory Network Overlay Page
  Performance PerformanceTimeline Preload Profiler Runtime Security ServiceWorker Storage WebAudio WebAuthn WebMCP`.split(
    /\s+/,
  ),
);
const WHOLE = new Set(
  `Browser.getVersion Browser.getWindowForTarget Browser.getWindowBounds Browser.setWindowBounds Browser.setPermission
  Browser.grantPermissions Browser.resetPermissions Browser.setDownloadBehavior Browser.cancelDownload Browser.close
  Target.getTargets Target.getTargetInfo Target.getBrowserContexts Target.createBrowserContext Target.createTarget
  Target.disposeBrowserContext Target.setDiscoverTargets Target.setAutoAttach Target.autoAttachRelated
  Target.attachToTarget Target.attachToBrowserTarget Target.detachFromTarget Target.activateTarget Target.closeTarget`.split(
    /\s+/,
  ),
);
/** Loads past the door, or believes any certificate. */
const NEVER =
  /^(?:Network\.loadNetworkResource|Security\.(?:setIgnoreCertificateErrors|handleCertificateError|setOverrideCertificateErrors)|Page\.setDownloadBehavior)$/;
const PAGES = /^(?:https?|about|data|blob):/i;
/** In a room with an extension, for whoever drives it. */
const EXTENSIONS = /^(?:Extensions\.getExtensions|chrome-extension:.*)$/;
const MAX_FRAME = 512 * 1024 * 1024;

interface RelayOptions {
  readonly hasExtension: boolean;
  readonly chrome: string;
  readonly folder: string;
  readonly downloads: string;
  readonly secrets: StandIns;
  /** Where to listen instead of at a port. */
  readonly socketFile?: string;
  /** A person takes the browser, or hands it back. */
  readonly onPerson: (what: "took over" | "handed back") => void;
  /** Copies a file as a program in the room would, to where such programs cannot change it. */
  readonly stage: (path: string) => Promise<string>;
  /** What a program sends the browser, before it goes there. */
  readonly onCommand: (method: string, params: Params, message: string) => void;
  /** A program has downloads go somewhere: the room is to hear of them too. */
  readonly onDownloadsTo: (params: Params) => Promise<unknown>;
  /** What a download is called in the room's folder. */
  readonly nameOf: (guid: string, suggested: string) => string;
  /** Until a download is there. */
  readonly filed: (guid: string) => Promise<unknown>;
}

const BEGINS = /^\{"method":"(?:Browser|Page)\.downloadWillBegin"/;
/** The guid of a download that has come to its end. */
const ENDED = /^\{"method":"Browser\.downloadProgress",.*?"guid":"([^"]+)".*"state":"(?:completed|canceled)"/;

function isInside(folder: string, path: unknown): boolean {
  try {
    return `${realpathSync(String(path))}${sep}`.startsWith(`${realpathSync(folder)}${sep}`);
  } catch {
    return false;
  }
}

/** A folder in the room's, by what it is and not by its name, which could lead elsewhere a moment later. */
function pinned(folder: string, path: unknown): string | undefined {
  const { dev, ino } = statSync(String(path), { throwIfNoEntry: false }) ?? {};
  // On Linux Chrome's box has nothing else to write to.
  const itself = process.platform === "darwin" ? `/.vol/${dev}/${ino}` : String(path);
  return isInside(folder, itself) ? itself : undefined;
}

/** The command as Chrome gets it; undefined if there is nothing to do. */
async function vet(
  method: string,
  params: Params,
  isWhole: boolean,
  options: RelayOptions,
): Promise<Params | undefined> {
  const [domain = ""] = method.split(".");
  const isExtensions = (words: unknown) => options.hasExtension && EXTENSIONS.test(String(words));
  if (isExtensions(method)) return params;
  if (NEVER.test(method) || !(WHOLE.has(method) || (PAGE.has(domain) && (domain !== "Fetch" || !isWhole))))
    throw new Error(`${method} reaches out of the room`);
  switch (method) {
    case "Browser.close":
      return undefined;
    case "Browser.setDownloadBehavior": {
      if (!/^allow/.test(String(params.behavior))) return params;
      // Under names of Chrome's own making, so that none is chosen by a site.
      const allowed = {
        ...params,
        behavior: "allowAndName",
        downloadPath: pinned(options.folder, params.downloadPath) ?? options.downloads,
      };
      await options.onDownloadsTo(allowed);
      return allowed;
    }
    case "Target.createBrowserContext":
      // It ends with the program that opened it: the next one is to find the room's own page.
      return { disposeOnDetach: true };
    case "Target.setAutoAttach":
    case "Target.attachToTarget":
      if (params.flatten !== true && params.autoAttach !== false)
        throw new Error(`${method} needs flatten: true`);
      return params;
    case "Page.navigate":
    case "Target.createTarget":
      if (params.url && !PAGES.test(String(params.url)) && !isExtensions(params.url))
        throw new Error(`${params.url} is not a page of the web`);
      return params;
    case "DOM.setFileInputFiles":
      return { ...params, files: await Promise.all((params.files as string[]).map(options.stage)) };
    case "Input.dispatchDragEvent":
      if ((params.data as { files?: unknown[] } | undefined)?.files?.length)
        throw new Error("A drag cannot carry files: set them on the page's file input");
  }
  return params;
}

interface Client {
  readonly chrome: WebSocket;
  readonly early: string[];
  /** Lines to the whole browser: none, which is this one, and those opened besides. */
  readonly whole: Set<string | undefined>;
  /** Commands that open one, until they are answered. */
  readonly opening: Set<number>;
  /** Commands go in the order they came, though some take a moment to look at. */
  turn: Promise<void>;
  /** So does what Chrome says, while something of it has to wait. */
  back?: Promise<void>;
}

interface Relay {
  /** As programs in the room know it. */
  readonly address: string;
  /** As this computer does, for programs elsewhere and for a person. */
  readonly outside: { readonly browser: string; readonly person: string };
  readonly place: NonNullable<ShellOptions["browser"]>;
  /** Whether a program has the browser, or a person has taken it. One who only looks on does not count. */
  isTaken(): boolean;
  /** When somebody last had a line to the browser; now, if one has. */
  lastUse(): number;
  close(): void;
}

export function openRelay(options: RelayOptions, onLeft: () => void): Relay {
  const secretPath = () => `/${randomBytes(24).toString("base64url")}`;
  /** Programs know the first. The second is the person's, who can make them wait. */
  const [path, personPath] = [secretPath(), secretPath()];
  let lastLeft = 0;
  const programs = new Set<object>();
  /** The people who have the browser. Programs wait for them. */
  const people = new Set<object>();
  let handedBack = Promise.withResolvers<void>();
  const hold = (person: object, isHeld: boolean) => {
    if (people.has(person) === isHeld) return;
    if (isHeld) people.add(person);
    else people.delete(person);
    if (people.size) return void (isHeld && people.size === 1 && options.onPerson("took over"));
    options.onPerson("handed back");
    handedBack.resolve();
    handedBack = Promise.withResolvers();
  };
  const server = Bun.serve<{ client?: Client; readonly isPerson: boolean }>({
    ...(options.socketFile ? { unix: options.socketFile } : { hostname: "127.0.0.1", port: 0 }),
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      const isPerson = pathname === personPath;
      if (!isPerson && pathname !== path) return new Response("Not found", { status: 404 });
      return server.upgrade(request, { data: { isPerson } })
        ? undefined
        : new Response("WebSocket only", { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME,
      backpressureLimit: MAX_FRAME,
      idleTimeout: 0,
      open(socket) {
        const chrome = new WebSocket(options.chrome);
        const client: Client = {
          chrome,
          early: [],
          whole: new Set([undefined]),
          opening: new Set(),
          turn: Promise.resolve(),
        };
        socket.data.client = client;
        if (!socket.data.isPerson) programs.add(client);
        chrome.onopen = () => {
          for (const message of client.early.splice(0)) chrome.send(message);
        };
        // What a site was told may come back in headers and events.
        chrome.onmessage = ({ data }) => {
          let text = String(data);
          if (BEGINS.test(text)) {
            const event = JSON.parse(text);
            const { guid, suggestedFilename } = event.params;
            event.params.suggestedFilename = options.nameOf(guid, suggestedFilename);
            text = JSON.stringify(event);
          }
          if (client.opening.size && text.startsWith('{"id":')) {
            const { id, result } = JSON.parse(text);
            if (client.opening.delete(id) && result) client.whole.add(result.sessionId);
          }
          const pass = () => void socket.send(keepCookies(options.secrets.hideInJson(text)));
          const [, download] = ENDED.exec(text) ?? [];
          if (!download && !client.back) return pass();
          const before = Promise.all([client.back, download && options.filed(download)]);
          const back = before.then(() => {
            pass();
            if (client.back === back) client.back = undefined;
          });
          client.back = back;
        };
        chrome.onclose = () => socket.close(1001, "the room is closed");
      },
      message(socket, message) {
        const { client, isPerson } = socket.data;
        if (!client) return;
        client.turn = client.turn.then(
          async () => {
            let id: unknown;
            let sessionId: string | undefined;
            const answer = (reply: object) => void socket.send(JSON.stringify({ id, sessionId, ...reply }));
            // Whatever a program sends, sense or not, the room goes on.
            try {
              const asked = JSON.parse(String(message));
              ({ id, sessionId } = asked);
              const { method, params = {}, hold: isHeld } = asked;
              if (isPerson && isHeld !== undefined) return hold(client, Boolean(isHeld));
              while (!isPerson && people.size) await handedBack.promise;
              const vetted = await vet(String(method), params, client.whole.has(sessionId), options);
              if (!vetted) return answer({ result: {} });
              if (!isPerson) options.onCommand(String(method), params, String(message));
              if (method === "Target.attachToBrowserTarget") client.opening.add(Number(id));
              const text = JSON.stringify({ id, method, params: vetted, sessionId });
              if (client.chrome.readyState === WebSocket.CONNECTING) client.early.push(text);
              else client.chrome.send(text);
            } catch (error) {
              answer({ error: { code: -32000, message: (error as Error).message } });
            }
          },
          () => {},
        );
      },
      close(socket) {
        const { client } = socket.data;
        client?.chrome.close();
        if (client) {
          programs.delete(client);
          hold(client, false);
        }
        lastLeft = Date.now();
        onLeft();
      },
    },
  });
  // Behind a socket file any port will do: the room's shell has them all to itself.
  const port = server.port ?? 9222;
  const { socketFile } = options;
  const inside = `ws://127.0.0.1:${port}`;
  const outside = socketFile ? `ws+unix://${socketFile}:` : inside;
  return {
    address: `${inside}${path}`,
    outside: { browser: `${outside}${path}`, person: `${outside}${personPath}` },
    place: { port, socketFile },
    isTaken: () => programs.size + people.size > 0,
    lastUse: () => (server.pendingWebSockets ? Date.now() : lastLeft),
    close: () => void server.stop(true),
  };
}
