// SPDX-License-Identifier: Apache-2.0
// A recording of the browser: a picture whenever a page changes, at most two per second, and a page that plays them
// next to the request log. The room writes it, so that no program in the room can change it.
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { DevTools, Params } from "./devtools.ts";
import { TIMELINE_FILE, timelineScript } from "./timeline.ts";

const PAUSE_MS = 500;
/** The first picture of a new Chrome took up to 2.4 seconds on slow Macs. */
const FIRST_PICTURE_MS = 5_000;
const PICTURE = { format: "jpeg", quality: 55 };
const MAX_SIZE = { maxWidth: 1280, maxHeight: 1280 };
const PLAYER = resolve(import.meta.dir, "recording.html");
const TITLE = "<title>Recording of a room</title>";

interface Page {
  readonly sessionId: string;
  url: string;
  /** When its last picture was saved. */
  at: number;
  /** The timer until the next picture may be saved. */
  pause?: NodeJS.Timeout;
  /** The latest picture from the pause. It is saved afterwards, as there may be no other for a long time. */
  held?: string;
  /** Pictures that have not been acknowledged yet. Chrome sends no more until they are. */
  readonly unconfirmed: unknown[];
}

/** Whether a folder can hold a recording: it is empty, or has a recording already and no symbolic links. */
export function canRecordIn(folder: string): boolean {
  if (!existsSync(folder)) return true;
  const entries = readdirSync(folder, { withFileTypes: true });
  const player = join(folder, "index.html");
  const isOurs = existsSync(player) && readFileSync(player, "utf8").includes(TITLE);
  return !entries.length || (isOurs && !entries.some((entry) => entry.isSymbolicLink()));
}

export class Recorder {
  readonly #pages = new Map<string, Page>();
  /** True while a person has taken over the browser, because what they do is private. */
  isPaused = false;
  #count: number;

  constructor(
    private readonly folder: string,
    private readonly devtools: DevTools,
  ) {
    mkdirSync(folder, { recursive: true });
    copyFileSync(PLAYER, join(folder, "index.html"));
    // A folder has one recording, as it has one log, so continue its numbering.
    this.#count = Math.max(
      0,
      ...readdirSync(folder).map((name) => Number(/^(\d{6})\.jpg$/.exec(name)?.[1] ?? 0)),
    );
    const list = join(folder, "pictures.js");
    if (!existsSync(list)) writeFileSync(list, "const pictures = [];\n");
    const onPage = (handle: (page: Page, params: Params) => void) => (params: Params, sessionId: string) => {
      const page = this.#pages.get(sessionId);
      if (page) handle(page, params);
    };
    devtools.listen({
      "Page.frameNavigated": onPage((page, params) => {
        const { url, parentId } = params.frame as { url: string; parentId?: string };
        // A page that only reloads is not a new page.
        if (parentId || url === page.url) return;
        // Save the last picture of the old page, and then the first of the new one without a pause.
        clearTimeout(page.pause);
        this.#endPause(page);
        clearTimeout(page.pause);
        page.pause = undefined;
        page.url = url;
      }),
      "Page.navigatedWithinDocument": onPage((page, { url }) => {
        page.url = String(url);
      }),
      "Page.loadEventFired": onPage((page) => this.#afterLoad(page)),
      "Page.screencastFrame": onPage((page, { sessionId, data }) => {
        page.unconfirmed.push(sessionId);
        this.#onPicture(page, String(data));
      }),
    });
  }

  /** Begins with the pages that are open, and takes a picture of each, as the first program may leave it at once. */
  async begin(sessionIds: readonly string[]): Promise<void> {
    const begun = Promise.allSettled(sessionIds.map((sessionId) => this.addPage(sessionId)));
    await Promise.race([begun.then(() => this.#takeAll()), Bun.sleep(FIRST_PICTURE_MS)]);
  }
  async addPage(sessionId: string): Promise<void> {
    if (this.#pages.has(sessionId)) return;
    const page: Page = { sessionId, url: "", at: 0, unconfirmed: [] };
    this.#pages.set(sessionId, page);
    const { frameTree } = await this.devtools.send<{ frameTree: { frame: { url: string } } }>(
      "Page.getFrameTree",
      {},
      sessionId,
    );
    page.url ||= frameTree.frame.url;
    await this.devtools.send("Page.startScreencast", { ...PICTURE, ...MAX_SIZE }, sessionId);
  }

  #onPicture(page: Page, data: string): void {
    if (page.pause) {
      // It would be saved later, when the person may have handed the browser back.
      page.held = this.isPaused ? undefined : data;
      return;
    }
    this.#keep(page, data);
    page.pause = setTimeout(() => this.#endPause(page), PAUSE_MS);
  }
  #endPause(page: Page): void {
    const { held, sessionId } = page;
    page.pause = undefined;
    page.held = undefined;
    if (held) this.#onPicture(page, held);
    for (const picture of page.unconfirmed.splice(0))
      this.devtools.send("Page.screencastFrameAck", { sessionId: picture }, sessionId).catch(() => {});
  }
  /** Chrome does not always send a picture of a page that has finished loading. */
  #afterLoad(page: Page): void {
    const loaded = Date.now();
    setTimeout(() => {
      if (page.at < loaded) void this.#take(page);
    }, PAUSE_MS);
  }
  async #take(page: Page): Promise<void> {
    const { url, sessionId } = page;
    if (this.isPaused) return;
    const taken = await this.devtools
      .send<{ data: string }>("Page.captureScreenshot", PICTURE, sessionId)
      .catch(() => undefined);
    if (taken && url === page.url) this.#onPicture(page, taken.data);
  }

  #keep(page: Page, data: string): void {
    if (this.isPaused) return;
    page.at = Date.now();
    this.#count += 1;
    const name = `${String(this.#count).padStart(6, "0")}.jpg`;
    writeFileSync(join(this.folder, name), Buffer.from(data, "base64"));
    const entry = JSON.stringify([name, page.at, page.url]);
    appendFileSync(join(this.folder, "pictures.js"), `pictures.push(${entry});\n`);
  }

  #takeAll(): Promise<unknown> {
    return Promise.all([...this.#pages.values()].map((page) => this.#take(page)));
  }
  /** Takes a last picture of every page. One that is busy does not respond, and goes without. */
  async takeLast(): Promise<void> {
    await Promise.race([this.#takeAll(), Bun.sleep(PAUSE_MS * 2)]);
  }
  end(logFile: string): void {
    for (const page of this.#pages.values()) if (page.held) this.#keep(page, page.held);
    this.isPaused = true;
    writeFileSync(join(this.folder, TIMELINE_FILE), timelineScript(logFile));
  }
}
