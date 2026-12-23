// SPDX-License-Identifier: Apache-2.0
// `belljar profile import`: takes the cookies of some sites from a Chrome profile on this machine into a saved login.
// That profile is only read. Chrome itself opens a copy of its cookies, since only Chrome can decrypt them.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isLoopbackHost, messageOf, type SessionCookieState } from "@belljar/contracts";
import { LoginFolder } from "@belljar/daemon";
import { createPipeTransport, inspectChromeBinary, QuietCdpClient } from "@belljar/engine";
import { launchChrome } from "@belljar/engine/internal";
import { badRequest, CliError, type Command, type Flags, flag, option, repeated } from "./command.ts";

const READ_MS = 15_000;
const COPY_TIMES = 5;
/** Of the database itself, and of what SQLite keeps beside it. */
const PARTS = ["", "-journal", "-wal"];
/** Chrome counts microseconds from 1601. That is more than a number holds, so SQLite does the sum. */
const NOW = "(unixepoch() + 11644473600) * 1000000";

interface Source {
  /** What holds the profiles, and `Local State`. */
  readonly root: string;
  readonly profile: string;
  /** Where its cookies are, seen from `root`. */
  readonly cookies: string;
}

/** `from` is Chrome's folder, or the one of a single profile in it. */
function findCookies(from: string, profile: string): Source {
  const dir = resolve(from);
  if (!existsSync(dir)) throw new CliError("source_not_found", `There is no folder ${dir}`);
  for (const at of [dir, join(dir, profile)])
    for (const name of [join("Network", "Cookies"), "Cookies"])
      if (existsSync(join(at, name)))
        return { root: dirname(at), profile: basename(at), cookies: join(basename(at), name) };
  throw new CliError(
    "cookies_db_not_found",
    `There are no Chrome cookies in ${dir} or ${join(dir, profile)}`,
  );
}

/** Copies them as they were at one moment, though Chrome may be writing to them. */
function copyCookies(from: string, to: string): void {
  const state = () =>
    PARTS.map((part) => {
      const { size, mtimeMs } = statSync(from + part, { throwIfNoEntry: false }) ?? {};
      return `${size} ${mtimeMs}`;
    }).join();
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  for (let i = 0; i < COPY_TIMES; i++) {
    const before = state();
    for (const part of PARTS) {
      rmSync(to + part, { force: true });
      if (existsSync(from + part)) copyFileSync(from + part, to + part);
    }
    if (state() === before) return;
    Bun.sleepSync(100);
  }
  throw new CliError("cookies_db_busy", "Chrome keeps writing its cookies. Close it, or try again");
}

const keyOf = ({ domain, path, name }: Pick<SessionCookieState, "domain" | "path" | "name">) =>
  JSON.stringify([domain, path, name]);

/** Leaves only the cookies of these hosts that are still good, in a form that Chrome does not drop as it starts. */
function keepOnly(file: string, hosts: readonly string[]) {
  const db = new Database(file);
  try {
    const isWanted = hosts.map(() => "host_key = ? OR host_key LIKE ?").join(" OR ");
    const { changes: filteredOut } = db.run(
      `DELETE FROM cookies WHERE NOT (${isWanted})`,
      hosts.flatMap((host) => [host, `%.${host}`]),
    );
    const { changes: expired } = db.run(
      `DELETE FROM cookies WHERE is_persistent = 1 AND expires_utc < ${NOW}`,
    );
    type Row = { domain: string; path: string; name: string; isKept: number };
    const rows = db.query<Row, []>(
      "SELECT host_key AS domain, path, name, is_persistent AS isKept FROM cookies",
    );
    const found = new Map(rows.all().map((row) => [keyOf(row), row.isKept === 1]));
    db.run(`UPDATE cookies SET is_persistent = 1, has_expires = 1, expires_utc = ${NOW} + 86400000000
      WHERE is_persistent = 0`);
    return { filteredOut, expired, found };
  } catch (error) {
    throw new CliError("cookies_db_corrupt", `Chrome's cookies cannot be read: ${messageOf(error)}`);
  } finally {
    db.close();
  }
}

