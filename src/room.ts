// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a sandbox around both. This file assembles the parts and shuts them down.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type InstalledChrome, profileIn } from "./browser/chrome.ts";
import type { FirstPage } from "./browser/first-page.ts";
import { RoomBrowser } from "./browser/room-browser.ts";
import { type EgressProxy, startEgressProxy } from "./network/egress-proxy.ts";
import { type Reach, resolve } from "./network/resolve.ts";
import { DEFAULT_MINUTES, type RoomRequest } from "./options.ts";
import { Allowlist, portOf } from "./policy/allowlist.ts";
import { Secrets } from "./policy/secrets.ts";
import { DOWNLOADS, lockFolder, ownPlaces, putPackages } from "./room-folder.ts";
import type { SandboxOptions } from "./sandbox/index.ts";
import { lastRun, makeProgramsFolder, stopPrograms } from "./sandbox/programs.ts";
import { runInside, stager } from "./sandbox/stage.ts";
import { REQUEST_LOG, RequestLog } from "./storage/request-log.ts";

/** What the user asked for, and what the command line or the server adds. */
export interface RoomOptions extends Omit<RoomRequest, "recording" | "extension"> {
  /** The working folder of the programs in the room. */
  readonly folder: string;
  /** The folder for data that those programs must not touch. */
  readonly home: string;
  /** The folder for a recording, if there is to be one. */
  readonly recordingFolder?: string;
  /** The folder of a browser extension. No programs run in such a room, as they could use all of its permissions. */
  readonly extensionFolder?: string;
  /** Whether a site may be this computer or in its network. A name that merely resolves to one is always refused. */
  readonly allowsPrivate: boolean;
  /** Whether other rooms depend on the same disk: this one ends when it takes more than what is left. */
  readonly sharesDisk?: boolean;
  /** The process that the room belongs to, if the room has to end with it. */
  readonly owner?: number;
  /** Found while the process of the room was starting; undefined to look for it now. */
  readonly chrome?: InstalledChrome;
}

const MAX_MINUTES = 30_000;
/** Linux limits the path of a socket file to 107 characters, and the longest name here is /profile/control.sock. */
const MAX_HOME = 107 - 21;
/** Chrome contacts Google on its own. That is refused too, but not logged, as it says nothing about the user's work. */
const CHROMES_OWN = /(?:^|\.)(?:google|gstatic|googleapis)\.com(?::\d+)?$/;

/** Finds problems before the room opens that would otherwise only show later. */
async function check(options: RoomOptions, reach: Reach): Promise<void> {
  const { start, secrets = [], minutes = DEFAULT_MINUTES, home } = options;
  if (minutes > MAX_MINUTES) throw new Error(`minutes: ${MAX_MINUTES} at most`);
  if (process.platform === "linux" && home.length > MAX_HOME)
    throw new Error(`${home} is too long a path for Linux: set BELLJAR_HOME to a shorter one`);
  const url = new URL(start);
  await resolve(url.hostname, portOf(url), reach);
  for (const { name, site } of secrets)
    if (!reach.allowlist.allowsUrl(new URL(site)))
      throw new Error(
        `${name} is for ${new URL(site).origin}, which is not a site of this room: allow that site too`,
      );
}

interface Parts {
  readonly options: RoomOptions;
  readonly log: RequestLog;
  readonly logFile: string;
  readonly egress: EgressProxy;
  readonly browser: RoomBrowser;
  /** For programs that need no browser. */
  readonly sandbox: SandboxOptions;
}

export class Room {
  /** Counted from now, when the room can be used. */
  readonly until: number;
  /** Sites that the first page requested but the room does not allow, the most requested first. */
  readonly refused: readonly string[];
  readonly login?: { readonly isNew: boolean; readonly isSavedHere: boolean };
  readonly chromePid: number;
  /** The addresses of the browser for the client that opened the room, and for a person in the live view. */
  readonly ownerAddress: string;
  readonly personAddress: string;
  /** For the programs in the room. */
  readonly sandbox: SandboxOptions;
  #isOver = false;

