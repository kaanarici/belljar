// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a sandbox around both. This puts the parts together and takes them apart.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FirstPage } from "./browser/first-page.ts";
import { profileIn, RoomBrowser } from "./browser/room-browser.ts";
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

/** What was asked for, and what whoever runs the room adds. */
export interface RoomOptions extends Omit<RoomRequest, "recording" | "extension"> {
  /** Where the programs in the room work. */
  readonly folder: string;
  /** Where the room keeps what they may not touch. */
  readonly home: string;
  /** The folder for a recording, if there shall be one. */
  readonly recordingFolder?: string;
  /** The folder of an extension for the browser. No programs run in such a room: they could do all that it may. */
  readonly extensionFolder?: string;
  /** Whether a site may be this computer or in its network. A name that leads there never is by itself. */
  readonly mayBePrivate: boolean;
  /** The process it belongs to, if it shall not outlast it. */
  readonly owner?: number;
}

const MAX_MINUTES = 30_000;
/** Linux takes 107 characters for a socket file, and the longest name here is profile/control.sock. */
const MAX_HOME = 107 - 21;
/** Chrome asks its maker for this and that. It is refused like the rest, but says nothing about the work. */
const CHROMES_OWN = /(?:^|\.)(?:google|gstatic|googleapis)\.com(?::\d+)?$/;

/** What would only show in the middle of the work is better known before it. */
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
  /** The minutes count from now, when the room can be used. */
  readonly until: number;
  /** Sites that the first page asked for in vain, the one it asked most often first. */
  readonly refused: readonly string[];
  readonly login?: { readonly isNew: boolean; readonly isMine: boolean };
  readonly chromePid: number;
  /** For whoever opened the room, and for a person at the live view. */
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
    this.login = login && { isNew: login.isNew, isMine: login.isMine };
    this.chromePid = browser.pid;
    this.ownerAddress = proxy.owner;
    this.personAddress = proxy.person;
    this.sandbox = {
      ...sandbox,
      // What only the room writes is all there by now.
      readOnly: ownPlaces(options.folder),
      browser: { port: proxy.port, endpoint: proxy.endpoint },
      env: { ...sandbox.env, BROWSER: proxy.address },
    };
  }

  /** When a program last ran in it or was connected to its browser. */
  lastUse(): number {
    return Math.max(this.parts.browser.proxy.lastUse(), lastRun(this.parts.options.home));
  }
  /** Why, if it ends by itself. */
  get ended(): Promise<string> {
    return this.parts.browser.ended;
  }

  /** In good order: the login is saved and the last pictures are taken. */
  async close(why: string): Promise<void> {
    const { options, log, browser, sandbox } = this.parts;
    // Before its programs end, as whoever ran them asks the log why.
    log.closing(why);
    stopPrograms(options.home);
    log.closed(why, await browser.close());
    await runInside(sandbox, ["/bin/sh", "-c", "/bin/rm -rf .tmp/* .tmp/.[!.]*"]);
    this.drop(why);
  }
  /** At once, and nothing is saved. */
  drop(why: string): void {
    if (this.#isOver) return;
    this.#isOver = true;
    const { options, log, logFile, egress, browser } = this.parts;
    // Before its programs end: whoever ran them asks the log why.
    log.closed(why);
    stopPrograms(options.home);
    browser.kill(logFile);
    egress.close();
    rmSync(options.home, { recursive: true, force: true });
  }
}

export async function openRoom(options: RoomOptions): Promise<Room> {
  const { folder, home, start, recordingFolder, extensionFolder, mayBePrivate } = options;
  const allowlist = new Allowlist([new URL(start).origin, ...(options.allow ?? [])]);
  await check(options, { allowlist, mayBePrivate });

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
  /** Linux has no ports between room and computer, only files. */
  const socketFile = (name: string) =>
    process.platform === "linux" ? join(home, `${name}.sock`) : undefined;

  const egress = await startEgressProxy({
    allowlist,
    mayBePrivate,
    upstream: options.proxy,
    socketFile: socketFile("proxy"),
    onRefused: (host, why) => void (CHROMES_OWN.test(host) || log.refused("CONNECT", host, why)),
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
