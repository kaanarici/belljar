// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { debuglog } from "node:util";
import { BelljarError, type SessionCookieState } from "@belljar/contracts";
import {
  createPipeTransport,
  inspectChromeBinary,
  isLoopbackIp,
  isProcessAlive,
  isProcessGroupAlive,
  QuietCdpClient,
  signalProcessGroup,
} from "@belljar/engine";

import { prepareCookiesDb, SqliteUnavailableError, snapshotChromeProfileCookies } from "./cookie-snapshot.ts";

const log = debuglog("belljar");
const VALID_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SCRUB_ENV_RE = /(SECRET|TOKEN|API_KEY|PASSWORD|CREDENTIAL|COOKIE|AUTH|PROXY)/i;
const CHROME_READER_FLAGS =
  "--headless=new --remote-debugging-pipe --no-first-run --no-default-browser-check --disable-background-networking --disable-breakpad --disable-component-update --disable-domain-reliability --disable-sync --metrics-recording-only --no-pings --proxy-server=http://127.0.0.1:1".split(
    " ",
  );

export type CookieImportErrorReason =
  | "invalid_domain"
  | "invalid_chrome_profile"
  | "source_not_found"
  | "cookies_db_not_found"
  | "cookies_db_corrupt"
  | "sqlite_unavailable"
  | "chrome_launch_failed"
  | "decryption_failed";

export class CookieImportError extends BelljarError {
  readonly code = "COOKIE_IMPORT_FAILED" as const;
  constructor(
    readonly reason: CookieImportErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "CookieImportError";
  }
}

export type CookieConflictKind = "existing_conflict" | "source_duplicate";
export type CookieConflictReason = "value_mismatch" | "domain_scope_mismatch" | "attributes_mismatch";
export interface CookieImportConflict {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
  readonly kind: CookieConflictKind;
  readonly reason: CookieConflictReason;
}
export interface ReadChromeCookiesOptions {
  fromChromeDir: string;
  domains: readonly string[];
  chromeProfileName?: string;
  chromePath?: string;
  /** On macOS/Linux, defaults to mock/basic keychain so imports never touch the real OS keyring unless opted in. */
  useSystemKeychain?: boolean;
  timeoutMs?: number;
  nowMs?: number;
}
export interface ReadChromeCookiesResult {
  readonly cookies: SessionCookieState[];
  readonly filteredOutCount: number;
  readonly expiredCount: number;
  readonly sourceCookiesPath: string;
  readonly normalizedDomains: string[];
}
export interface MergeCookiesParams {
  existing: readonly SessionCookieState[];
  incoming: readonly SessionCookieState[];
  domains: readonly string[];
}
export interface MergeCookiesResult {
  readonly mergedCookies: SessionCookieState[];
  readonly importedCount: number;
  readonly unchangedCount: number;
  readonly filteredOutCount: number;
  readonly conflicts: CookieImportConflict[];
  readonly normalizedDomains: string[];
}
type RawCdpCookie = SessionCookieState & { session?: boolean };

export function normalizeDomainFilters(domains: readonly string[]): string[] {
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new CookieImportError("invalid_domain", "At least one --domain filter is required");
  }
  const unique = new Set<string>();
  for (const raw of domains) {
    const cleaned = raw.trim().toLowerCase().replace(/^\./, "");
    if (!cleaned || cleaned.includes("..") || !VALID_DOMAIN_RE.test(cleaned)) {
      throw new CookieImportError("invalid_domain", `Invalid domain filter "${raw}"`);
    }
    unique.add(cleaned);
  }
  return [...unique].sort();
}

