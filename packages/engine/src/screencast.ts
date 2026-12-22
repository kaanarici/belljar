// SPDX-License-Identifier: Apache-2.0
// Pictures of the tab a session is on. All its live views and recordings share one CDP screencast, which runs
// only while somebody watches.
import { debuglog } from "node:util";
import type { GuardedCdpSendOptions } from "./guarded-cdp.ts";

const PICTURE = { format: "jpeg", quality: 65 } as const;
const FILM = { ...PICTURE, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 } as const;
/** A page that has been still this long gets a sharp picture. */
const SETTLED_MS = 150;
const MAX_WATCHERS = 16;
const ignore = (error: unknown) => debuglog("belljar")("screencast: %s", String(error));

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

export class TooManyWatchersError extends Error {
  constructor() {
    super(`a session has room for ${MAX_WATCHERS} viewers and recordings`);
    this.name = "TooManyWatchersError";
  }
}

/** The tab a session is on, for whoever may send it commands. */
export interface ActiveTab {
  readonly sessionId: string;
  onActiveTabChange: (listener: (previousSessionId: string) => void) => () => void;
  dispatchGuardedCdp: <T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: GuardedCdpSendOptions,
  ) => Promise<T>;
  subscribeGuardedEvents: (
    handler: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
    options?: {
      method?: string;
      sessionOnly?: boolean;
      onInactive?: () => void;
    },
  ) => () => void;
}

export class Screencast {
  readonly #watchers = new Set<ScreencastWatcher>();
  /** The CDP session being filmed and the tab it shows. */
  #film?: { readonly sessionId: string; readonly tabId?: string };
  #latest?: ScreencastFrame;
  #count = 0;
  #size = { width: 1280, height: 720 };
  #tail: Promise<void> = Promise.resolve();
  #settled?: ReturnType<typeof setTimeout>;
  #isClosed = false;

  constructor(private readonly handle: ActiveTab) {
    handle.subscribeGuardedEvents((_method, params) => this.#onFilm(params), {
      method: "Page.screencastFrame",
      sessionOnly: true,
      onInactive: () => this.close(),
    });
    handle.onActiveTabChange(() => {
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

  async #send<T extends Record<string, unknown>>(method: string, params: object, sessionId: string) {
    return this.handle.dispatchGuardedCdp<T>(method, { ...params }, { scope: "session", sessionId });
  }

  #onFilm({ sessionId, data, metadata }: Readonly<Record<string, unknown>>): void {
    this.#send("Page.screencastFrameAck", { sessionId }, this.handle.sessionId).catch(ignore);
    if (typeof data !== "string" || !this.#watchers.size) return;
    const { deviceWidth, deviceHeight } = metadata as { deviceWidth: number; deviceHeight: number };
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
    const { sessionId } = this.handle;
    const before = this.#latest;
    const { data } = await this.#send<{ data: string }>("Page.captureScreenshot", PICTURE, sessionId);
    // A newer frame, or another tab, came first.
    if (before !== this.#latest && this.#latest) return this.#latest;
    return sessionId === this.handle.sessionId ? this.#deliver(data) : this.#capture();
  }

  /** Films the tab the session is on while somebody watches. A stop is over before the next start. */
  #follow(): Promise<void> {
    const follow = async () => {
      const sessionId = this.#watchers.size ? this.handle.sessionId : undefined;
      const before = this.#film?.sessionId;
      if (sessionId === before) return;
      this.#film = undefined;
      this.#latest = undefined;
      if (before) await this.#send("Page.stopScreencast", {}, before).catch(ignore);
      if (!sessionId) return;
      const { targetInfo } = await this.#send<{ targetInfo: { targetId: string } }>(
        "Target.getTargetInfo",
        {},
        sessionId,
      );
      this.#film = { sessionId, tabId: targetInfo.targetId };
      await this.#send("Page.startScreencast", FILM, sessionId);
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
