// SPDX-License-Identifier: Apache-2.0
// Who the browser says it is, told the same way by headers, scripts, frames and workers.

import { execFileSync } from "node:child_process";
import type { RenderProfile } from "@belljar/contracts";
import { ignored } from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";
import { buildPersonaUserAgent, PLATFORMS, systemOf } from "./persona.ts";

export interface BrandVersion {
  brand: string;
  version: string;
}

export interface CoherentIdentity {
  browserVersion: string;
  majorVersion: number;
  userAgent: string;
  /** Only when the profile names a platform. */
  navigatorPlatform?: string;
  acceptLanguage: string;
  locale: string;
  timeZone: string;
  userAgentMetadata: {
    brands: BrandVersion[];
    fullVersionList: BrandVersion[];
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    model: string;
    mobile: boolean;
    bitness: string;
    wow64: boolean;
    formFactors: string[];
  };
}

// Mirrors Chromium's components/embedder_support/user_agent_utils.cc GenerateBrandVersionList.
const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const GREASE_VERSIONS = ["8", "99", "24"];
/** Where the grease, Chromium and Google Chrome go. */
const BRAND_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

export function generateChromeBrandList(majorVersion: number, fullVersion?: string): BrandVersion[] {
  const pick = <T>(list: readonly T[], seed: number) => list[seed % list.length] as T;
  const grease = pick(GREASE_VERSIONS, majorVersion);
  const version = fullVersion ?? String(majorVersion);
  const brands = [
    {
      brand: `Not${pick(GREASE_CHARS, majorVersion)}A${pick(GREASE_CHARS, majorVersion + 1)}Brand`,
      version: fullVersion ? `${grease}.0.0.0` : grease,
    },
    { brand: "Chromium", version },
    { brand: "Google Chrome", version },
  ];
  const order = pick(BRAND_ORDERS, majorVersion);
  return brands.map((_, place) => brands[order.indexOf(place)] as BrandVersion);
}

const host = PLATFORMS[systemOf(process.platform)];

let hostVersion: string | undefined;
/** macOS as `15.6.1`, Windows 11 as Chrome names it, and nothing on Linux. */
function hostPlatformVersion(): string {
  if (hostVersion !== undefined) return hostVersion;
  hostVersion = host.os === "linux" ? "" : "15.0.0";
  if (host.os === "macos")
    try {
      const version = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2_000 });
      hostVersion = [...version.trim().split("."), "0", "0"].slice(0, 3).join(".");
    } catch (error) {
      ignored("identity: sw_vers")(error);
    }
  return hostVersion;
}

const intl = () => Intl.DateTimeFormat().resolvedOptions();
export const detectHostTimeZone = (): string => intl().timeZone || "UTC";
const isHostLocale = (locale: string) =>
  locale.trim().replaceAll("_", "-").toLowerCase() === (intl().locale || "en-US").toLowerCase();