export function cookieMatchesDomains(cookieDomain: string, normalizedDomains: readonly string[]): boolean {
  const host = cookieDomain.trim().replace(/^\./, "").toLowerCase();
  return Boolean(host) && normalizedDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function deriveOriginsForImportedCookies(
  normalizedDomains: readonly string[],
  cookies: readonly SessionCookieState[],
): string[] {
  const hosts = new Set<string>(normalizedDomains);
  for (const c of cookies) {
    const clean = c.domain.trim().replace(/^\./, "").toLowerCase();
    if (clean) hosts.add(clean);
  }
  return [...hosts].sort().map((h) => {
    const local = h === "localhost" || h.endsWith(".localhost") || isLoopbackIp(h);
    return `${local ? "http" : "https"}://${h.includes(":") ? `[${h}]` : h}`;
  });
}

const exactRowKey = (domain: string, path: string, name: string) =>
  `${domain.toLowerCase()}\0${path || "/"}\0${name}`;
const conflictKey = (c: Pick<SessionCookieState, "domain" | "path" | "name">) =>
  `${c.domain.replace(/^\./, "").toLowerCase()}\0${c.path || "/"}\0${c.name}`;
const cookiesEqual = (a: SessionCookieState, b: SessionCookieState) =>
  a.value === b.value &&
  a.domain.toLowerCase() === b.domain.toLowerCase() &&
  (a.path || "/") === (b.path || "/") &&
  Boolean(a.httpOnly) === Boolean(b.httpOnly) &&
  Boolean(a.secure) === Boolean(b.secure) &&
  (a.sameSite ?? undefined) === (b.sameSite ?? undefined);

function normalizeCookie(c: SessionCookieState): SessionCookieState {
  const out: SessionCookieState = { name: c.name, value: c.value, domain: c.domain, path: c.path || "/" };
  if (c.expires !== undefined && c.expires > 0) out.expires = c.expires;
  if (c.httpOnly !== undefined) out.httpOnly = c.httpOnly;
  if (c.secure !== undefined) out.secure = c.secure;
  if (c.sameSite !== undefined) out.sameSite = c.sameSite;
  return out;
}

function applyBatch(
  target: SessionCookieState[],
  index: Map<string, SessionCookieState>,
  batch: readonly SessionCookieState[],
  kind: CookieConflictKind,
  conflicts: CookieImportConflict[],
) {
  let added = 0;
  let unchanged = 0;
  for (const c of batch) {
    const key = conflictKey(c);
    const cur = index.get(key);
    if (!cur) {
      index.set(key, c);
      target.push(c);
      added += 1;
    } else if (cookiesEqual(cur, c)) {
      unchanged += 1;
    } else {
      const reason: CookieConflictReason =
        cur.value !== c.value
          ? "value_mismatch"
          : cur.domain.toLowerCase() !== c.domain.toLowerCase()
            ? "domain_scope_mismatch"
            : "attributes_mismatch";
      conflicts.push({ name: c.name, domain: c.domain, path: c.path || "/", kind, reason });
    }
  }
  return { added, unchanged };
}

/** Filters incoming cookies to `domains` and merges with `existing` without overwriting conflicting duplicates. */
export function mergeImportedCookies(params: MergeCookiesParams): MergeCookiesResult {
  const normalizedDomains = normalizeDomainFilters(params.domains);
  const matching = params.incoming
    .filter((c) => cookieMatchesDomains(c.domain, normalizedDomains))
    .map(normalizeCookie);
  const filteredOutCount = params.incoming.length - matching.length;
  matching.sort((a, b) => {
    const hostCmp = a.domain
      .replace(/^\./, "")
      .toLowerCase()
      .localeCompare(b.domain.replace(/^\./, "").toLowerCase());
    if (hostCmp !== 0) return hostCmp;
    const dot = (a.domain.startsWith(".") ? 1 : 0) - (b.domain.startsWith(".") ? 1 : 0);
    return dot || (a.path || "/").localeCompare(b.path || "/") || a.name.localeCompare(b.name);
  });
  const conflicts: CookieImportConflict[] = [];
  const deduped: SessionCookieState[] = [];
  const srcPhase = applyBatch(deduped, new Map(), matching, "source_duplicate", conflicts);
  const mergedCookies = params.existing.map(normalizeCookie);
  const existingIdx = new Map<string, SessionCookieState>();
  for (const c of mergedCookies) if (!existingIdx.has(conflictKey(c))) existingIdx.set(conflictKey(c), c);
  const mergePhase = applyBatch(mergedCookies, existingIdx, deduped, "existing_conflict", conflicts);
  return {
    mergedCookies,
    importedCount: mergePhase.added,
    unchangedCount: srcPhase.unchanged + mergePhase.unchanged,
    filteredOutCount,
    conflicts,
    normalizedDomains,
  };
}

function resolveProfileLayout(fromChromeDir: string, profileName = "Default") {
  const trimmed = profileName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\]/.test(trimmed)) {
    throw new CookieImportError("invalid_chrome_profile", `Invalid Chrome profile name "${profileName}"`);
  }
  const resolved = resolve(fromChromeDir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new CookieImportError("source_not_found", `Chrome profile directory not found: ${resolved}`);
  }
  const findRel = (dir: string): "Cookies" | "Network/Cookies" | null =>
    existsSync(join(dir, "Network", "Cookies"))
      ? "Network/Cookies"
      : existsSync(join(dir, "Cookies"))
        ? "Cookies"
        : null;
  const direct = findRel(resolved);
  if (direct) return { srcUserData: dirname(resolved), srcProfile: resolved, rel: direct, target: "Default" };
  const nestedDir = join(resolved, trimmed);
  const nested = existsSync(nestedDir) ? findRel(nestedDir) : null;
  if (nested) return { srcUserData: resolved, srcProfile: nestedDir, rel: nested, target: trimmed };
  throw new CookieImportError(
    "cookies_db_not_found",
    `No Chrome Cookies database found in ${resolved} or ${nestedDir}`,
  );
}

