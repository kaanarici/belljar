// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a sandbox around both. This puts the parts together and takes them apart.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startChrome } from "./browser/chrome.ts";
import { DevTools } from "./browser/devtools.ts";
import { startDevToolsProxy } from "./browser/devtools-proxy.ts";
import { Dialogs } from "./browser/dialogs.ts";
import { Downloads } from "./browser/downloads.ts";
import { goToFirst } from "./browser/first-page.ts";
import { Recorder } from "./browser/recorder.ts";
import { RequestGate } from "./browser/request-gate.ts";
import { SavedLogin } from "./browser/saved-login.ts";
import { Targets } from "./browser/targets.ts";
import { startEgressProxy } from "./network/egress-proxy.ts";
import { type Reach, resolve } from "./network/resolve.ts";
import type { RoomRequest } from "./options.ts";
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
export type Room = Awaited<ReturnType<typeof openRoom>>;

const DEFAULT_MINUTES = 60;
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

/** A new page, and no other: Chrome's own first one was there before the room could watch it. */
async function openOnlyPage(devtools: DevTools): Promise<string> {
  const pages = async () => {
    const { targetInfos } = await devtools.send<{ targetInfos: { type: string; targetId: string }[] }>(
      "Target.getTargets",
    );
    return targetInfos.flatMap(({ type, targetId }) => (type === "page" ? [targetId] : []));
  };
  const old = await pages();
  const { targetId } = await devtools.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
  });
  for (const one of old) await devtools.send("Target.closeTarget", { targetId: one });
  // It is gone a moment after Chrome says so, and no program is to find it.
  for (let i = 0; i < 200 && (await pages()).some((one) => old.includes(one)); i++) await Bun.sleep(5);
  return targetId;
}

