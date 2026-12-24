// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a wall around both.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { startChrome } from "./chrome.ts";
import { Door } from "./door.ts";
import { canFilm, Film } from "./film.ts";
import { Line } from "./line.ts";
import { Login } from "./login.ts";
import { hasPrograms, makePlace, stopPrograms } from "./programs.ts";
import { NOT_A_SITE, RoomRecord } from "./record.ts";
import { openRelay } from "./relay.ts";
import { type Secret, StandIns } from "./secrets.ts";
import { inRoom, PLAYWRIGHT, type ShellOptions } from "./shell.ts";
import { Sites } from "./sites.ts";
import { Sockets } from "./sockets.ts";
import { buildWall } from "./wall.ts";

export interface RoomOptions {
  /** Where the programs in the room work. */
  readonly folder: string;
  /** Where the room keeps what they may not touch. */
  readonly home: string;
  readonly start: string;
  /** Sites besides that of `start`. */
  readonly allow: readonly string[];
  readonly secrets?: readonly Secret[];
  /** The name of a saved login to start from and to save at the end. */
  readonly login?: string;
  /** Whether it may look only: no request that is meant to change something leaves. */
  readonly readOnly?: boolean;
  /** The folder for a film of the browser, if there shall be one. */
  readonly film?: string;
  readonly minutes?: number;
  readonly requests?: number;
  /** After how many minutes without a program in it, or a line to its browser, it closes. */
  readonly idle?: number;
  /** Words of whoever opens it, to know it again by. */
  readonly note?: string;
  /** A proxy to reach the sites through: http://user:password@host:port. */
  readonly proxy?: string;
  /** The process it belongs to, if it shall not outlast it. */
  readonly owner?: number;
  /** Whether a site may be this computer or in its network. A name that leads there never is by itself. */
  readonly mayBePrivate?: boolean;
}

/** The record of a room, in its folder. */
export const RECORD = "record.jsonl";
/** Where a film is in the folder of a room of this computer. */
export const FILM = "film";
const OURS = resolve(import.meta.dir, "../page");
const MARK = "The browser of a Belljar room";

const isOurs = (place: string) => {
  const about = join(place, "package.json");
  return !existsSync(place) || (existsSync(about) && readFileSync(about, "utf8").includes(MARK));
};

/** Before anything is written: what is there under the room's names has to be a room's. */
function checkNames(folder: string, film?: string): void {
  const places = [join(folder, "node_modules/belljar")].filter((place) => !isOurs(place));
  if (film && !canFilm(film)) places.push(film);
  const [first] = places;
  if (first) throw new Error(`${first} is yours. A room writes there: open it in another folder`);
}

