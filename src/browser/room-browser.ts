// SPDX-License-Identifier: Apache-2.0
// The browser of a room: Chrome, and all that watches it, stands between it and programs, or keeps what it leaves.
import { join } from "node:path";
import type { Endpoint } from "../network/egress-proxy.ts";
import type { Allowlist } from "../policy/allowlist.ts";
import type { Secrets } from "../policy/secrets.ts";
import type { LoginOutcome, RequestLog } from "../storage/request-log.ts";
import { type Chrome, startChrome } from "./chrome.ts";
import { DevTools } from "./devtools.ts";
import { type DevToolsProxy, startDevToolsProxy } from "./devtools-proxy.ts";
import { Dialogs } from "./dialogs.ts";
import { Downloads } from "./downloads.ts";
import { type FirstPage, goToFirst } from "./first-page.ts";
import { Recorder } from "./recorder.ts";
import { RequestGate } from "./request-gate.ts";
import { SavedLogin } from "./saved-login.ts";
import { Targets } from "./targets.ts";

interface RoomBrowserOptions {
  readonly allowlist: Allowlist;
  readonly secrets: Secrets;
  readonly log: RequestLog;
  readonly maxRequests: number;
  /** The folder of the room, and the one in it for downloads. */
  readonly folder: string;
  readonly downloadFolder: string;
  /** Where Chrome keeps its own things. */
  readonly profile: string;
  /** Where files for its uploads are copied to, and what copies them. */
  readonly stagedFolder: string;
  readonly stage: (path: string) => Promise<string>;
  /** The only way out. */
  readonly egress: Endpoint;
  /** Where programs find it; at any free port if left out. */
  readonly socketFile?: string;
  readonly login?: string;
  readonly recordingFolder?: string;
  readonly extensionFolder?: string;
}

/** A new page, and no other: Chrome's own first one was there before anything could watch it. */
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

export class RoomBrowser {
  readonly pid: number;
  /** The way to it for programs, for whoever opened the room and for people. */
  readonly proxy: DevToolsProxy;
  readonly login?: SavedLogin;
  readonly #chrome: Chrome;
  readonly #devtools: DevTools;
  readonly #recorder?: Recorder;
  readonly #targets: Targets;

  /** Starts it, without a page yet. */
  static async start(options: RoomBrowserOptions): Promise<RoomBrowser> {
    const { profile, folder, stagedFolder, extensionFolder, egress } = options;
    const login = options.login === undefined ? undefined : new SavedLogin(options.login);
    login?.restoreStorage(profile);
    const chrome = await startChrome({
      profile,
      proxy: egress,
      writes: [folder],
      hasExtension: extensionFolder !== undefined,
      reads: [stagedFolder, ...(extensionFolder ? [extensionFolder] : [])],
    });
    const browser = new RoomBrowser(options, chrome, login);
    await browser.#prepare();
    return browser;
  }

  /** Each part listens to Chrome from here on. Nothing happens in it before the gate is open. */
  private constructor(
    private readonly options: RoomBrowserOptions,
    chrome: Chrome,
    login?: SavedLogin,
  ) {
    const { secrets, log, folder, downloadFolder, stage, recordingFolder } = options;
    const devtools = new DevTools(chrome.pipe);
    this.pid = chrome.pid;
    this.login = login;
    this.#chrome = chrome;
    this.#devtools = devtools;
    this.#recorder = recordingFolder ? new Recorder(recordingFolder, devtools) : undefined;
    this.#targets = new Targets({
      devtools,
      secrets,
      log,
      ownAddress: () => this.proxy.address,
      onPage: (sessionId) => void this.#recorder?.addPage(sessionId).catch(() => {}),
    });
    const downloads = new Downloads({
      devtools,
      folder: downloadFolder,
      stage,
      onFiled: (path, url, lost) => log.downloaded(path, secrets.redact(url), lost),
    });
    this.proxy = startDevToolsProxy({
      chrome: chrome.address,
      folder,
      downloadFolder,
      downloads,
      secrets,
      stage,
      hasExtension: options.extensionFolder !== undefined,
      socketFile: options.socketFile,
      onDownloadBehavior: (params) => this.#setDownloadBehavior(params),
      onPerson: (what) => {
        log.person(what);
        if (this.#recorder) this.#recorder.isPaused = what === "took over";
      },
      onLeft: () => {
        void this.#keepDownloads();
        dialogs.answerIfAlone();
      },
    });
    const dialogs = new Dialogs(devtools, this.proxy.isInUse);
  }

  async #prepare(): Promise<void> {
    const { allowlist, secrets, log, maxRequests, extensionFolder } = this.options;
    const gate = new RequestGate({ devtools: this.#devtools, allowlist, secrets, log, maxRequests });
    await gate.open();
    await this.#targets.attachToAll();
    await this.#keepDownloads();
    await this.login?.restoreCookies(this.#devtools);
    if (extensionFolder) await this.#devtools.send("Extensions.loadUnpacked", { path: extensionFolder });
  }
  #setDownloadBehavior(params: object): Promise<unknown> {
    const all = { ...params, eventsEnabled: true };
    return this.#devtools.send("Browser.setDownloadBehavior", all).catch(() => {});
  }
  /** A program may have had them elsewhere. */
  #keepDownloads(): Promise<unknown> {
    return this.#setDownloadBehavior({
      behavior: "allowAndName",
      downloadPath: this.options.downloadFolder,
    });
  }

  /** Returns once the page can be read; nothing if that takes too long, and an error if it cannot be had. */
  async open(start: string): Promise<FirstPage | undefined> {
    const targetId = await openOnlyPage(this.#devtools);
    return goToFirst(this.#devtools, this.#targets.pages.get(targetId), start, this.options.log);
  }

  /** Once nobody watches it any more. Chrome then lets every request pass, so nothing may reach a network. */
  get unwatched(): Promise<unknown> {
    return this.#devtools.ended;
  }
  /** Why, if it ends by itself. */
  get ended(): Promise<string> {
    return Promise.race([
      this.#chrome.ended.then(() => "its browser ended"),
      this.#devtools.ended.then(async (why) => {
        if (why) return why;
        // It is the browser that ended, most of the time.
        await Bun.sleep(200);
        return "it could not hear its browser any more";
      }),
    ]);
  }

  /** In good order: takes the last pictures and saves the login. */
  async close(): Promise<LoginOutcome | undefined> {
    this.proxy.close();
    await this.#recorder?.takeLast();
    return this.login?.save(this.#devtools, this.options.profile, this.#chrome.ended);
  }
  /** At once. `logFile` goes into the recording. */
  kill(logFile: string): void {
    this.proxy.close();
    this.#chrome.kill();
    this.#recorder?.end(logFile);
  }
}

export const profileIn = (home: string) => join(home, "profile");
