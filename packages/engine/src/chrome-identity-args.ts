// SPDX-License-Identifier: Apache-2.0
// User agent and screen flags that make Chrome present one consistent device.
import type { RenderProfile } from "@belljar/contracts";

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