function prepareTempDb(tempCookiesPath: string, normalizedDomains: readonly string[], nowMs: number) {
  try {
    return prepareCookiesDb({
      tempCookiesPath,
      matchesDomain: (hostKey) => cookieMatchesDomains(hostKey, normalizedDomains),
      exactRowKey,
      nowMs,
    });
  } catch (error) {
    if (error instanceof CookieImportError) throw error;
    throw new CookieImportError(
      error instanceof SqliteUnavailableError ? "sqlite_unavailable" : "cookies_db_corrupt",
      `Failed to read Chrome Cookies database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function reapChild(pid: number, exited: Promise<number | null>): Promise<void> {
  if (!isProcessAlive(pid) && !isProcessGroupAlive(pid)) return;
  signalProcessGroup(pid, "SIGKILL");
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    exited,
    new Promise<void>((r) => {
      timer = setTimeout(r, 2_000);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

async function readViaChromeCdp(params: {
  tempUserDataDir: string;
  tempHomeDir: string;
  targetProfileName: string;
  chromePath?: string;
  useSystemKeychain: boolean;
  timeoutMs: number;
}): Promise<RawCdpCookie[]> {
  let executablePath: string;
  try {
    executablePath = inspectChromeBinary(params.chromePath).executablePath;
  } catch (error) {
    throw new CookieImportError(
      "chrome_launch_failed",
      `Cannot locate Chrome: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SCRUB_ENV_RE.test(k)) env[k] = v;
  if (!params.useSystemKeychain) env.HOME = params.tempHomeDir;
  const child = spawn(
    executablePath,
    [
      ...CHROME_READER_FLAGS,
      `--user-data-dir=${params.tempUserDataDir}`,
      `--profile-directory=${params.targetProfileName}`,
      ...(!params.useSystemKeychain
        ? process.platform === "darwin"
          ? ["--use-mock-keychain"]
          : process.platform === "linux"
            ? ["--password-store=basic"]
            : []
        : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env, detached: true },
  );
  const writePipe = child.stdio[3] as Writable | null;
  const readPipe = child.stdio[4] as Readable | null;
  const pid = child.pid;
  let stderrTail = "";
  child.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = `${stderrTail}${typeof d === "string" ? d : d.toString("utf8")}`.slice(-2048);
  });
  child.stderr?.resume();
  const exited = once(child, "exit").then(
    ([code]) => (typeof code === "number" ? code : null),
    () => null,
  );
  if (!writePipe || !readPipe || pid === undefined) {
    if (pid !== undefined) await reapChild(pid, exited);
    throw new CookieImportError("chrome_launch_failed", "Failed to open Chrome CDP stdio pipes");
  }
  const cdp = new QuietCdpClient(createPipeTransport(writePipe, readPipe));
  try {
    const res = await cdp.send<{ cookies?: RawCdpCookie[] }>(
      "Storage.getCookies",
      {},
      { timeoutMs: params.timeoutMs },
    );
    return res.cookies ?? [];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const suffix = stderrTail.trim() ? ` (stderr: ${stderrTail.trim().slice(-240)})` : "";
    throw new CookieImportError("chrome_launch_failed", `Chrome cookie export failed: ${detail}${suffix}`);
  } finally {
    cdp.close();
    try {
      writePipe.destroy();
      readPipe.destroy();
      child.stderr?.destroy();
    } catch {
      log("cookie-import: Failed to destroy pipes");
    }
    await reapChild(pid, exited);
  }
}