async function readChrome(from: Source, hosts: readonly string[], flags: Flags) {
  const isSystem = flags.on("system-keychain");
  const { executablePath, major } = inspectChromeBinary(flags.text("chrome-path"));
  let kept = { filteredOut: 0, expired: 0, found: new Map<string, boolean>() };
  const chrome = launchChrome({
    ...{ executablePath, major, hasSystemKeychain: isSystem },
    profile: { mode: "headless-new" },
    // Nothing listens there, so it reaches nobody.
    proxyPort: 1,
    extraArgs: [
      `--profile-directory=${from.profile}`,
      ...(process.platform === "linux" && !isSystem ? ["--password-store=basic"] : []),
    ],
    prepare(dir) {
      const state = join(from.root, "Local State");
      if (existsSync(state)) copyFileSync(state, join(dir, "Local State"));
      copyCookies(join(from.root, from.cookies), join(dir, from.cookies));
      kept = keepOnly(join(dir, from.cookies), hosts);
    },
  });
  const cdp = new QuietCdpClient(createPipeTransport(chrome.writePipe, chrome.readPipe));
  try {
    const reply = await cdp.send<{ cookies: SessionCookieState[] }>("Storage.getCookies", undefined, {
      timeoutMs: READ_MS,
    });
    const cookies = reply.cookies.flatMap((cookie): SessionCookieState[] => {
      const isKept = kept.found.get(keyOf(cookie));
      if (isKept === undefined) return [];
      const { name, value, domain, path, httpOnly, secure, sameSite, expires } = cookie;
      return [
        { name, value, domain, path, httpOnly, secure, sameSite, expires: isKept ? expires : undefined },
      ];
    });
    const lost = kept.found.size - cookies.length;
    if (!lost) return { ...kept, cookies };
    const hint = isSystem ? "" : ". If they are from your own Chrome, add --system-keychain";
    throw new CliError("decryption_failed", `Chrome could not decrypt ${lost} of these cookies${hint}`);
  } catch (error) {
    if (error instanceof CliError) throw error;
    const why = [messageOf(error), chrome.stderrTail()].filter(Boolean).join(": ");
    throw new CliError("chrome_launch_failed", `Chrome did not read its cookies: ${why}`);
  } finally {
    cdp.close();
    await chrome.kill();
  }
}

const hostOf = (domain: string) => domain.replace(/^\./, "").toLowerCase();

/** Adds them to a login. One that it has already with another value stays as it is. */
function merge(saved: readonly SessionCookieState[], found: readonly SessionCookieState[]) {
  const cookies = [...saved];
  const conflicts: object[] = [];
  let unchanged = 0;
  for (const cookie of found) {
    const { name, domain, path } = cookie;
    const own = saved.find(
      (one) => one.name === name && one.path === path && hostOf(one.domain) === hostOf(domain),
    );
    if (!own) cookies.push(cookie);
    else if (own.value === cookie.value && own.domain === domain) unchanged++;
    else {
      const reason = own.value === cookie.value ? "domain_scope_mismatch" : "value_mismatch";
      conflicts.push({ name, domain, path, kind: "existing_conflict", reason });
    }
  }
  return { cookies, conflicts, unchanged, imported: cookies.length - saved.length };
}