  constructor(
    private readonly parts: Parts,
    readonly page?: FirstPage,
  ) {
    const { options, log, browser, sandbox } = parts;
    const { login, proxy } = browser;
    this.until = Date.now() + (options.minutes ?? DEFAULT_MINUTES) * 60_000;
    this.refused = [...log.refusedSites].sort(([, a], [, b]) => b - a).map(([origin]) => origin);
    this.login = login && { isNew: login.isNew, isSavedHere: login.isSavedHere };
    this.chromePid = browser.pid;
    this.ownerAddress = proxy.owner;
    this.personAddress = proxy.person;
    this.sandbox = {
      ...sandbox,
      // All paths that only the room may write exist by now.
      readOnly: ownPlaces(options.folder),
      browser: { port: proxy.port, endpoint: proxy.endpoint },
      env: { ...sandbox.env, BROWSER: proxy.address },
    };
  }

  /** When a program last ran in the room or was connected to its browser. */
  lastUse(): number {
    return Math.max(this.parts.browser.proxy.lastUse(), lastRun(this.parts.options.home));
  }
  /** Resolves with the reason if the browser ends without having been closed. */
  get ended(): Promise<string> {
    return this.parts.browser.ended;
  }

  /** Closes the room properly: saves the login and takes the last pictures. */
  async close(why: string): Promise<void> {
    const { options, log, browser, sandbox } = this.parts;
    // Before its programs end, as whoever ran them asks the log why.
    log.closing(why);
    stopPrograms(options.home);
    log.closed(why, await browser.close());
    const emptied = runInside(sandbox, ["/bin/sh", "-c", "/bin/rm -rf .tmp/* .tmp/.[!.]*"]);
    this.terminate(why);
    await emptied;
  }
  /** Ends the room at once and saves nothing. */
  terminate(why: string): void {
    if (this.#isOver) return;
    this.#isOver = true;
    const { options, log, logFile, egress, browser } = this.parts;
    // Log this before the programs end, because whoever ran them then reads the reason from the log.
    log.closed(why);
    stopPrograms(options.home);
    browser.kill(logFile);
    egress.close();
    rmSync(options.home, { recursive: true, force: true });
  }
}

export async function openRoom(options: RoomOptions): Promise<Room> {
  const { folder, home, start, recordingFolder, extensionFolder, allowsPrivate } = options;
  const allowlist = new Allowlist([new URL(start).origin, ...(options.allow ?? [])]);
  await check(options, { allowlist, allowsPrivate });

  lockFolder(folder);
  const logFile = join(folder, REQUEST_LOG);
  const log = new RequestLog(logFile, start);
  const secrets = new Secrets(options.secrets ?? []);
  const [downloadFolder, stagedFolder] = [join(folder, DOWNLOADS), join(home, "staged")];
  makeProgramsFolder(home);
  for (const path of [stagedFolder, downloadFolder, join(folder, ".tmp")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  putPackages(folder);
  const sandbox: SandboxOptions = { folder, readOnly: ownPlaces(folder), env: secrets.placeholders };
  /** On Linux the sandboxes have separate networks, so socket files take the place of ports. */
  const socketFile = (name: string) =>
    process.platform === "linux" ? join(home, `${name}.sock`) : undefined;

  const egress = await startEgressProxy({
    allowlist,
    allowsPrivate,
    upstream: options.proxy,
    socketFile: socketFile("proxy"),
    onRefused: (host, why) =>
      void (CHROMES_OWN.test(host) || log.refused("CONNECT", secrets.redact(host), why)),
    ownBrowser: extensionFolder ? () => browser.proxy : undefined,
  });
  const browser = await RoomBrowser.start({
    allowlist,
    secrets,
    log,
    maxRequests: options.requests ?? Number.POSITIVE_INFINITY,
    folder,
    downloadFolder,
    stagedFolder,
    stage: stager(sandbox, stagedFolder),
    installed: options.chrome,
    profile: profileIn(home),
    egress: egress.endpoint,
    socketFile: socketFile("browser"),
    login: options.login,
    recordingFolder,
    extensionFolder,
  });
  void browser.unwatched.then(() => egress.close());
  try {
    const page = await browser.open(start);
    return new Room({ options, log, logFile, egress, browser, sandbox }, page);
  } catch (error) {
    log.closed((error as Error).message);
    throw error;
  }
}
