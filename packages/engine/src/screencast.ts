// SPDX-License-Identifier: Apache-2.0
// Pictures of the tab a session is on. All its live views and recordings share one CDP screencast, which runs
// only while somebody watches.
import { setTimeout as delay } from "node:timers/promises";
import { CatalogOpError, ignored, messageOf } from "@belljar/contracts";
import type { CdpAddress, Targets } from "./targets.ts";

const PICTURE = { format: "jpeg", quality: 65 } as const;
const FILM = { ...PICTURE, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 } as const;
/** A page that has been still this long gets a sharp picture. */
const SETTLED_MS = 150;
const MAX_WATCHERS = 16;
/** What Chrome says while a tab leaves one page for another. */
const BETWEEN_PAGES = /Not attached to an active page/;
const BETWEEN_PAGES_MS = 10_000;
const ignore = ignored("screencast");

export interface ScreencastFrame {
  readonly index: number;
  readonly capturedAtMs: number;
  /** Of the page, not of the picture. */
  readonly width: number;
  readonly height: number;
  readonly mimeType: "image/jpeg";
  /** Base64. */
  readonly data: string;
  readonly tabId?: string;
}

export interface ScreencastWatcher {
  /** Somebody is looking, so a still page is worth a sharp picture. */
  readonly isViewer?: boolean;
  readonly onFrame: (frame: ScreencastFrame) => void;
  readonly onEnd?: () => void;
}

interface Browser {
  readonly sessionId: string;
  readonly targets: Targets;
  on(method: string, listener: (params: Readonly<Record<string, unknown>>) => void): void;
  send<T extends object>(method: string, params: object, to: CdpAddress): Promise<T>;
}

export class TooManyWatchersError extends Error {
  constructor() {
    super(`a session has room for ${MAX_WATCHERS} viewers and recordings`);
    this.name = "TooManyWatchersError";
  }
}

export class Screencast {
  readonly #watchers = new Set<ScreencastWatcher>();
  /** The CDP session being filmed and the tab it shows. */
  #film?: { readonly sessionId: string; readonly tabId?: string };
  #latest?: ScreencastFrame;
  #count = 0;
  #size = { width: 1280, height: 720 };
  /** When Chrome took the newest film picture, in seconds. */
  #takenAt = 0;
  #tail: Promise<void> = Promise.resolve();
  #settled?: ReturnType<typeof setTimeout>;
  #isClosed = false;

