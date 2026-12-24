// SPDX-License-Identifier: Apache-2.0
// A saved login: what sites keep in a browser to know who is there. A room starts from it, and saves it when it ends in
// good order. One room at a time saves a login: the first that has it. Others start from it as well and save nothing.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isLocked, takeLock } from "../storage/file-lock.ts";
import { HOME } from "../storage/home.ts";
import type { LoginOutcome } from "../storage/request-log.ts";
import type { DevTools, Params } from "./devtools.ts";

const LOGINS = join(HOME, "logins");
/** Chrome's folders of page storage. Cookies come from Chrome itself, as some are in no file. */
const STORAGE = ["Local Storage", "IndexedDB", "WebStorage"];
const COOKIES = "cookies.json";
const CLOSING_MS = 5_000;
const SWAPPING_MS = 10_000;

export const isLoginName = (name: string) => /^\w[\w@-]*(?:\.[\w@-]+)*$/.test(name) && name.length <= 80;
// No login has such a name.
const folderOf = (name: string) => join(LOGINS, name);
const oldFolderOf = (name: string) => `${folderOf(name)}.old~`;
const newFolderOf = (name: string) => `${folderOf(name)}.new~`;
const writerLock = (name: string) => join(LOGINS, `.${name}.writer`);

export const listLogins = () => (existsSync(LOGINS) ? readdirSync(LOGINS).filter(isLoginName) : []);

/** While nobody else reads or replaces a login. */
function whileUnchanged<T>(work: () => T): T {
  mkdirSync(LOGINS, { recursive: true, mode: 0o700 });
  const release = takeLock(join(LOGINS, ".lock"), SWAPPING_MS);
  if (!release) throw new Error("other rooms were saving theirs for too long");
  try {
    return work();
  } finally {
    release();
  }
}
/** Whoever replaced it last may have been killed before the new one was in its place. */
function recover(name: string): void {
  if (existsSync(oldFolderOf(name)) && !existsSync(folderOf(name)))
    renameSync(oldFolderOf(name), folderOf(name));
  rmSync(oldFolderOf(name), { recursive: true, force: true });
}
/** Whether it is gone; not while an open room is going to save it again. */
export function forgetLogin(name: string): boolean {
  if (isLocked(writerLock(name))) return false;
  whileUnchanged(() => rmSync(folderOf(name), { recursive: true, force: true }));
  return true;
}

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

export class SavedLogin {
  /** Whether nobody has saved it yet. */
  readonly isNew: boolean;
  /** Ends its right to save; undefined if another room has that. */
  readonly #release?: () => void;

  constructor(private readonly name: string) {
    if (!isLoginName(name)) throw new Error(`Not a name for a login: ${name}`);
    mkdirSync(LOGINS, { recursive: true, mode: 0o700 });
    this.#release = takeLock(writerLock(name));
    this.isNew = !existsSync(join(folderOf(name), COOKIES));
  }
  /** Whether this room saves it when it ends. */
  get isMine(): boolean {
    return this.#release !== undefined;
  }

  /** Before Chrome starts. */
  restoreStorage(profile: string): void {
    whileUnchanged(() => {
      recover(this.name);
      copyStorage(folderOf(this.name), join(profile, "Default"));
    });
  }
  /** Before the first page. */
  async restoreCookies(devtools: DevTools): Promise<void> {
    const file = join(folderOf(this.name), COOKIES);
    const cookies: Cookie[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    await devtools.send("Storage.setCookies", { cookies: cookies.map(toSet) });
  }

  /** Closes Chrome, which then has written everything down. */
  async save(devtools: DevTools, profile: string, chromeEnded: Promise<unknown>): Promise<LoginOutcome> {
    const { name } = this;
    if (!this.#release) return { name, isSaved: false, why: "another room was opened with it before" };
    try {
      const { cookies } = await devtools.send<{ cookies: Cookie[] }>("Storage.getCookies");
      devtools.send("Browser.close").catch(() => {});
      await Promise.race([chromeEnded, Bun.sleep(CLOSING_MS)]);
      whileUnchanged(() => this.#replace(cookies, join(profile, "Default")));
      return { name, isSaved: true };
    } catch (error) {
      return { name, isSaved: false, why: (error as Error).message };
    } finally {
      this.#release();
    }
  }
  /** The old one goes only when the new one is in its place. */
  #replace(cookies: readonly Cookie[], storage: string): void {
    recover(this.name);
    const next = newFolderOf(this.name);
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { mode: 0o700 });
    writeFileSync(join(next, COOKIES), JSON.stringify(cookies), { mode: 0o600 });
    copyStorage(storage, next);
    if (existsSync(folderOf(this.name))) renameSync(folderOf(this.name), oldFolderOf(this.name));
    renameSync(next, folderOf(this.name));
    rmSync(oldFolderOf(this.name), { recursive: true, force: true });
  }
}
