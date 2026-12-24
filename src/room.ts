// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a wall around both.
import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { startChrome } from "./chrome.ts";
import { Dialogs } from "./dialogs.ts";
import { Door } from "./door.ts";
import { Downloads } from "./downloads.ts";
import { Film } from "./film.ts";
import { goToFirst } from "./first-page.ts";
import { lockFolder, ownPlaces, putPackages, RECORD } from "./folder.ts";
import { Line, type Params } from "./line.ts";
import { Login } from "./login.ts";
import { lastRun, makePlace, stopPrograms } from "./programs.ts";
import { RoomRecord } from "./record.ts";
import { openRelay } from "./relay.ts";
import { type Secret, StandIns } from "./secrets.ts";
import { inRoom, type ShellOptions } from "./shell.ts";
import { placeOf, Sites } from "./sites.ts";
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
  /** The folder of an extension for its browser. No programs run in such a room: they could do all that it may. */
  readonly extension?: string;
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

const MAX_MINUTES = 30_000;
/** Linux takes 107 characters for a socket file, and the longest name here is profile/control.sock. */
const MAX_HOME = 107 - 21;

/** Chrome asks its maker for this and that. It is refused like the rest, but says nothing about the work. */
const CHROMES_OWN = /(?:^|\.)(?:google|gstatic|googleapis)\.com(?::\d+)?$/;

