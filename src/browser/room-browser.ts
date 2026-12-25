// SPDX-License-Identifier: Apache-2.0
// The browser of a room: Chrome, and the parts that monitor it, control access to it or store what it produces.
import type { Endpoint } from "../network/egress-proxy.ts";
import type { Allowlist } from "../policy/allowlist.ts";
import type { Secrets } from "../policy/secrets.ts";
import type { LoginOutcome, RequestLog } from "../storage/request-log.ts";
import { type Chrome, type InstalledChrome, startChrome } from "./chrome.ts";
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
  readonly installed?: InstalledChrome;
  /** Chrome's profile folder. */
  readonly profile: string;
  /** Where files are copied before they are uploaded, and the function that copies them. */
  readonly stagedFolder: string;
  readonly stage: (path: string) => Promise<string>;
  /** The egress proxy, the only way to a network. */
  readonly egress: Endpoint;
  /** The socket file for connections of programs; any free port if left out. */
  readonly socketFile?: string;
  readonly login?: string;
  readonly recordingFolder?: string;
  readonly extensionFolder?: string;
}

/** Opens a page and closes any other: an extension may have opened one when it was loaded. */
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
  // A page is gone only a moment after Chrome says so, and no program should find it.
  for (let i = 0; i < 200 && (await pages()).some((one) => old.includes(one)); i++) await Bun.sleep(5);
  return targetId;
}

export class RoomBrowser {
  readonly pid: number;
  /** The access for programs, for the client that opened the room, and for people. */
  readonly proxy: DevToolsProxy;
  readonly login?: SavedLogin;
  readonly #chrome: Chrome;
  readonly #devtools: DevTools;
  readonly #recorder?: Recorder;
  readonly #targets: Targets;

  /** Starts Chrome, without a page yet. */
  static async start(options: RoomBrowserOptions): Promise<RoomBrowser> {
    const { installed, profile, folder, stagedFolder, extensionFolder, egress } = options;
    const login = options.login === undefined ? undefined : new SavedLogin(options.login);
    login?.restoreStorage(profile);
    const chrome = await startChrome({
      installed,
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

  /** From here on, each part listens to Chrome. No page is opened before the request gate is active. */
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
    // Sent together, because Chrome has no page yet that could make a request before all are answered.
    await Promise.all([
      gate.open(),
      this.#targets.attachToAll(),
      this.#keepDownloads(),
      this.login?.restoreCookies(this.#devtools),
    ]);
    if (extensionFolder) await this.#devtools.send("Extensions.loadUnpacked", { path: extensionFolder });
  }
  #setDownloadBehavior(params: object): Promise<unknown> {
    const all = { ...params, eventsEnabled: true };
    return this.#devtools.send("Browser.setDownloadBehavior", all).catch(() => {});
  }
  /** Sets the download folder back, as a program may have changed it. */
  #keepDownloads(): Promise<unknown> {
    return this.#setDownloadBehavior({
      behavior: "allowAndName",
      downloadPath: this.options.downloadFolder,
    });
  }

  /** Returns once the page can be read, or undefined if that takes too long. Throws an error if it cannot be loaded. */
  async open(start: string): Promise<FirstPage | undefined> {
    const targetId = await openOnlyPage(this.#devtools);
    return goToFirst(this.#devtools, this.#targets.pages.get(targetId), start, this.options.log);
  }

  /** Resolves when the room no longer monitors Chrome. Chrome then lets every request pass: cut off its network. */
  get unwatched(): Promise<unknown> {
    return this.#devtools.ended;
  }
  /** Resolves with the reason if the browser ends without having been closed. */
  get ended(): Promise<string> {
    return Promise.race([
      this.#chrome.ended.then(() => "its browser ended"),
      this.#devtools.ended.then(async (why) => {
        if (why) return why;
        // Usually Chrome itself has ended, so give that reason time to arrive first.
        await Bun.sleep(200);
        return "the connection to its browser was lost";
      }),
    ]);
  }

  /** Closes the browser properly: takes the last pictures and saves the login. */
  async close(): Promise<LoginOutcome | undefined> {
    this.proxy.close();
    await this.#recorder?.takeLast();
    return this.login?.save(this.#devtools, this.options.profile, this.#chrome.ended);
  }
  /** Ends the browser at once. `logFile` is included in the recording. */
  kill(logFile: string): void {
    this.proxy.close();
    this.#chrome.kill();
    this.#recorder?.end(logFile);
  }
}
