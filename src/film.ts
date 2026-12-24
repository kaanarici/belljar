// SPDX-License-Identifier: Apache-2.0
// A film of the room: a picture whenever the page looks different, twice a second at most, and a page to watch it on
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

const PAUSE_MS = 500;
const PICTURES = { format: "jpeg", quality: 55, maxWidth: 1280, maxHeight: 1280 };

interface Frame {
  readonly url: string;
  readonly parentId?: string;
}

export class Film {
  #last: number;
  /** Where each page is, by the line to it. */
  readonly #at = new Map<string, string>();
  /** While a person has the browser: what they do is theirs. */
  isPaused = false;

  constructor(
    private readonly folder: string,
    private readonly line: Line,
  ) {
    mkdirSync(this.folder, { recursive: true });
    copyFileSync(resolve(import.meta.dir, "film.html"), join(this.folder, "index.html"));
    // A folder has one film, as it has one record.
    this.#last = readdirSync(this.folder).filter((name) => name.endsWith(".jpg")).length;
    const list = join(this.folder, "pictures.js");
    if (!existsSync(list)) writeFileSync(list, "const pictures = [];\n");
  }

  async follow(sessionId: string): Promise<void> {
    await this.line.send("Page.enable", {}, sessionId);
    const { frameTree } = await this.line.send<{ frameTree: { frame: Frame } }>(
      "Page.getFrameTree",
      {},
      sessionId,
    );
    this.#at.set(sessionId, frameTree.frame.url);
    await this.line.send("Page.startScreencast", PICTURES, sessionId);
  }

  onEvent(method: string, params: Params, sessionId = ""): void {
    if (method === "Page.frameNavigated") {
      const { url, parentId } = params.frame as Frame;
      if (!parentId) this.#at.set(sessionId, url);
    } else if (method === "Page.navigatedWithinDocument") this.#at.set(sessionId, String(params.url));
    // A page that closes meanwhile has no next picture.
    else if (method === "Page.screencastFrame") this.#onPicture(params, sessionId).catch(() => {});
  }

  async #onPicture({ data, sessionId: number }: Params, sessionId: string): Promise<void> {
    if (!this.isPaused) {
      this.#last += 1;
      const name = `${String(this.#last).padStart(6, "0")}.jpg`;
      writeFileSync(join(this.folder, name), Buffer.from(String(data), "base64"));
      const line = JSON.stringify([name, Date.now(), this.#at.get(sessionId) ?? ""]);
      appendFileSync(join(this.folder, "pictures.js"), `pictures.push(${line});\n`);
    }
    // Chrome waits for this before it sends the next one.
    await Bun.sleep(PAUSE_MS);
    await this.line.send("Page.screencastFrameAck", { sessionId: number }, sessionId);
  }

  /** A page opened from a folder may read no file but scripts, so the record becomes one. */
  end(recordFile: string): void {
    const lines = readFileSync(recordFile, "utf8").split("\n").filter(Boolean);
    writeFileSync(join(this.folder, "record.js"), `var record = [${lines.join(",\n")}];\n`);
  }
}
