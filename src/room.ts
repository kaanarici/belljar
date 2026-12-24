// SPDX-License-Identifier: Apache-2.0
// A room: one browser and one folder, with a wall around both.
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { startChrome } from "./chrome.ts";
import { Door } from "./door.ts";
import { Line } from "./line.ts";
import { Login } from "./login.ts";
import { RoomRecord } from "./record.ts";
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
  readonly sites: readonly string[];
  readonly secrets?: readonly Secret[];
  /** The name of a saved login to start from and to save at the end. */
  readonly login?: string;
  readonly minutes?: number;
  readonly requests?: number;
  /** A proxy to reach the sites through: http://user:password@host:port. */
  readonly proxy?: string;
  /** The process it belongs to, if it shall not outlast it. */
  readonly owner?: number;
  /** Whether a site may be this computer or in its network. A name that leads there never is by itself. */
  readonly mayBePrivate?: boolean;
}

const PAGE_FILE = `// The room's browser, as you left it. Playwright. End a script with process.exit().
import { chromium, type Page } from "playwright-core";
export const browser = await chromium.connectOverCDP(process.env.BROWSER!);
export const context = browser.contexts()[0]!;
/** When a page last went somewhere. One that does not answer, perhaps for an open dialog, comes last. */
const since = (one: Page) =>
  Promise.race([one.evaluate(() => performance.timeOrigin).catch(() => 0), new Promise<number>((done) => setTimeout(done, 500, 0))]);
const pages = context.pages();
const times = pages.length > 1 ? await Promise.all(pages.map(since)) : [0];
/** With several open, the one that went somewhere last. The others are in context.pages(), in no order. */
export const page = pages[times.indexOf(Math.max(...times))] ?? (await context.newPage());
`;

/** Bun and Node both look for packages beside the script. One that is there already is left alone. */
function putPackage(place: string): void {
  mkdirSync(dirname(place), { recursive: true });
  // The one of an earlier room may lead nowhere by now.
  if (lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(place);
  if (!existsSync(place)) symlinkSync(PLAYWRIGHT, place);
}

const MAX_MINUTES = 30_000;
/** Linux takes 107 characters for a socket file, and the longest name here is profile/control.sock. */
const MAX_HOME = 107 - 21;

/** Chrome asks its maker for this and that. It is refused like the rest, but says nothing about the work. */
const CHROMES_OWN = /(?:^|\.)(?:google|gstatic|googleapis)\.com(?::\d+)?$/;

const FIRST_PAGE_MS = 10_000;
const WHERE = `document.readyState !== "loading" && location.href !== "about:blank"
  ? JSON.stringify({ url: location.href, title: document.title }) : ""`;

/** Where the browser is once the first page can be read, so that nobody comes into a room before it. */
async function firstPage(line: Line, targetId: string): Promise<{ url: string; title: string } | undefined> {
  const { sessionId } = await line.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  let found = "";
  for (const until = Date.now() + FIRST_PAGE_MS; !found && Date.now() < until; await Bun.sleep(10)) {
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
  const downloads = join(folder, "downloads");
  for (const path of [home, join(home, "staged"), downloads, join(folder, ".tmp")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const sites = new Sites([...new Set([new URL(options.start).origin, ...options.sites])], mayBePrivate);
  // A site that cannot be reached is better known now than from an empty page.
  await sites.addressOfUrl(new URL(options.start));
  const secrets = new StandIns(options.secrets ?? []);
  const record = new RoomRecord(join(folder, "record.jsonl"));
  const spent = () => {
    if (Date.now() > until) return `the room's ${minutes} minutes are over`;
    return record.sent >= requests ? `all ${requests} requests are used` : undefined;
  };
  if (process.platform === "linux" && home.length > MAX_HOME)
    throw new Error(`${home} is too long a path for Linux: set BELLJAR_HOME to a shorter one`);
  /** Linux has no ports between room and computer, only files. */
  const socketFile = (name: string) =>
    process.platform === "linux" ? join(home, `${name}.sock`) : undefined;
  const wall = await buildWall({
    ...{ sites, spent, proxy: options.proxy, socketFile: socketFile("wall") },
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
  let door: Door | undefined;
  let sockets: Sockets | undefined;
  const line = await Line.open(chrome.address, (method, params, sessionId) => {
    if (method === "Fetch.requestPaused") door?.onPaused(params);
    else sockets?.onEvent(method, params, sessionId);
  });
  door = new Door(line, sites, secrets, record, spent);
  sockets = new Sockets(line, secrets, record, () => void (spent() && wall.cut()));
  await line.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await sockets.watch();
  await login?.putCookies(line);

  const shell: ShellOptions = { folder, readOnly: [record.path, downloads], env: secrets.env };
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
      onPerson: (what) => record.person(what),
    },
    saveDownloads,
  );
  writeFileSync(join(folder, "page.ts"), PAGE_FILE);
  for (const name of ["playwright-core", "playwright"]) putPackage(join(folder, "node_modules", name));
  const { targetInfos } = await line.send<{ targetInfos: { type: string; targetId: string }[] }>(
    "Target.getTargets",
  );
  const first = targetInfos.find(({ type }) => type === "page");
  const { targetId } = await line.send<{ targetId: string }>("Target.createTarget", { url: options.start });
  if (first) await line.send("Target.closeTarget", { targetId: first.targetId });
  const page = await firstPage(line, targetId);
  until = Date.now() + minutes * 60_000;

  /** At once, and nothing is saved. */
  const drop = () => {
    relay.close();
    chrome.kill();
    wall.close();
    rmSync(home, { recursive: true, force: true });
  };
  return {
    ended: chrome.ended,
    chromePid: chrome.pid,
    browser: relay.outside,
    page,
    until,
    shell: {
      ...shell,
      browser: relay.place,
      env: { ...shell.env, BROWSER: relay.address },
    } satisfies ShellOptions,
    drop,
    async close() {
      // From here on nobody but this room has the browser.
      relay.close();
      await login
        ?.save(line, profile, chrome.ended)
        .catch((error) => console.error(`Login not saved: ${error.message}`));
      drop();
    },
  };
}
