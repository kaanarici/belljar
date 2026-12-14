// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RenderProfile } from "@belljar/contracts";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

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
  const candidates = [
    explicitPath?.trim(),
    process.env.BELLJAR_CHROME_PATH?.trim(),
    process.env.CHROME_EXECUTABLE_PATH?.trim(),
    ...CHROME_CANDIDATES,
  ].filter((p): p is string => Boolean(p));

  for (const rawCandidate of candidates) {
    const candidate = resolveMacAppExecutable(rawCandidate);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No full Chrome binary found. Checked: ${candidates.join(", ")}. Set BELLJAR_CHROME_PATH to a full Chrome executable.`,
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

export function inspectChromeBinary(explicitPath?: string): ChromeBinaryInfo {
  const executablePath = detectChromeExecutable(explicitPath);
  const initialStat = statSync(executablePath, { bigint: true });
  const initialKey = buildBinaryStatKey(executablePath, initialStat);
  const cached = binaryInfoCache.get(executablePath);
  if (cached && cached.key === initialKey) {
    return cached.info;
  }
  binaryInfoCache.delete(executablePath);

  for (let attempt = 0; attempt < 2; attempt++) {
    const hashed = computeFileSha256Streaming(executablePath);
    if (hashed.beforeKey !== hashed.afterFdKey || hashed.beforeKey !== hashed.afterPathKey) {
      continue;
    }

    const raw = execFileSync(executablePath, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
    const postVersionKey = buildBinaryStatKey(executablePath, statSync(executablePath, { bigint: true }));
    if (postVersionKey !== hashed.beforeKey) {
      continue;
    }

    const match = raw.match(/(\d+\.\d+\.\d+\.\d+)/);
    const version = match?.[1] ?? "0.0.0.0";
    const major = Number.parseInt(version.split(".")[0] ?? "0", 10) || 0;
    const productName =
      match?.index !== undefined ? raw.slice(0, match.index).trim() || undefined : undefined;
    const digest = `sha256:${hashed.digestHex}`;

    const info: ChromeBinaryInfo = {
      executablePath,
      version,
      major,
      digest,
      ...(productName ? { productName } : {}),
    };
    binaryInfoCache.set(executablePath, { key: hashed.beforeKey, info });
    return info;
  }

  throw new Error(`Chrome binary changed during digest inspection: ${executablePath}`);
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