export function extractFullBrowserVersion(rawVersion: string): string {
  return rawVersion.match(/\d+\.\d+\.\d+\.\d+/)?.[0] ?? rawVersion.replace(/^[A-Za-z0-9._-]+\//, "");
}

export interface IdentityPlatformOverride {
  platform: string;
  platformVersion: string;
  architecture: string;
}

const defaultAcceptLanguage = (locale: string): string => {
  const [base = "en"] = locale.toLowerCase().split("-");
  return locale.toLowerCase() === base ? locale : `${locale},${base};q=0.9`;
};
const isMobile = ({ mobile, platform }: RenderProfile) => Boolean(mobile ?? platform?.mobile);
/** One pixel for each point. */
export const hasPlainScreen = (profile?: RenderProfile): boolean =>
  !profile ||
  (profile.mode === "headless-new" && !isMobile(profile) && (profile.viewport?.deviceScaleFactor ?? 1) === 1);

export function buildCoherentIdentity(
  rawBrowserVersion: string,
  rawUserAgent: string,
  profile: RenderProfile,
  machine?: IdentityPlatformOverride,
): CoherentIdentity {
  const browserVersion = extractFullBrowserVersion(rawBrowserVersion);
  const majorVersion = Number.parseInt(browserVersion, 10) || 140;
  const { platform: persona, locale = "en-US" } = profile;
  const shown = persona
    ? {
        platform: persona.uaPlatform,
        platformVersion: persona.os === host.os ? hostPlatformVersion() : persona.platformVersion,
        architecture: persona.architecture,
      }
    : (machine ?? {
        platform: host.uaPlatform,
        platformVersion: hostPlatformVersion(),
        architecture: process.arch === "arm64" ? "arm" : "x86",
      });
  const mobile = isMobile(profile);
  return {
    browserVersion,
    majorVersion,
    userAgent:
      persona || profile.mobile
        ? buildPersonaUserAgent(majorVersion, profile)
        : rawUserAgent.replaceAll(/Headless(Chrome|Chromium)\//g, "Chrome/"),
    navigatorPlatform: persona?.navigatorPlatform,
    acceptLanguage: profile.acceptLanguage ?? defaultAcceptLanguage(locale),
    locale,
    timeZone: profile.timeZone ?? detectHostTimeZone(),
    userAgentMetadata: {
      brands: generateChromeBrandList(majorVersion),
      fullVersionList: generateChromeBrandList(majorVersion, browserVersion),
      fullVersion: browserVersion,
      ...shown,
      model: persona?.model ?? "",
      mobile,
      bitness: persona?.bitness ?? "64",
      wow64: false,
      formFactors: [mobile ? "Mobile" : "Desktop"],
    },
  };
}

/** Chrome adds the q-weights to the header itself, so it wants the bare tags. */
const languageTags = (acceptLanguage: string) =>
  acceptLanguage
    .split(",")
    .map((part) => part.replace(/;.*/, "").trim())
    .filter(Boolean)
    .join(",");

type Command = readonly [method: string, params: object];

function* identityCommands(
  type: string,
  identity: CoherentIdentity,
  profile: RenderProfile,
): Generator<Command> {
  const { locale, acceptLanguage, timeZone, userAgent, userAgentMetadata, navigatorPlatform } = identity;
  const { viewport, screen, hardwareConcurrency, colorScheme } = profile;
  const isTab = type === "page";
  const needsLanguage =
    (profile.locale && !isHostLocale(profile.locale)) ||
    (profile.acceptLanguage && profile.acceptLanguage !== defaultAcceptLanguage(locale));
  yield [
    "Emulation.setUserAgentOverride",
    {
      userAgent,
      userAgentMetadata,
      platform: navigatorPlatform,
      acceptLanguage: needsLanguage ? languageTags(acceptLanguage) : undefined,
    },
  ];
  if (isTab) yield ["Emulation.setFocusEmulationEnabled", { enabled: true }];
  if (timeZone !== detectHostTimeZone()) yield ["Emulation.setTimezoneOverride", { timezoneId: timeZone }];
  if ((profile.locale || profile.platform) && !isHostLocale(locale))
    yield ["Emulation.setLocaleOverride", { locale }];
  if (hardwareConcurrency !== undefined)
    yield [
      "Emulation.setHardwareConcurrencyOverride",
      { hardwareConcurrency: Math.max(1, Math.min(128, Math.round(hardwareConcurrency))) },
    ];
  if (!isTab && type !== "iframe") return;

  if (colorScheme)
    yield [
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: colorScheme }] },
    ];
  const mobile = isMobile(profile);
  const maxTouchPoints = profile.maxTouchPoints ?? (mobile ? 5 : 0);
  if (mobile || maxTouchPoints > 0)
    yield [
      "Emulation.setTouchEmulationEnabled",
      { enabled: true, maxTouchPoints: Math.max(1, maxTouchPoints) },
    ];
  if (!isTab) return;

  // A headless desktop gets its screen from --screen-info, which keeps the window and work area apart. Overriding
  // its metrics would make them one.
  const deviceScaleFactor = viewport?.deviceScaleFactor ?? (mobile ? 2 : 1);
  if (mobile ? !viewport : profile.mode === "headless-new" || deviceScaleFactor === 1) return;
  const { width, height } = viewport ?? { width: 1280, height: 720 };
  const screenWidth = screen?.width ?? (mobile ? width : Math.max(1440, width));
  const screenHeight = screen?.height ?? (mobile ? height : Math.max(900, height));
  const isPortrait = screenHeight >= screenWidth;
  yield [
    "Emulation.setDeviceMetricsOverride",
    {
      width,
      height,
      deviceScaleFactor,
      mobile,
      screenWidth,
      screenHeight,
      screenOrientation: mobile
        ? { type: isPortrait ? "portraitPrimary" : "landscapePrimary", angle: 0 }
        : undefined,
    },
  ];
}

/**
 * Gives a session the browser's identity. For a paused frame or worker, do not wait for this: a service worker
 * answers only once it runs, and the commands arrive in order anyway.
 */
export async function applyIdentity(
  cdp: QuietCdpClient,
  target: { readonly sessionId: string; readonly type: string },
  identity: CoherentIdentity,
  profile: RenderProfile,
): Promise<void> {
  await Promise.all(
    [...identityCommands(target.type, identity, profile)].map(([method, params]) => {
      const sent = cdp.send(method, params, target.sessionId);
      // Chrome takes one locale per process; the one it already has may be right.
      const isOptional = target.type !== "page" || method === "Emulation.setLocaleOverride";
      return isOptional ? sent.catch(ignored(`identity: ${method}`)) : sent;
    }),
  );
}
