// SPDX-License-Identifier: Apache-2.0
// A recording of the browser: a picture whenever a page looks different, twice a second at most, and a page that plays
// them beside the request log. The room makes it, so nothing in the room can change it.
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
import { readLog } from "../storage/request-log.ts";
import type { DevTools } from "./devtools.ts";

const PAUSE_MS = 500;
const PICTURE = { format: "jpeg", quality: 55 };
const MAX_SIZE = { maxWidth: 1280, maxHeight: 1280 };
const PLAYER = resolve(import.meta.dir, "recording.html");
const TITLE = "<title>Recording of a room</title>";

interface Page {
  readonly sessionId: string;
  url: string;
  /** When its last picture was kept. */
  at: number;
  /** Until the next one may be kept. */
  pause?: NodeJS.Timeout;
  /** The last picture that came meanwhile: it may be the last for long. */
  held?: string;
  /** Pictures that Chrome waits to hear of, before it sends more. */
  readonly unconfirmed: unknown[];
}

/** Whether a folder can have a recording: it is empty, or has one, and no links that lead out of it. */
export function canRecordIn(folder: string): boolean {
  if (!existsSync(folder)) return true;
  const entries = readdirSync(folder, { withFileTypes: true });
  const player = join(folder, "index.html");
  const isOurs = existsSync(player) && readFileSync(player, "utf8").includes(TITLE);
  return !entries.length || (isOurs && !entries.some((entry) => entry.isSymbolicLink()));
}

export class Recorder {
  readonly #pages = new Map<string, Page>();
  /** While a person has the browser, what they do is theirs. */
  isPaused = false;
  #count: number;

  constructor(
    private readonly folder: string,
    private readonly devtools: DevTools,
  ) {
    mkdirSync(folder, { recursive: true });
    copyFileSync(PLAYER, join(folder, "index.html"));
    // A folder has one recording, as it has one log.
    this.#count = Math.max(
      0,
      ...readdirSync(folder).map((name) => Number(/^(\d{6})\.jpg$/.exec(name)?.[1] ?? 0)),
    );
    const list = join(folder, "pictures.js");
    if (!existsSync(list)) writeFileSync(list, "const pictures = [];\n");
    devtools.listen((method, params, sessionId) => {
      const page = this.#pages.get(sessionId);
      if (!page) return;
      if (method === "Page.frameNavigated") {
        const { url, parentId } = params.frame as { url: string; parentId?: string };
        // One that only loads again is no other page.
        if (parentId || url === page.url) return;
        // As it was when it was left, and the next one without a pause.
        clearTimeout(page.pause);
        this.#endPause(page);
        clearTimeout(page.pause);
        page.pause = undefined;
        page.url = url;
      } else if (method === "Page.navigatedWithinDocument") page.url = String(params.url);
      else if (method === "Page.loadEventFired") this.#afterLoad(page);
      else if (method === "Page.screencastFrame") {
        page.unconfirmed.push(params.sessionId);
        this.#onPicture(page, String(params.data));
      }
    });
  }

  async addPage(sessionId: string): Promise<void> {
    const tree = await this.devtools.send<{ frameTree: { frame: { url: string } } }>(
      "Page.getFrameTree",
      {},
      sessionId,
    );
    this.#pages.set(sessionId, { sessionId, url: tree.frameTree.frame.url, at: 0, unconfirmed: [] });
    await this.devtools.send("Page.startScreencast", { ...PICTURE, ...MAX_SIZE }, sessionId);
  }

  #onPicture(page: Page, data: string): void {
    if (page.pause) {
      page.held = data;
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
  /** Chrome does not always send a picture of a page that is through. */
  #afterLoad(page: Page): void {
    const loaded = Date.now();
    setTimeout(() => {
      if (page.at < loaded) void this.#take(page);
    }, PAUSE_MS);
  }
  async #take(page: Page): Promise<void> {
    const { url, sessionId } = page;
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

  /** Every page once more, as it is at the end. */
  async takeLast(): Promise<void> {
    const all = [...this.#pages.values()].map((page) => this.#take(page));
    await Promise.race([Promise.all(all), Bun.sleep(PAUSE_MS * 2)]);
  }
  /** A page that is opened from a folder may read no file but scripts, so the log becomes one. */
  end(logFile: string): void {
    for (const page of this.#pages.values()) if (page.held) this.#keep(page, page.held);
    this.isPaused = true;
    writeFileSync(join(this.folder, "requests.js"), `var requests = ${JSON.stringify(readLog(logFile))};\n`);
  }
}