export async function openRoom(options: RoomOptions) {
  const { folder, home, start, recordingFolder, extensionFolder, mayBePrivate } = options;
  const { minutes = DEFAULT_MINUTES, requests = Number.POSITIVE_INFINITY } = options;
  const allowlist = new Allowlist([new URL(start).origin, ...(options.allow ?? [])]);
  await check(options, { allowlist, mayBePrivate });

  lockFolder(folder);
  const logFile = join(folder, REQUEST_LOG);
  const log = new RequestLog(logFile, start);
  const secrets = new Secrets(options.secrets ?? []);
  const downloadFolder = join(folder, DOWNLOADS);
  const stagedFolder = join(home, "staged");
  makeProgramsFolder(home);
  for (const path of [stagedFolder, downloadFolder, join(folder, ".tmp")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const sandbox: SandboxOptions = { folder, readOnly: ownPlaces(folder), env: secrets.placeholders };
  const stage = stager(sandbox, stagedFolder);
  /** Linux has no ports between room and computer, only files. */
  const socketFile = (name: string) =>
    process.platform === "linux" ? join(home, `${name}.sock`) : undefined;

  const egress = await startEgressProxy({
    ...{ allowlist, mayBePrivate, upstream: options.proxy, socketFile: socketFile("proxy") },
    onRefused: (host, why) => void (CHROMES_OWN.test(host) || log.refused("CONNECT", host, why)),
    ownBrowser: extensionFolder ? () => browser : undefined,
  });
  const profile = join(home, "profile");
  const login = options.login === undefined ? undefined : new SavedLogin(options.login);
  login?.restoreStorage(profile);
  const chrome = await startChrome({
    ...{ profile, proxy: egress.endpoint, writes: [folder], hasExtension: extensionFolder !== undefined },
    reads: [stagedFolder, ...(extensionFolder ? [extensionFolder] : [])],
  });

  // Each part listens to Chrome from here on. Nothing happens in it before the gate is open and all targets are watched.
  const devtools = new DevTools(chrome.pipe);
  // Chrome lets every request pass once the room does not hear of it.
  void devtools.ended.then(() => egress.close());
  const gate = new RequestGate({ devtools, allowlist, secrets, log, maxRequests: requests });
  const recorder = recordingFolder ? new Recorder(recordingFolder, devtools) : undefined;
  const downloads = new Downloads({
    ...{ devtools, folder: downloadFolder, stage },
    onFiled: (name, url, lost) => log.downloaded(`${DOWNLOADS}/${name}`, secrets.redact(url), lost),
  });
  const targets = new Targets({
    ...{ devtools, secrets, log },
    ownAddress: () => browser.address,
    onPage: (sessionId) => void recorder?.addPage(sessionId).catch(() => {}),
  });
  const setDownloadBehavior = (params: object) =>
    devtools.send("Browser.setDownloadBehavior", { ...params, eventsEnabled: true }).catch(() => {});
  const keepDownloads = () => setDownloadBehavior({ behavior: "allowAndName", downloadPath: downloadFolder });
  const browser = startDevToolsProxy({
    ...{ chrome: chrome.address, folder, downloadFolder, downloads, secrets, stage },
    hasExtension: extensionFolder !== undefined,
    socketFile: socketFile("browser"),
    onDownloadBehavior: setDownloadBehavior,
    onPerson(what) {
      log.person(what);
      if (recorder) recorder.isPaused = what === "took over";
    },
    onLeft() {
      void keepDownloads();
      dialogs.answerIfAlone();
    },
  });
  const dialogs = new Dialogs(devtools, browser.isInUse);
  await gate.open();
  await targets.attachToAll();
  await keepDownloads();
  await login?.restoreCookies(devtools);
  if (extensionFolder) await devtools.send("Extensions.loadUnpacked", { path: extensionFolder });
  putPackages(folder);
  const page = await goToFirst(devtools, targets.pages.get(await openOnlyPage(devtools)), start, log).catch(
    (error) => {
      log.closed(error.message);
      throw error;
    },
  );

  /** With the browser, for the programs in the room. What only the room writes is all there by now. */
  const programSandbox: SandboxOptions = {
    ...sandbox,
    readOnly: ownPlaces(folder),
    browser: { port: browser.port, endpoint: browser.endpoint },
    env: { ...sandbox.env, BROWSER: browser.address },
  };
  let isOver = false;
  /** At once, and nothing is saved. */
  const drop = (why: string) => {
    if (isOver) return;
    isOver = true;
    // Before its programs end: whoever ran them asks the log why.
    log.closed(why);
    browser.close();
    stopPrograms(home);
    chrome.kill();
    egress.close();
    recorder?.end(logFile);
    rmSync(home, { recursive: true, force: true });
  };
  return {
    /** They count from now, when the room can be used. */
    until: Date.now() + minutes * 60_000,
    page,
    chromePid: chrome.pid,
    /** For whoever opened the room, and for a person at the live view. */
    ownerAddress: browser.owner,
    personAddress: browser.person,
    /** Sites that the first page asked for in vain, the one it asked most often first. */
    refused: [...log.refusedSites].sort(([, a], [, b]) => b - a).map(([origin]) => origin),
    login: login && { isNew: login.isNew, isMine: login.isMine },
    sandbox: programSandbox,
    lastUse: () => Math.max(browser.lastUse(), lastRun(home)),
    /** Why, if it ends by itself. */
    ended: Promise.race([
      chrome.ended.then(() => "its browser ended"),
      devtools.ended.then(async (why) => {
        if (why) return why;
        // It is the browser that ended, most of the time.
        await Bun.sleep(200);
        return "it could not hear its browser any more";
      }),
    ]),
    drop,
    /** In good order: the login is saved and the last pictures are taken. */
    async close(why: string): Promise<void> {
      // From here on nobody but this room has the browser.
      browser.close();
      stopPrograms(home);
      await recorder?.takeLast();
      log.closed(why, await login?.save(devtools, profile, chrome.ended));
      await runInside(sandbox, ["/bin/sh", "-c", "/bin/rm -rf .tmp/* .tmp/.[!.]*"]);
      drop(why);
    },
  };
}
