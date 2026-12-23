// SPDX-License-Identifier: Apache-2.0
// Which Chrome this host has: where it is, its version, and the digest of its file.
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileIdentity, fileSha256 } from "./file-digest.ts";
import { signalProcessGroup } from "./process-group.ts";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

/** A cold Chrome on a busy host has taken 4 s to print its version; only a hung binary takes longer than this. */
export const DEFAULT_CHROME_VERSION_TIMEOUT_MS = 15_000;
const STDERR_SHOWN = 400;

export class ChromeBinaryProbeError extends Error {
  constructor(
    readonly reason: "chrome_missing" | "chrome_version_timeout" | "chrome_version_failed" | "chrome_corrupt",
    message: string,
  ) {
    super(message);
    this.name = "ChromeBinaryProbeError";
  }
}

export interface ChromeBinaryInfo {
  executablePath: string;
  version: string;
  major: number;
  digest: string;
  /** What it calls itself, for example "Google Chrome" or "Chromium". */
  productName?: string;
}

/** A macOS app is a folder with the program inside. */
function programIn(path: string): string {
  const program = join(path, "Contents/MacOS", basename(path, ".app"));
  return path.endsWith(".app") && existsSync(program) ? program : path;
}

function detectChromeExecutable(explicitPath?: string): string {
  const { BELLJAR_CHROME_PATH, CHROME_EXECUTABLE_PATH } = process.env;
  const [configured] = [explicitPath, BELLJAR_CHROME_PATH, CHROME_EXECUTABLE_PATH].flatMap(
    (path) => path?.trim() || [],
  );
  const wanted = configured && programIn(configured);
  const found = wanted ? existsSync(wanted) && wanted : CHROME_CANDIDATES.find((path) => existsSync(path));
  if (found) return found;
  throw new ChromeBinaryProbeError(
    "chrome_missing",
    wanted
      ? `Configured Chrome binary not found at ${wanted}. Set BELLJAR_CHROME_PATH to a valid Chrome executable or unset it to auto-detect.`
      : `No full Chrome binary found. Checked: ${CHROME_CANDIDATES.join(", ")}. Set BELLJAR_CHROME_PATH to a full Chrome executable.`,
  );
}

/** What a macOS app says about itself: 0.1 ms instead of the 20 ms, or seconds when cold, to start Chrome. */
function readBundleVersion(executablePath: string): string | undefined {
  const contents = executablePath.match(/^(.+\.app\/Contents)\/MacOS\/[^/]+$/)?.[1];
  const plistPath = contents && join(contents, "Info.plist");
  if (!plistPath || !existsSync(plistPath)) return undefined;
  const plist = readFileSync(plistPath, "utf8");
  const value = (key: string) =>
    plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`))?.[1];
  const version = value("CFBundleShortVersionString");
  if (!version || value("CFBundleExecutable") !== basename(executablePath)) return undefined;
  return `${value("CFBundleDisplayName") ?? value("CFBundleName") ?? ""} ${version}`;
}

function askVersion(executablePath: string, timeoutMs: number): string {
  const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    // A group of its own, so that a script around it that hangs is killed with all it started.
    detached: true,
  };
  const asked = spawnSync(executablePath, ["--version"], options);
  if (asked.pid) signalProcessGroup(asked.pid);
  const { code } = (asked.error ?? {}) as NodeJS.ErrnoException;
  if (code === "ETIMEDOUT")
    throw new ChromeBinaryProbeError(
      "chrome_version_timeout",
      `Chrome --version timed out after ${timeoutMs}ms (${executablePath})`,
    );
  // The last one is a script whose interpreter is missing.
  if (code && /^(?:EACCES|ENOEXEC|EISDIR|ENOENT)$/.test(code))
    throw new ChromeBinaryProbeError(
      "chrome_corrupt",
      `Chrome binary cannot be executed (${code}): ${executablePath}`,
    );
  if (asked.status !== 0) {
    const why = [code ?? asked.signal ?? `code ${asked.status}`, asked.stderr?.trim().slice(-STDERR_SHOWN)];
    throw new ChromeBinaryProbeError(
      "chrome_version_failed",
      `Chrome --version failed (${executablePath}): ${why.filter(Boolean).join(": ")}`,
    );
  }
  return asked.stdout;
}

const known = new Map<string, { readonly identity: string; readonly info: ChromeBinaryInfo }>();

/** Looks again only when the file has changed. */
export function inspectChromeBinary(
  explicitPath?: string,
  { versionTimeoutMs = DEFAULT_CHROME_VERSION_TIMEOUT_MS }: { versionTimeoutMs?: number } = {},
): ChromeBinaryInfo {
  const executablePath = detectChromeExecutable(explicitPath);
  const corrupt = (why: string) => new ChromeBinaryProbeError("chrome_corrupt", `${why}: ${executablePath}`);
  if (!statSync(executablePath).isFile()) throw corrupt("Chrome binary path is not a regular file");
  for (let attempt = 0; attempt < 2; attempt++) {
    const identity = fileIdentity(executablePath);
    const before = known.get(executablePath);
    if (before?.identity === identity) return before.info;
    const digest = `sha256:${fileSha256(executablePath)}`;
    const answer =
      readBundleVersion(executablePath) ?? askVersion(executablePath, Math.max(100, versionTimeoutMs));
    // An update may have come in between.
    if (fileIdentity(executablePath) !== identity) continue;
    const [, name = "", version = "", major] = /^(.*?)((\d+)\.\d+\.\d+\.\d+)/s.exec(answer.trim()) ?? [];
    if (!Number(major)) throw corrupt(`Chrome --version said ${JSON.stringify(answer.slice(0, 200))}`);
    const productName = name.trim() || undefined;
    const info = { executablePath, version, major: Number(major), digest, productName };
    known.set(executablePath, { identity, info });
    return info;
  }
  throw corrupt("Chrome binary keeps changing");
}
