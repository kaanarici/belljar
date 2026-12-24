// SPDX-License-Identifier: Apache-2.0
// A film of the room: a picture whenever a page looks different, twice a second at most, and a page to watch it on
// beside the record. The room makes it, so nothing in the room can change it.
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
import type { Line, Params } from "./line.ts";
import { readEntries } from "./record.ts";

const PAUSE_MS = 500;
const PICTURES = { format: "jpeg", quality: 55, maxWidth: 1280, maxHeight: 1280 };
const PLAYER = resolve(import.meta.dir, "film.html");
const TITLE = "<title>Film of a room</title>";

interface Frame {
  readonly url: string;
  readonly parentId?: string;
}
interface Picture {
  readonly url: string;
  readonly data: string;
}
/** A page as it is filmed. */
interface Scene {
  url: string;
  /** The last picture that came during the pause: it may be the last for long. */
  next?: Picture;
  isPausing: boolean;
  /** Whether this page has a picture, or one that waits. */
  isSeen?: boolean;
  pause?: NodeJS.Timeout;
  /** Has Chrome send the next one now. */
  askNext?: () => void;
  /** When the last picture came. */
  at: number;
}

/** Whether the folder can have a film: it is empty, or has one, and no links that lead out of it. */
export const canFilm = (folder: string) =>
  !existsSync(folder) ||
  !readdirSync(folder).length ||
  (existsSync(join(folder, "index.html")) &&
    readFileSync(join(folder, "index.html"), "utf8").includes(TITLE) &&
    !readdirSync(folder, { withFileTypes: true }).some((entry) => entry.isSymbolicLink()));

export class Film {
  #last: number;
  /** By the line to each page. */
  readonly #scenes = new Map<string, Scene>();
  /** While a person has the browser: what they do is theirs. */
  isPaused = false;

  constructor(
    private readonly folder: string,
    private readonly line: Line,
  ) {
    mkdirSync(folder, { recursive: true });
    copyFileSync(PLAYER, join(folder, "index.html"));
    // A folder has one film, as it has one record.
    // One of more digits than a film can have is not one of them.
    this.#last = Math.max(
      0,
      ...readdirSync(folder).map((name) => Number(/^(\d{6,15})\.jpg$/.exec(name)?.[1] ?? 0)),
    );
    const list = join(folder, "pictures.js");
    if (!existsSync(list)) writeFileSync(list, "const pictures = [];\n");
  }

  async follow(sessionId: string): Promise<void> {
    await this.line.send("Page.enable", {}, sessionId);
    const { frameTree } = await this.line.send<{ frameTree: { frame: Frame } }>(
      "Page.getFrameTree",
      {},
      sessionId,
    );
    this.#scenes.set(sessionId, { url: frameTree.frame.url, isPausing: false, at: 0 });
    await this.line.send("Page.startScreencast", PICTURES, sessionId);
  }

  onEvent(method: string, params: Params, sessionId = ""): void {
    const scene = this.#scenes.get(sessionId);
    if (!scene) return;
    if (method === "Page.frameNavigated") {
      const { url, parentId } = params.frame as Frame;
      if (!parentId) this.#turnPage(scene, url);
    } else if (method === "Page.navigatedWithinDocument") scene.url = String(params.url);
    else if (method === "Page.loadEventFired") {
      const now = Date.now();
      // Chrome does not always send one of a page that is through.
      setTimeout(() => {
        if (scene.at >= now) return;
        this.#take(sessionId, scene).then(
          (picture) => this.#onPicture(scene, picture),
          () => {},
        );
      }, PAUSE_MS);
    } else if (method === "Page.screencastFrame") {
      this.#onPicture(scene, { url: scene.url, data: String(params.data) });
      let isAsked = false;
      // Chrome waits for this before it sends more. A page that closes meanwhile has no more.
      scene.askNext = () => {
        if (!isAsked)
          this.line
            .send("Page.screencastFrameAck", { sessionId: params.sessionId }, sessionId)
            .catch(() => {});
        isAsked = true;
      };
      setTimeout(scene.askNext, PAUSE_MS);
    }
  }

  /** Of each page there is one, as it was when it was left, however soon. One that only loads again is no other. */
  #turnPage(scene: Scene, url: string): void {
    if (url === scene.url) return;
    if (scene.next && !this.isPaused) this.#keep(scene.next);
    scene.url = url;
    scene.next = undefined;
    scene.isSeen = false;
    this.#pause(scene);
    scene.askNext?.();
  }
  /** Before a page is left that nobody has a picture of: it may have been too short for Chrome to send one. */
  async onLeaving(sessionId = ""): Promise<void> {
    const scene = this.#scenes.get(sessionId);
    if (!scene || scene.isSeen || this.isPaused) return;
    const taken = this.#take(sessionId, scene).then((picture) => {
      if (!scene.isSeen && picture.url === scene.url) this.#onPicture(scene, picture);
    });
    await Promise.race([taken.catch(() => {}), Bun.sleep(PAUSE_MS)]);
  }
  /** Then the last picture that came meanwhile is due. */
  #pause(scene: Scene): void {
    scene.isPausing = true;
    clearTimeout(scene.pause);
    scene.pause = setTimeout(() => {
      const { next } = scene;
      scene.isPausing = false;
      scene.next = undefined;
      if (next) this.#onPicture(scene, next);
    }, PAUSE_MS);
  }
  async #take(sessionId: string, { url }: Scene): Promise<Picture> {
    const how = { format: PICTURES.format, quality: PICTURES.quality };
    const { data } = await this.line.send<{ data: string }>("Page.captureScreenshot", how, sessionId);
    return { url, data };
  }
  /** Of every page as it is at the end, however soon after the last one. */
  async takeLast(): Promise<void> {
    if (this.isPaused) return;
    this.isPaused = true;
    const all = [...this.#scenes].map(async ([sessionId, scene]) =>
      this.#keep(await this.#take(sessionId, scene)),
    );
    await Promise.race([Promise.allSettled(all), Bun.sleep(PAUSE_MS * 2)]);
  }

  #onPicture(scene: Scene, picture: Picture): void {
    if (this.isPaused) return;
    scene.at = Date.now();
    scene.isSeen = true;
    if (scene.isPausing) {
      scene.next = picture;
      return;
    }
    this.#keep(picture);
    this.#pause(scene);
  }
  #keep({ url, data }: Picture): void {
    const name = this.#write(Buffer.from(data, "base64"));
    const line = JSON.stringify([name, Date.now(), url]);
    appendFileSync(join(this.folder, "pictures.js"), `pictures.push(${line});\n`);
  }

  /** Under the next number that nobody has. */
  #write(picture: Buffer): string {
    for (;;) {
      this.#last += 1;
      const name = `${String(this.#last).padStart(6, "0")}.jpg`;
      try {
        writeFileSync(join(this.folder, name), picture, { flag: "wx" });
        return name;
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
      }
    }
  }

  /** A page opened from a folder may read no file but scripts, so the record becomes one. */
  end(recordFile: string): void {
    for (const scene of this.#scenes.values()) if (scene.next && !this.isPaused) this.#keep(scene.next);
    this.isPaused = true;
    const entries = readEntries(readFileSync(recordFile, "utf8"));
    writeFileSync(join(this.folder, "record.js"), `var record = ${JSON.stringify(entries)};\n`);
  }
}