  constructor(private readonly browser: Browser) {
    browser.on("Page.screencastFrame", (params) => this.#onFilm(params));
    browser.targets.onSwitch(() => {
      const isFilming = this.#watchers.size > 0;
      if (isFilming)
        this.#follow()
          .then(() => this.#capture())
          .catch(ignore);
    });
  }

  /** The page's size, as far as the pictures have shown it. */
  get size(): { readonly width: number; readonly height: number } {
    return this.#size;
  }

  #send<T extends object>(method: string, params: object, sessionId: string): Promise<T> {
    return this.browser.send<T>(method, params, { sessionId, isForPerson: true });
  }

  #onFilm({ sessionId, data, metadata }: Readonly<Record<string, unknown>>): void {
    this.#send("Page.screencastFrameAck", { sessionId }, this.browser.sessionId).catch(ignore);
    if (typeof data !== "string" || !this.#watchers.size) return;
    const about = metadata as { deviceWidth: number; deviceHeight: number; timestamp?: number };
    const { deviceWidth, deviceHeight, timestamp = 0 } = about;
    // Chrome can send two in the wrong order. Much older means that the clock was set back.
    const lateBy = this.#takenAt - timestamp;
    if (lateBy > 0 && lateBy < 1) return;
    this.#takenAt = timestamp;
    this.#size = { width: Math.round(deviceWidth), height: Math.round(deviceHeight) };
    this.#deliver(data);
    clearTimeout(this.#settled);
    if ([...this.#watchers].some(({ isViewer }) => isViewer))
      this.#settled = setTimeout(() => this.#capture().catch(ignore), SETTLED_MS).unref();
  }

  #deliver(data: string): ScreencastFrame {
    this.#count += 1;
    this.#latest = {
      index: this.#count,
      capturedAtMs: Date.now(),
      ...this.#size,
      mimeType: "image/jpeg",
      data,
      tabId: this.#film?.tabId,
    };
    for (const { onFrame } of this.#watchers) onFrame(this.#latest);
    return this.#latest;
  }

  async #capture(): Promise<ScreencastFrame> {
    const { sessionId } = this.browser;
    const before = this.#latest;
    const { data } = await this.#send<{ data: string }>("Page.captureScreenshot", PICTURE, sessionId);
    // A newer frame, or another tab, came first.
    if (before !== this.#latest && this.#latest) return this.#latest;
    return sessionId === this.browser.sessionId ? this.#deliver(data) : this.#capture();
  }

  /** A tab that is just going to its first page has none to film for a moment. */
  async #start(sessionId: string): Promise<void> {
    for (const end = Date.now() + BETWEEN_PAGES_MS; ; await delay(20)) {
      try {
        await this.#send("Page.startScreencast", FILM, sessionId);
        return;
      } catch (error) {
        const isWanted = this.#watchers.size > 0 && sessionId === this.browser.sessionId;
        if (!isWanted || Date.now() > end || !BETWEEN_PAGES.test(messageOf(error))) throw error;
      }
    }
  }

  /** Films the tab the session is on while somebody watches. A stop is over before the next start. */
  #follow(): Promise<void> {
    const follow = async () => {
      const sessionId = this.#watchers.size ? this.browser.sessionId : undefined;
      const before = this.#film?.sessionId;
      if (sessionId === before) return;
      this.#film = undefined;
      this.#latest = undefined;
      if (before) await this.#send("Page.stopScreencast", {}, before).catch(ignore);
      if (!sessionId) return;
      const { targets } = this.browser;
      await targets.context();
      this.#film = { sessionId, tabId: targets.get(sessionId)?.id };
      try {
        await this.#start(sessionId);
      } catch (error) {
        this.#film = undefined;
        throw error;
      }
    };
    this.#tail = this.#tail.then(follow, follow);
    return this.#tail;
  }

  /** Adds a watcher, who gets the current picture at once. Call what it resolves to when they leave. */
  async watch(watcher: ScreencastWatcher): Promise<() => void> {
    if (this.#isClosed) throw new Error("the session is closed");
    if (this.#watchers.size >= MAX_WATCHERS) throw new TooManyWatchersError();
    const seen = this.#count;
    this.#watchers.add(watcher);
    const leave = () => {
      if (this.#watchers.delete(watcher) && !this.#watchers.size) this.#follow().catch(ignore);
    };
    try {
      await this.#follow();
    } catch (error) {
      leave();
      throw error;
    }
    if (!this.#latest) this.#capture().catch(ignore);
    else if (this.#latest.index <= seen) watcher.onFrame(this.#latest);
    return leave;
  }

  /** A picture for a recording, which others may see: undefined while a registered secret can be read in it. */
  async cleanFrame(): Promise<ScreencastFrame | undefined> {
    const { sessionId, targets } = this.browser;
    const { data } = await this.browser
      .send<{ data?: string }>("Page.captureScreenshot", PICTURE, { sessionId })
      .catch((error: unknown) => {
        if (error instanceof CatalogOpError) return { data: undefined };
        throw error;
      });
    if (data === undefined || sessionId !== this.browser.sessionId) return undefined;
    const about = { index: this.#count, capturedAtMs: Date.now(), ...this.#size };
    return { ...about, mimeType: "image/jpeg", data, tabId: targets.get(sessionId)?.id };
  }

  /** What the page looks like now. */
  async frame(): Promise<ScreencastFrame> {
    return (this.#film && this.#latest) ?? (await this.#capture());
  }

  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    clearTimeout(this.#settled);
    const watchers = [...this.#watchers];
    this.#watchers.clear();
    for (const { onEnd } of watchers) onEnd?.();
    this.#follow().catch(ignore);
  }
}
