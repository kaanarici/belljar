// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import { runChromeVersionProbeSync } from "./chrome-version-sync.ts";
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

export type ChromeBinaryProbeReason =
  | "chrome_missing"
  | "chrome_version_timeout"
  | "chrome_version_failed"
  | "chrome_corrupt"
  | "chrome_digest_mismatch";

export class ChromeBinaryProbeError extends Error {
  readonly reason: ChromeBinaryProbeReason;

  constructor(reason: ChromeBinaryProbeReason, message: string) {
    super(message);
    this.name = "ChromeBinaryProbeError";
    this.reason = reason;
  }
}

export interface InspectChromeBinaryOptions {
  versionTimeoutMs?: number;
}

export interface ChromeBinaryInfo {
  executablePath: string;
  version: string;
  major: number;
  digest: string;
  /** Product prefix parsed from `--version` (e.g. "Google Chrome", "Chromium", "Ardia"). */
  productName?: string;
}

function resolveMacAppExecutable(candidate: string): string {
  if (process.platform !== "darwin" || !candidate.endsWith(".app")) return candidate;
  try {
    if (!statSync(candidate).isDirectory()) return candidate;
  } catch {
    return candidate;
  }
  const macosDir = join(candidate, "Contents", "MacOS");
  const baseName = candidate.slice(candidate.lastIndexOf("/") + 1, -4);
  const exact = join(macosDir, baseName);
  if (existsSync(exact)) return exact;
  return candidate;
}