/** What scripts can import, whichever runtime they are for: "belljar", and Playwright by both of its names. */
function putPackages(folder: string): void {
  const packages = join(folder, "node_modules");
  cpSync(OURS, join(packages, "belljar"), { recursive: true });
  for (const name of ["playwright-core", "playwright"]) {
    const place = join(packages, name);
    // The link of an earlier room may lead nowhere by now. A package of your own stays.
    if (lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(place);
    if (!existsSync(place)) symlinkSync(PLAYWRIGHT, place);
  }
}

const MAX_MINUTES = 30_000;
/** Linux takes 107 characters for a socket file, and the longest name here is profile/control.sock. */
const MAX_HOME = 107 - 21;

/** Chrome asks its maker for this and that. It is refused like the rest, but says nothing about the work. */
const CHROMES_OWN = /(?:^|\.)(?:google|gstatic|googleapis)\.com(?::\d+)?$/;

const FIRST_PAGE_MS = 10_000;
const WHERE = `document.readyState !== "loading" && location.href !== "about:blank" ? JSON.stringify({
  url: location.href, title: document.title, status: performance.getEntriesByType("navigation")[0]?.responseStatus,
}) : ""`;

export interface FirstPage {
  readonly url: string;
  readonly title: string;
  /** What the site answered: 200, 404. */
  readonly status?: number;
}

/** Goes to the first page and returns once it can be read, so that nobody comes into a room before it. Nothing if it
 * takes too long; an error if it cannot be had, as nobody can do anything with a page of Chrome's that says so. */
async function goToFirst(
  line: Line,
  targetId: string,
  start: string,
  record: RoomRecord,
): Promise<FirstPage | undefined> {
  const { sessionId } = await line.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const until = Date.now() + FIRST_PAGE_MS;
  const going = line.send<{ errorText?: string; isDownload?: boolean }>(
    "Page.navigate",
    { url: start },
    sessionId,
  );
  const went = await Promise.race([going, Bun.sleep(FIRST_PAGE_MS)]);
  if (went?.errorText && !went.isDownload) {
    const { url, why } = record.lastHeld ?? {};
    if (why === NOT_A_SITE)
      throw new Error(`${start} leads to ${url}, which is not a site of this room: allow it too`);
    throw new Error(`${start} cannot be had: ${why ?? went.errorText}`);
  }
  let found = "";
  for (; !found && !went?.isDownload && Date.now() < until; await Bun.sleep(10)) {
    // It fails while one document makes way for the next.
    const answer = await line
      .send<{ result: { value?: string } }>("Runtime.evaluate", { expression: WHERE }, sessionId)
      .catch(() => undefined);
    found = answer?.result.value ?? "";
  }
  await line.send("Target.detachFromTarget", { sessionId });
  return found ? JSON.parse(found) : undefined;
}

export async function openRoom(options: RoomOptions) {
  const { folder, home, minutes = 60, requests = Number.POSITIVE_INFINITY, mayBePrivate = false } = options;
  if (!(minutes > 0 && minutes <= MAX_MINUTES)) throw new Error(`minutes: from 1 to ${MAX_MINUTES}`);
  /** They count from when the room can be used. */
  let until = Number.POSITIVE_INFINITY;
  checkNames(folder, options.film);
  const sites = new Sites([...new Set([new URL(options.start).origin, ...options.allow])], mayBePrivate);
  // A site that cannot be reached is better known now than from an empty page.
  await sites.addressOfUrl(new URL(options.start));
  const record = new RoomRecord(join(folder, RECORD), options.start);
  const downloads = join(folder, "downloads");
  makePlace(home);
  for (const path of [home, join(home, "staged"), downloads, join(folder, ".tmp")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const secrets = new StandIns(options.secrets ?? []);
  const isLate = () => (Date.now() > until ? `the room's ${minutes} minutes are over` : undefined);
  const used = `all ${requests} requests are used`;
  /** Before a request is counted, and after. */
  const spent = () => isLate() ?? (record.sent >= requests ? used : undefined);
  const overspent = () => isLate() ?? (record.sent > requests ? used : undefined);
  if (process.platform === "linux" && home.length > MAX_HOME)
    throw new Error(`${home} is too long a path for Linux: set BELLJAR_HOME to a shorter one`);
  /** Linux has no ports between room and computer, only files. */
  const socketFile = (name: string) =>
    process.platform === "linux" ? join(home, `${name}.sock`) : undefined;
  const wall = await buildWall({
    ...{ sites, spent: overspent, proxy: options.proxy, socketFile: socketFile("wall") },
    onRefused: (what, why) => void (CHROMES_OWN.test(what) || record.held("CONNECT", what, why)),
  });
  const profile = join(home, "profile");
  const login = options.login === undefined ? undefined : new Login(options.login);
  login?.putStorage(profile);
  const chrome = await startChrome({
    profile,
    wall: wall.place,
    reads: [join(home, "staged")],
    writes: [folder],
  });
  const { readOnly: isReadOnly = false } = options;
  let door: Door | undefined;
  let sockets: Sockets | undefined;
  let film: Film | undefined;
  const line = await Line.open(chrome.address, (method, params, sessionId) => {
    if (method === "Fetch.requestPaused") door?.onPaused(params);
    else if (method === "Network.loadingFinished")
      door?.onThrough(String(params.requestId), sessionId).catch(() => {});
    else if (method.startsWith("Page.")) film?.onEvent(method, params, sessionId);
    else sockets?.onEvent(method, params, sessionId);
  });
  door = new Door(line, sites, secrets, record, spent, isReadOnly);
  if (options.film) film = new Film(options.film, line);
  sockets = new Sockets({
    ...{ line, secrets, record, isReadOnly, cut: wall.cut },
    onSent: () => void (overspent() && wall.cut()),
    onPage: (sessionId) => void film?.follow(sessionId).catch(() => {}),
  });
  await line.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await sockets.watch();
  await login?.putCookies(line);

  const shell: ShellOptions = {
    folder,
    readOnly: [record.path, downloads, join(folder, FILM)].filter((path) => existsSync(path)),
    env: secrets.env,
  };
  let copies = 0;
  const stage = async (path: string) => {
    copies += 1;
    const place = join(home, "staged", String(copies));
    mkdirSync(place);
    const copy = join(place, basename(path));
    const { command, env } = inRoom({ ...shell, alsoWrites: place }, ["/bin/cp", path, copy]);
    const { exitCode, stderr } = Bun.spawnSync(command, { env, cwd: folder, stderr: "pipe" });
    if (exitCode) throw new Error(`${path} cannot be read in the room: ${stderr.toString().trim()}`);
    return copy;
  };
  const saveDownloads = () =>
    line
      .send("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: downloads,
        eventsEnabled: true,
      })
      .catch(() => {});
  await saveDownloads();
  const relay = openRelay(
    {
      ...{ chrome: chrome.address, folder, downloads, secrets, stage },
      socketFile: socketFile("browser"),
      onPerson: (what) => {
        record.person(what);
        if (film) film.isPaused = what === "took over";
      },
    },
    saveDownloads,
  );
  putPackages(folder);
  const { targetInfos } = await line.send<{ targetInfos: { type: string; targetId: string }[] }>(
    "Target.getTargets",
  );
  const first = targetInfos.find(({ type }) => type === "page");
  const { targetId } =
    first ?? (await line.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" }));
  const page = await goToFirst(line, targetId, options.start, record);
  until = Date.now() + minutes * 60_000;

  /** At once, and nothing is saved. */
  const drop = (why: string) => {
    relay.close();
    stopPrograms(home);
    chrome.kill();
    wall.close();
    record.closed(why);
    film?.end(record.path);
    rmSync(home, { recursive: true, force: true });
  };
  return {
    ended: chrome.ended,
    chromePid: chrome.pid,
    ...relay.outside,
    isUsed: () => relay.isUsed() || hasPrograms(home),
    page,
    until,
    shell: {
      ...shell,
      browser: relay.place,
      env: { ...shell.env, BROWSER: relay.address },
    } satisfies ShellOptions,
    drop,
    async close(why: string) {
      // From here on nobody but this room has the browser.
      relay.close();
      stopPrograms(home);
      await film?.takeLast();
      const saved = login?.save(line, profile, chrome.ended).then(
        () => `saved as ${options.login}`,
        (error) => `The login was not saved: ${error.message}`,
      );
      record.closed(why, await saved);
      drop(why);
    },
  };
}