async function importLogin(flags: Flags) {
  const from = flags.text("from-chrome");
  const hosts = flags.list("domain").map((domain) => hostOf(domain));
  if (!from || !hosts.length)
    throw badRequest("profile import needs --from-chrome <dir> and --domain <host>");
  const wrong = hosts.find((host) => !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host));
  if (wrong !== undefined)
    throw new CliError("invalid_domain", `--domain takes a host such as example.com, not ${wrong}`);
  const profileId = flags.text("profile") ?? "default";
  if (!/^(?!\.{1,2}$)[\w.-]{1,128}$/.test(profileId))
    throw new CliError("invalid_profile_id", `Invalid --profile id "${profileId}"`);
  const principalId = flags.text("principal", "BELLJAR_DAEMON_PRINCIPAL") ?? "local-user";
  const folder = new LoginFolder({
    dir: flags.text("store-dir", "BELLJAR_PROFILE_DIR"),
    keyFile: flags.text("key-file", "BELLJAR_PROFILE_KEY_FILE"),
  });
  const source = findCookies(from, flags.text("chrome-profile") ?? "Default");
  const saved = folder.store.load({ principalId, profileId });
  const { cookies: found, filteredOut, expired } = await readChrome(source, hosts, flags);
  const { cookies, ...counts } = merge(saved?.data.cookies ?? [], found);
  const origins = flags.list("origin");
  const asOrigin = (host: string) => `${isLoopbackHost(host) ? "http" : "https"}://${host}`;
  const { version, allowedOrigins } = folder.store.save({
    principalId,
    profileId,
    data: { cookies, origins: saved?.data.origins ?? [], savedAtMs: Date.now() },
    allowedOrigins: [
      ...(saved?.metadata.allowedOrigins ?? []),
      ...(origins.length ? origins : [...hosts, ...found.map(({ domain }) => hostOf(domain))].map(asOrigin)),
    ],
    ttlMs: flags.whole("ttl-ms"),
    expectedVersion: saved?.metadata.version ?? 0,
  });
  const { dir: storeDir, keyFile } = folder;
  const about = { profileId, principalId, version, storeDir, keyFile, domains: hosts, allowedOrigins };
  return { ok: true, ...about, ...counts, filteredOut, expired, totalCookies: cookies.length };
}

export const PROFILE: Command = {
  usage: "profile import --from-chrome <dir> --domain <host> [options]",
  summary:
    "Copy the cookies of some sites from a Chrome profile on this machine into an encrypted login. That profile is only read.",
  takes: [1, 1],
  options: {
    "from-chrome": option("<dir>", "Chrome's user data folder, or the folder of one profile in it"),
    "chrome-profile": option("<name>", "Which profile of that folder (default: Default)"),
    domain: repeated("<host>", "Site to take, with its subdomains (repeatable)"),
    profile: option("<id>", "Name of the login (default: default)"),
    principal: option("<id>", "Whose login it is (default: $BELLJAR_DAEMON_PRINCIPAL or local-user)"),
    "store-dir": option(
      "<dir>",
      "Folder of the logins; has to exist (default: $BELLJAR_PROFILE_DIR or ~/.belljar/profiles)",
    ),
    "key-file": option("<path>", "Their key; has to exist (default: <store-dir>/master.key)"),
    origin: repeated("<origin>", "Address the login is for (repeatable; default: those of the cookies)"),
    "ttl-ms": option("<ms>", "How long it is good for (default: as long as its cookies)"),
    "chrome-path": option("<path>", "Chrome to read them with"),
    "system-keychain": flag("Let Chrome use the keychain of this machine, as your own Chrome does"),
    json: flag("Emit JSON output"),
  },
  async run([action = ""], flags) {
    if (action !== "import") throw badRequest(`belljar profile has no command "${action}". It has import`);
    const payload = await importLogin(flags);
    const { imported, unchanged, conflicts, filteredOut, expired, profileId, storeDir } = payload;
    const lines = [
      `Imported ${imported} cookies into the login "${profileId}" in ${storeDir}`,
      `Already there: ${unchanged}. Of other sites: ${filteredOut}. Expired: ${expired}.`,
      ...conflicts.map((one) => `Kept as it was: ${JSON.stringify(one)}`),
    ];
    return { payload, text: lines.join("\n") };
  },
};