export function detectChromeExecutable(explicitPath?: string): string {
  const configured =
    explicitPath?.trim() ||
    process.env.BELLJAR_CHROME_PATH?.trim() ||
    process.env.CHROME_EXECUTABLE_PATH?.trim();
  if (configured) {
    const resolved = resolveMacAppExecutable(configured);
    if (existsSync(resolved)) {
      return resolved;
    }
    throw new ChromeBinaryProbeError(
      "chrome_missing",
      `Configured Chrome binary not found at ${resolved}. Set BELLJAR_CHROME_PATH to a valid Chrome executable or unset it to auto-detect.`,
    );
  }

  for (const rawCandidate of CHROME_CANDIDATES) {
    const candidate = resolveMacAppExecutable(rawCandidate);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new ChromeBinaryProbeError(
    "chrome_missing",
    `No full Chrome binary found. Checked: ${CHROME_CANDIDATES.join(", ")}. Set BELLJAR_CHROME_PATH to a full Chrome executable.`,
  );
}

interface CachedBinaryEntry {
  readonly key: string;
  readonly info: ChromeBinaryInfo;
}

const binaryInfoCache = new Map<string, CachedBinaryEntry>();

function buildBinaryStatKey(filePath: string, stat: BigIntStats): string {
  return `${filePath}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeNs}|${stat.ctimeNs}`;
}

export function computeFileSha256Streaming(filePath: string): {
  digestHex: string;
  beforeKey: string;
  afterFdKey: string;
  afterPathKey: string;
} {
  const hash = createHash("sha256");
  const chunkSize = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(chunkSize);
  const fd = openSync(filePath, "r");
  let beforeKey = "";
  let afterFdKey = "";
  try {
    beforeKey = buildBinaryStatKey(filePath, fstatSync(fd, { bigint: true }));
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, buffer, 0, chunkSize, null);
      if (bytesRead > 0) {
        hash.update(bytesRead === chunkSize ? buffer : buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
    afterFdKey = buildBinaryStatKey(filePath, fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
  const afterPathKey = buildBinaryStatKey(filePath, statSync(filePath, { bigint: true }));
  return {
    digestHex: hash.digest("hex"),
    beforeKey,
    afterFdKey,
    afterPathKey,
  };
}

/**
 * The `--version` line of a macOS app bundle, read from its `Info.plist` (0.1 ms) instead of by starting
 * Chrome (20 ms warm, seconds cold). `undefined` for anything else, which has to be asked.
 */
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

function parseChromeVersionOutput(executablePath: string, raw: string, digestHex: string): ChromeBinaryInfo {
  const trimmed = raw.trim();
  const match = trimmed.match(/(\d+\.\d+\.\d+\.\d+)/);
  const version = match?.[1] ?? "";
  const major = Number.parseInt(version.split(".")[0] ?? "0", 10) || 0;
  if (!version || major <= 0) {
    throw new ChromeBinaryProbeError(
      "chrome_corrupt",
      `Chrome --version returned an unrecognized version string from ${executablePath}: ${JSON.stringify(trimmed.slice(0, 200))}`,
    );
  }
  const productName =
    match?.index !== undefined ? trimmed.slice(0, match.index).trim() || undefined : undefined;
  return {
    executablePath,
    version,
    major,
    digest: `sha256:${digestHex}`,
    ...(productName ? { productName } : {}),
  };
}

function classifySpawnErrno(
  executablePath: string,
  err: NodeJS.ErrnoException,
): ChromeBinaryProbeError | null {
  if (err.code === "EACCES" || err.code === "ENOEXEC" || err.code === "EISDIR") {
    return new ChromeBinaryProbeError(
      "chrome_corrupt",
      `Chrome binary is not executable (${err.code}): ${executablePath}`,
    );
  }
  if (err.code === "ENOENT") {
    return existsSync(executablePath)
      ? new ChromeBinaryProbeError(
          "chrome_corrupt",
          `Chrome binary exists but cannot be executed (invalid binary format or missing interpreter): ${executablePath}`,
        )
      : new ChromeBinaryProbeError("chrome_missing", `Chrome binary not found: ${executablePath}`);
  }
  return null;
}

function classifySyncProbeError(
  executablePath: string,
  timeoutMs: number,
  error: unknown,
): ChromeBinaryProbeError {
  const err = error as NodeJS.ErrnoException & { stderr?: string | Buffer; status?: number | null };
  const stderr =
    typeof err.stderr === "string" ? err.stderr.trim() : (err.stderr?.toString("utf8").trim() ?? "");
  if (err.code === "ETIMEDOUT") {
    return new ChromeBinaryProbeError(
      "chrome_version_timeout",
      `Chrome --version timed out after ${timeoutMs}ms (${executablePath})`,
    );
  }
  const errnoErr = classifySpawnErrno(executablePath, err);
  if (errnoErr) return errnoErr;
  const suffix = stderr ? `: ${stderr.slice(-400)}` : "";
  return new ChromeBinaryProbeError(
    "chrome_version_failed",
    `Chrome --version failed (status=${err.status ?? "unknown"}) for ${executablePath}${suffix}`,
  );
}

function assertRegularFile(executablePath: string, stat: BigIntStats): void {
  if (!stat.isFile()) {
    throw new ChromeBinaryProbeError(
      "chrome_corrupt",
      `Chrome binary path is not a regular file: ${executablePath}`,
    );
  }
}

export function inspectChromeBinary(
  explicitPath?: string,
  options: InspectChromeBinaryOptions = {},
): ChromeBinaryInfo {
  const executablePath = detectChromeExecutable(explicitPath);
  const initialStat = statSync(executablePath, { bigint: true });
  assertRegularFile(executablePath, initialStat);
  const initialKey = buildBinaryStatKey(executablePath, initialStat);
  const cached = binaryInfoCache.get(executablePath);
  if (cached && cached.key === initialKey) {
    return cached.info;
  }
  binaryInfoCache.delete(executablePath);

  const timeoutMs = Math.max(100, options.versionTimeoutMs ?? DEFAULT_CHROME_VERSION_TIMEOUT_MS);
  for (let attempt = 0; attempt < 2; attempt++) {
    const hashed = computeFileSha256Streaming(executablePath);
    if (hashed.beforeKey !== hashed.afterFdKey || hashed.beforeKey !== hashed.afterPathKey) {
      continue;
    }

    let raw: string;
    try {
      raw = readBundleVersion(executablePath) ?? runChromeVersionProbeSync(executablePath, timeoutMs);
    } catch (error) {
      throw classifySyncProbeError(executablePath, timeoutMs, error);
    }

    const postVersionKey = buildBinaryStatKey(executablePath, statSync(executablePath, { bigint: true }));
    if (postVersionKey !== hashed.beforeKey) {
      continue;
    }

    const info = parseChromeVersionOutput(executablePath, raw, hashed.digestHex);
    binaryInfoCache.set(executablePath, { key: hashed.beforeKey, info });
    return info;
  }

  throw new ChromeBinaryProbeError(
    "chrome_corrupt",
    `Chrome binary changed during digest inspection: ${executablePath}`,
  );
}

function classifyStartError(executablePath: string, error: unknown): ChromeBinaryProbeError {
  const err = error as NodeJS.ErrnoException;
  return (
    classifySpawnErrno(executablePath, err) ??
    new ChromeBinaryProbeError(
      "chrome_version_failed",
      `Chrome --version failed to start (${err.code ?? err.message}): ${executablePath}`,
    )
  );
}

async function runChromeVersionProbeAsync(executablePath: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolveOut, rejectOut) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executablePath, ["--version"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      rejectOut(classifyStartError(executablePath, error));
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killGroup = () => {
      if (child.pid !== undefined) signalProcessGroup(child.pid, "SIGKILL");
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      if (!settled) {
        settled = true;
        rejectOut(
          new ChromeBinaryProbeError(
            "chrome_version_timeout",
            `Chrome --version timed out after ${timeoutMs}ms (${executablePath})`,
          ),
        );
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2048);
    });
    child.once("error", (err: NodeJS.ErrnoException) => {
      killGroup();
      finish(() => rejectOut(classifyStartError(executablePath, err)));
    });
    child.once("close", (code, signal) => {
      killGroup();
      if (timedOut) return;
      finish(() => {
        if (code !== 0) {
          const tail = stderr.trim().slice(-400);
          const suffix = tail ? `: ${tail}` : "";
          rejectOut(
            new ChromeBinaryProbeError(
              "chrome_version_failed",
              `Chrome --version exited with ${code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`} (${executablePath})${suffix}`,
            ),
          );
          return;
        }
        resolveOut(stdout);
      });
    });
  });
}

/**
 * Process-group-safe async version probe that kills the entire child process group on timeout so a
 * hanging wrapper script (e.g. `sleep 30`) leaves zero orphaned descendants.
 */
export async function inspectChromeBinaryAsync(
  explicitPath?: string,
  options: InspectChromeBinaryOptions = {},
): Promise<ChromeBinaryInfo> {
  const executablePath = detectChromeExecutable(explicitPath);
  const initialStat = statSync(executablePath, { bigint: true });
  assertRegularFile(executablePath, initialStat);
  const initialKey = buildBinaryStatKey(executablePath, initialStat);
  const cached = binaryInfoCache.get(executablePath);
  if (cached && cached.key === initialKey) {
    return cached.info;
  }
  binaryInfoCache.delete(executablePath);

  const timeoutMs = Math.max(100, options.versionTimeoutMs ?? DEFAULT_CHROME_VERSION_TIMEOUT_MS);
  for (let attempt = 0; attempt < 2; attempt++) {
    const hashed = computeFileSha256Streaming(executablePath);
    if (hashed.beforeKey !== hashed.afterFdKey || hashed.beforeKey !== hashed.afterPathKey) {
      continue;
    }
    const raw =
      readBundleVersion(executablePath) ?? (await runChromeVersionProbeAsync(executablePath, timeoutMs));
    const postVersionKey = buildBinaryStatKey(executablePath, statSync(executablePath, { bigint: true }));
    if (postVersionKey !== hashed.beforeKey) {
      continue;
    }
    const info = parseChromeVersionOutput(executablePath, raw, hashed.digestHex);
    binaryInfoCache.set(executablePath, { key: hashed.beforeKey, info });
    return info;
  }

  throw new ChromeBinaryProbeError(
    "chrome_corrupt",
    `Chrome binary changed during digest inspection: ${executablePath}`,
  );
}

export function buildCleanChromeUserAgent(
  majorVersion: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const major = Number.isInteger(majorVersion) && majorVersion > 0 ? majorVersion : 140;
  if (platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  if (platform === "win32") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function buildPersonaUserAgent(
  majorVersion: number,
  profile?: RenderProfile,
  hostPlatform: NodeJS.Platform = process.platform,
): string {
  const major = Number.isInteger(majorVersion) && majorVersion > 0 ? majorVersion : 140;
  const platformSpec = profile?.platform;
  if (platformSpec?.userAgentTemplate) {
    return platformSpec.userAgentTemplate.replace(/\{major\}/g, String(major));
  }
  if (platformSpec) {
    switch (platformSpec.os) {
      case "macos":
        return buildCleanChromeUserAgent(major, "darwin");
      case "windows":
        return buildCleanChromeUserAgent(major, "win32");
      case "linux":
        return buildCleanChromeUserAgent(major, "linux");
      case "android":
        return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
    }
  }
  if (profile?.mobile) {
    return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
  }
  return buildCleanChromeUserAgent(major, hostPlatform);
}

/**
 * `--screen-info` for a render profile: the single owner of screen geometry defaults (desktop screens are at
 * least 1440x900 with a menu-bar work-area inset; mobile screens match the viewport).
 */
export function buildScreenInfoArg(profile: RenderProfile, desktopWorkAreaTop = 25): string {
  const width = profile.viewport?.width ?? 1280;
  const height = profile.viewport?.height ?? 720;
  const screen = profile.screen;
  return buildChromeScreenInfoArg(
    screen?.width ?? (profile.mobile ? width : Math.max(1440, width)),
    screen?.height ?? (profile.mobile ? height : Math.max(900, height)),
    screen?.workAreaTop ?? (profile.mobile ? 0 : desktopWorkAreaTop),
    {
      workAreaLeft: screen?.workAreaLeft,
      workAreaRight: screen?.workAreaRight,
      workAreaBottom: screen?.workAreaBottom,
      devicePixelRatio: profile.viewport?.deviceScaleFactor,
      colorDepth: screen?.colorDepth,
    },
  );
}

export interface ChromeScreenInfoOptions {
  workAreaLeft?: number;
  workAreaRight?: number;
  workAreaBottom?: number;
  devicePixelRatio?: number;
  colorDepth?: number;
}

export function buildChromeScreenInfoArg(
  screenWidth: number,
  screenHeight: number,
  workAreaTop = 25,
  options: ChromeScreenInfoOptions = {},
): string {
  const dpr =
    options.devicePixelRatio !== undefined &&
    Number.isFinite(options.devicePixelRatio) &&
    options.devicePixelRatio > 0
      ? options.devicePixelRatio
      : 1;
  const safeLeft = Math.max(0, Math.min(options.workAreaLeft ?? 0, Math.max(0, screenWidth - 100)));
  const safeRight = Math.max(
    0,
    Math.min(options.workAreaRight ?? 0, Math.max(0, screenWidth - safeLeft - 100)),
  );
  const safeTop = Math.max(0, Math.min(workAreaTop, Math.max(0, screenHeight - 100)));
  const safeBottom = Math.max(
    0,
    Math.min(options.workAreaBottom ?? 0, Math.max(0, screenHeight - safeTop - 100)),
  );
  // Chromium --screen-info expects physical pixel dimensions and scales screen.width/height by devicePixelRatio.
  const physW = Math.round(screenWidth * dpr);
  const physH = Math.round(screenHeight * dpr);
  const physLeft = Math.round(safeLeft * dpr);
  const physTop = Math.round(safeTop * dpr);
  const physRight = Math.round(safeRight * dpr);
  const physBottom = Math.round(safeBottom * dpr);
  const parts = [
    `${physW}x${physH}`,
    `workAreaLeft=${physLeft}`,
    `workAreaTop=${physTop}`,
    `workAreaRight=${physRight}`,
    `workAreaBottom=${physBottom}`,
  ];
  if (dpr !== 1) {
    parts.push(`devicePixelRatio=${dpr}`);
  }
  if (options.colorDepth !== undefined && Number.isInteger(options.colorDepth) && options.colorDepth !== 24) {
    parts.push(`colorDepth=${options.colorDepth}`);
  }
  return `--screen-info={${parts.join(" ")}}`;
}