export async function openRoom(options: RoomOptions) {
  const { folder, home, minutes = 60, requests = Number.POSITIVE_INFINITY } = options;
  const { mayBePrivate = false, readOnly: isReadOnly = false, extension } = options;
  const hasExtension = extension !== undefined;
  if (!(minutes > 0 && minutes <= MAX_MINUTES)) throw new Error(`minutes: from 1 to ${MAX_MINUTES}`);
  /** They count from when the room can be used. */
  let until = Number.POSITIVE_INFINITY;
  const sites = new Sites([...new Set([new URL(options.start).origin, ...options.allow])], mayBePrivate);
  // What cannot be reached is better known now than from an empty page or a sign-in that fails.
  await sites.addressesOfUrl(new URL(options.start));
  for (const { name, site } of options.secrets ?? []) {
    const { origin } = new URL(site);
    if (!sites.allowsUrl(new URL(site)))
      throw new Error(`${name} is for ${origin}, which is not a site of this room: allow that site too`);
  }
  lockFolder(folder);
  const record = new RoomRecord(join(folder, RECORD), options.start);
  const downloadFolder = join(folder, "downloads");
  makePlace(home);
  for (const path of [home, join(home, "staged"), downloadFolder, join(folder, ".tmp")])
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
  /** Where requests of the room are on their way to. */
  const asked = new Set<string>();
  const onAsked = (url: URL) => void asked.add(placeOf(url));
  const isAsked = async (place: string) => {
    // Chrome connects before a page asks, if the page says that it is going to.
    for (let i = 0; i < 50 && !asked.has(place); i++) await Bun.sleep(20);
    return asked.has(place);
  };
  const wall = await buildWall({
    ...{ sites, isAsked, isReadOnly, spent: overspent, proxy: options.proxy, socketFile: socketFile("wall") },
    onRefused: (what, why) => void (CHROMES_OWN.test(what) || record.held("CONNECT", what, why)),
    onSocket: (url) => sockets?.onOpened(url),
    // An extension that drives the browser gets to it like everyone who does.
    browser: hasExtension ? () => relay.place : undefined,
  });
  const profile = join(home, "profile");
  const login = options.login === undefined ? undefined : new Login(options.login);
  login?.putStorage(profile);
  const chrome = await startChrome({
    profile,
    wall: wall.place,
    reads: [join(home, "staged"), ...(hasExtension ? [extension] : [])],
    writes: [folder],
    hasExtension,
  });
  let door: Door | undefined;
  let sockets: Sockets | undefined;
  let film: Film | undefined;
  let dialogs: Dialogs | undefined;
  let downloads: Downloads | undefined;
  const line = new Line(chrome.pipe, (method, params, sessionId) => {
    if (method === "Fetch.requestPaused") door?.onPaused(params);
    else if (method === "Network.responseReceived") door?.onAnswered(params);
    else if (method === "Network.loadingFinished")
      door?.onThrough(String(params.requestId), sessionId).catch(() => {});
    else if (method === "Network.loadingFailed") door?.onFailed(params);
    else if (method.startsWith("Browser.download")) downloads?.onEvent(method, params);
    else if (method.startsWith("Page.javascriptDialog")) dialogs?.onEvent(method, params, sessionId);
    else if (method.startsWith("Page.")) film?.onEvent(method, params, sessionId);
    else sockets?.onEvent(method, params, sessionId);
  });
  // Chrome lets everything pass once the room does not hear of it.
  void line.ended.then(() => wall.close());
  // A page's own frame has the name of the page.
  const onLeaving = (frameId: string) => film?.onLeaving(sockets?.lines.get(frameId));
  door = new Door(line, sites, secrets, record, spent, isReadOnly, onAsked, onLeaving);
  if (options.film) film = new Film(options.film, line);
  sockets = new Sockets({
    ...{ line, secrets, record, isReadOnly },
    isOwn: (url) => hasExtension && url === relay.address,
    onSent: () => void (overspent() && wall.cut()),
    onPage: (sessionId) => void film?.follow(sessionId).catch(() => {}),
  });
  await line.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await sockets.watch();
  await login?.putCookies(line);

  const shell: ShellOptions = {
    folder,
    readOnly: ownPlaces(folder),
    env: secrets.env,
  };
  /** Done by a program in the room, which reaches nothing else, whatever leads out of the folder by now. */
  const inside = async (command: string[], alsoWrites?: string) => {
    const { command: whole, env } = inRoom({ ...shell, alsoWrites }, command);
    const child = Bun.spawn(whole, { env, cwd: folder, stdout: "ignore", stderr: "pipe" });
    const said = await new Response(child.stderr).text();
    return (await child.exited) ? said.trim() || "it failed" : undefined;
  };
  let copies = 0;
  const stage = async (path: string) => {
    copies += 1;
    const place = join(home, "staged", String(copies));
    mkdirSync(place);
    const copy = join(place, basename(path));
    const trouble = await inside(["/bin/cp", path, copy], place);
    if (trouble) throw new Error(`${path} cannot be read in the room: ${trouble}`);
    return copy;
  };
  downloads = new Downloads({
    folder: downloadFolder,
    stage,
    onFiled: (name, url) => record.downloaded(`downloads/${name}`, secrets.hide(url)),
  });
  const onDownloadsTo = (params: Params) =>
    line.send("Browser.setDownloadBehavior", { ...params, eventsEnabled: true }).catch(() => {});
  const saveDownloads = () => onDownloadsTo({ behavior: "allowAndName", downloadPath: downloadFolder });
  await saveDownloads();
  /** What programs typed last. */
  let keys = "";
  const relay = openRelay(
    {
      ...{ chrome: chrome.address, folder, downloads: downloadFolder, secrets, stage, onDownloadsTo },
      hasExtension,
      socketFile: socketFile("browser"),
      nameOf: (guid, suggested) => downloads?.nameOf(guid, suggested) ?? suggested,
      filed: (guid) => Promise.resolve(downloads?.filed(guid)),
      onCommand: (method, { type, text }, message) => {
        // Key by key it is in no single message.
        if (method === "Input.dispatchKeyEvent" && type === "keyDown")
          keys = `${keys}${text ?? ""}`.slice(-200);
        const names = secrets.namesIn(`${message}\n${keys}`);
        if (names.length) keys = "";
        for (const [name, origin] of names) record.typed(name, origin);
      },
      onPerson: (what) => {
        record.person(what);
        if (film) film.isPaused = what === "took over";
      },
    },
    () => {
      void saveDownloads();
      dialogs?.answer();
    },
  );
  dialogs = new Dialogs(line, relay.isTaken);
  if (hasExtension) await line.send("Extensions.loadUnpacked", { path: extension });
  putPackages(folder);
  // Chrome's own first page was there before the door, which is not told of what that page asks for.
  const pages = async () => {
    type Targets = { targetInfos: { type: string; targetId: string }[] };
    const { targetInfos } = await line.send<Targets>("Target.getTargets");
    return targetInfos.flatMap((one) => (one.type === "page" ? [one.targetId] : []));
  };
  const old = await pages();
  const { targetId } = await line.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  for (const one of old) await line.send("Target.closeTarget", { targetId: one });
  // It is closed a moment after Chrome says so, and no program is to find it.
  for (let i = 0; i < 200 && (await pages()).some((one) => old.includes(one)); i++) await Bun.sleep(5);
  const page = await goToFirst(line, sockets.lines.get(targetId), options.start, record).catch((error) => {
    record.closed(error.message);
    throw error;
  });
  until = Date.now() + minutes * 60_000;

  let isDropped = false;
  /** At once, and nothing is saved. */
  const drop = (why: string) => {
    if (isDropped) return;
    isDropped = true;
    // Before its programs end: whoever ran them asks the record why.
    door?.end();
    record.closed(why);
    relay.close();
    stopPrograms(home);
    chrome.kill();
    wall.close();
    film?.end(record.path);
    rmSync(home, { recursive: true, force: true });
  };
  return {
    /** Why, if it ends by itself. */
    ended: Promise.race([
      chrome.ended.then(() => "its browser ended"),
      line.ended.then(async (why) => {
        if (why) return why;
        // It is the browser that ended, most of the time.
        await Bun.sleep(200);
        return "it could not hear its browser any more";
      }),
    ]),
    chromePid: chrome.pid,
    ...relay.outside,
    lastUse: () => Math.max(relay.lastUse(), lastRun(home)),
    page,
    /** How many requests that took. */
    opening: record.sent,
    /** The sites it asked for in vain, the one it asked most often first. */
    refused: [...record.refused].sort(([, a], [, b]) => b - a).map(([origin]) => origin),
    isNewLogin: login?.isNew,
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
      const kept = await login?.save(line, profile, chrome.ended).then(
        (how) => `saved as ${options.login}${how}`,
        (error) => `The login was not saved: ${error.message}`,
      );
      door?.end();
      record.closed(why, kept);
      // Not the locks in there, which are the room's.
      await inside(["/bin/sh", "-c", "/bin/rm -rf .tmp/* .tmp/.[!.]*"]);
      drop(why);
    },
  };
}
