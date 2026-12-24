// SPDX-License-Identifier: Apache-2.0
// A saved login: what a site keeps in a browser to know who is there. A room starts from it and saves it when it ends
// in good order, as a browser does that is closed and opened again.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./home.ts";
import type { Line, Params } from "./line.ts";

/** Chrome's folders of page storage. Cookies come from Chrome itself: some are in no file. */
const STORAGE = ["Local Storage", "IndexedDB", "WebStorage"];
const COOKIES = "cookies.json";
const CLOSING_MS = 5_000;

interface Cookie extends Params {
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly session: boolean;
}

/** Without a dot before it the domain is that host only, which Chrome takes as an address. */
function toSet({ domain, session, size, expires, ...cookie }: Cookie): Params {
  const place = domain.startsWith(".")
    ? { domain }
    : { url: `${cookie.secure ? "https" : "http"}://${domain}${cookie.path}` };
  return { ...cookie, ...place, ...(session ? {} : { expires }) };
}

function copyStorage(from: string, to: string): void {
  for (const name of STORAGE)
    if (existsSync(join(from, name))) cpSync(join(from, name), join(to, name), { recursive: true });
}

export class Login {
  readonly #folder: string;

  constructor(name: string) {
    if (!/^\w[\w.@-]{0,80}$/.test(name)) throw new Error(`Not a name for a login: ${name}`);
    this.#folder = join(HOME, "logins", name);
  }

  /** Before Chrome starts. */
  putStorage(profile: string): void {
    copyStorage(this.#folder, join(profile, "Default"));
  }
  /** Before the first page. */
  async putCookies(line: Line): Promise<void> {
    const file = join(this.#folder, COOKIES);
    if (!existsSync(file)) return;
    const cookies: Cookie[] = JSON.parse(readFileSync(file, "utf8"));
    await line.send("Storage.setCookies", { cookies: cookies.map(toSet) });
  }

  /** Closes Chrome, which then has written everything down. The old one goes only when the new one is in its place. */
  async save(line: Line, profile: string, ended: Promise<unknown>): Promise<void> {
    const { cookies } = await line.send("Storage.getCookies");
    line.send("Browser.close").catch(() => {});
    await Promise.race([ended, Bun.sleep(CLOSING_MS)]);
    const [next, before] = [`${this.#folder}.next-${process.pid}`, `${this.#folder}.before-${process.pid}`];
    try {
      mkdirSync(next, { recursive: true, mode: 0o700 });
      writeFileSync(join(next, COOKIES), JSON.stringify(cookies), { mode: 0o600 });
      copyStorage(join(profile, "Default"), next);
      if (existsSync(this.#folder)) renameSync(this.#folder, before);
      renameSync(next, this.#folder);
    } catch (error) {
      if (existsSync(before) && !existsSync(this.#folder)) renameSync(before, this.#folder);
      throw error;
    } finally {
      for (const place of [next, before]) rmSync(place, { recursive: true, force: true });
    }
  }
}
