// SPDX-License-Identifier: Apache-2.0
// A saved login: what a site keeps in a browser to know who is there. A room starts from it and saves it when it ends
// in good order, as a browser does that is closed and opened again.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HOME } from "./home.ts";
import type { Line, Params } from "./line.ts";
import { takeLock } from "./lock.ts";

/** Chrome's folders of page storage. Cookies come from Chrome itself: some are in no file. */
const STORAGE = ["Local Storage", "IndexedDB", "WebStorage"];
const COOKIES = "cookies.json";
const CLOSING_MS = 5_000;
const LOGINS = join(HOME, "logins");
export const isLoginName = (name: string) => /^\w[\w@-]*(?:\.[\w@-]+)*$/.test(name) && name.length <= 80;
/** The new one on its way, and the old one until that is there. No login has such a name. */
const [NEXT, BEFORE] = [".next~", ".before~"];
export const listLogins = () => (existsSync(LOGINS) ? readdirSync(LOGINS).filter(isLoginName) : []);
export const forgetLogin = (name: string) =>
  alone(() => rmSync(join(LOGINS, name), { recursive: true, force: true }));

/** One room after the other: each reads what the last one saved. */
function alone<T>(work: () => T): T {
  mkdirSync(LOGINS, { recursive: true, mode: 0o700 });
  const release = takeLock(join(LOGINS, ".lock"), 10_000);
  if (!release) throw new Error("other rooms were saving theirs for too long");
  try {
    return work();
  } finally {
    release();
  }
}

interface Cookie extends Params {
  readonly name: string;
  readonly value: string;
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

const keyOf = ({ name, domain, path, partitionKey }: Cookie) =>
  JSON.stringify([name, domain, path, partitionKey]);
const byKey = (cookies: readonly Cookie[]) => new Map(cookies.map((cookie) => [keyOf(cookie), cookie]));

/** Several rooms may have the same login at once, and each saves only what it changed: one that never signed in does
 * not sign out another that did. */
function mergeCookies(
  before: readonly Cookie[],
  mine: readonly Cookie[],
  saved: readonly Cookie[],
): Cookie[] {
  const [was, is, all] = [byKey(before), byKey(mine), byKey(saved)];
  for (const key of was.keys()) if (!is.has(key)) all.delete(key);
  // Not its value only: a site may just have made it last longer.
  const isSame = (one: Cookie, other?: Cookie) => JSON.stringify(one) === JSON.stringify(other);
  for (const [key, cookie] of is) if (!isSame(cookie, was.get(key))) all.set(key, cookie);
  return [...all.values()];
}

function copyStorage(from: string, to: string): void {
  for (const name of STORAGE)
    if (existsSync(join(from, name))) cpSync(join(from, name), join(to, name), { recursive: true });
}

export class Login {
  readonly #folder: string;
  #saved: Cookie[] = [];
  /** Its cookies as this room found them. */
  #before: Cookie[] = [];
  #savedAt = 0;

  constructor(name: string) {
    if (!isLoginName(name)) throw new Error(`Not a name for a login: ${name}`);
    this.#folder = join(LOGINS, name);
  }

  /** Whether nobody had saved it when this room began. */
  get isNew(): boolean {
    return this.#savedAt === 0;
  }
  #read(): Cookie[] {
    const file = join(this.#folder, COOKIES);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  }
  /** When it was last saved, by whichever room. */
  #when = () => statSync(join(this.#folder, COOKIES), { throwIfNoEntry: false })?.mtimeMs ?? 0;

  /** Before Chrome starts. */
  putStorage(profile: string): void {
    alone(() => {
      this.#recover();
      this.#savedAt = this.#when();
      this.#saved = this.#read();
      copyStorage(this.#folder, join(profile, "Default"));
    });
  }
  /** Before the first page. */
  async putCookies(line: Line): Promise<void> {
    await line.send("Storage.setCookies", { cookies: this.#saved.map(toSet) });
    this.#before = (await line.send<{ cookies: Cookie[] }>("Storage.getCookies")).cookies;
  }

  /** Closes Chrome, which then has written everything down. Returns what has to be said besides. */
  async save(line: Line, profile: string, ended: Promise<unknown>): Promise<string> {
    const { cookies } = await line.send<{ cookies: Cookie[] }>("Storage.getCookies");
    line.send("Browser.close").catch(() => {});
    await Promise.race([ended, Bun.sleep(CLOSING_MS)]);
    return alone(() => this.#replace(cookies, profile));
  }

  /** The old one goes only when the new one is in its place. */
  #replace(cookies: Cookie[], profile: string): string {
    this.#recover();
    const [next, before] = [`${this.#folder}${NEXT}`, `${this.#folder}${BEFORE}`];
    rmSync(next, { recursive: true, force: true });
    mkdirSync(next, { mode: 0o700 });
    writeFileSync(join(next, COOKIES), JSON.stringify(mergeCookies(this.#before, cookies, this.#read())), {
      mode: 0o600,
    });
    // Page storage cannot be merged: that of a room which saved meanwhile stays.
    const isNewer = this.#when() !== this.#savedAt;
    copyStorage(isNewer ? this.#folder : join(profile, "Default"), next);
    if (existsSync(this.#folder)) renameSync(this.#folder, before);
    renameSync(next, this.#folder);
    rmSync(before, { recursive: true, force: true });
    return isNewer ? ", with the page storage of another room that saved it meanwhile" : "";
  }
  /** Whoever was at this last may have been killed between the two. */
  #recover(): void {
    const before = `${this.#folder}${BEFORE}`;
    if (existsSync(before) && !existsSync(this.#folder)) renameSync(before, this.#folder);
    rmSync(before, { recursive: true, force: true });
  }
}