/** Reads and decrypts domain-filtered cookies from a Chrome profile directory without modifying it. */
export async function readChromeCookies(options: ReadChromeCookiesOptions): Promise<ReadChromeCookiesResult> {
  const normalizedDomains = normalizeDomainFilters(options.domains);
  const layout = resolveProfileLayout(options.fromChromeDir, options.chromeProfileName ?? "Default");
  const nowMs = options.nowMs ?? Date.now();
  const useSystemKeychain = options.useSystemKeychain === true;
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000);
  const tempRoot = mkdtempSync(join(tmpdir(), "belljar-cookie-import-"));
  const tempUserDataDir = join(tempRoot, "profile");
  const tempHomeDir = join(tempRoot, "home");
  mkdirSync(tempHomeDir, { recursive: true, mode: 0o700 });
  try {
    const dstCookies = join(tempUserDataDir, layout.target, layout.rel);
    const srcBase = join(layout.srcProfile, layout.rel);
    try {
      snapshotChromeProfileCookies({
        srcUserData: layout.srcUserData,
        srcBase,
        tempUserDataDir,
        dstCookies,
        stageDir: join(tempRoot, "stage"),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const reason = error instanceof SqliteUnavailableError ? "sqlite_unavailable" : "cookies_db_corrupt";
      throw new CookieImportError(reason, `Failed to snapshot Chrome Cookies database: ${msg}`);
    }

    const prepared = prepareTempDb(dstCookies, normalizedDomains, nowMs);
    if (prepared.encryptedRowKeys.size === 0) {
      return {
        cookies: prepared.plaintextCookies,
        filteredOutCount: prepared.filteredOutCount,
        expiredCount: prepared.expiredCount,
        sourceCookiesPath: srcBase,
        normalizedDomains,
      };
    }
    const rawCookies = await readViaChromeCdp({
      tempUserDataDir,
      tempHomeDir,
      targetProfileName: layout.target,
      ...(options.chromePath ? { chromePath: options.chromePath } : {}),
      useSystemKeychain,
      timeoutMs,
    });
    const returnedKeys = new Set<string>();
    const cookies: SessionCookieState[] = [];
    for (const c of rawCookies) {
      if (!cookieMatchesDomains(c.domain, normalizedDomains)) continue;
      const key = exactRowKey(c.domain, c.path, c.name);
      returnedKeys.add(key);
      cookies.push(
        normalizeCookie(prepared.sessionRowKeys.has(key) || c.session ? { ...c, expires: undefined } : c),
      );
    }
    const missing = [...prepared.encryptedRowKeys].filter((k) => !returnedKeys.has(k)).length;
    if (missing > 0) {
      const hint =
        process.platform === "darwin" && !useSystemKeychain
          ? " Pass --system-keychain if this Chrome profile uses the macOS login keychain."
          : "";
      throw new CookieImportError(
        "decryption_failed",
        `Chrome could not decrypt ${missing} matching cookie(s).${hint}`,
      );
    }
    return {
      cookies,
      filteredOutCount: prepared.filteredOutCount,
      expiredCount: prepared.expiredCount,
      sourceCookiesPath: srcBase,
      normalizedDomains,
    };
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      log("cookie-import: Failed to clean temp dir");
    }
  }
}
