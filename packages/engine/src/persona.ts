// SPDX-License-Identifier: Apache-2.0
// The devices a session can pass for, and what Chrome is told about them. The place it seems to be in decides
// its language and its time zone.
import { availableParallelism } from "node:os";
import type * as Contracts from "@belljar/contracts";
import { defined } from "@belljar/contracts";

type System = Contracts.PersonaPlatformId;

const agent = (system: string, mobile = "") =>
  `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 ${mobile}Safari/537.36`;
const COMPUTER = { architecture: "x86", bitness: "64", model: "", mobile: false };
export const PLATFORMS: Readonly<Record<System, Contracts.PersonaPlatformSpec>> = {
  macos: {
    ...COMPUTER,
    os: "macos",
    navigatorPlatform: "MacIntel",
    uaPlatform: "macOS",
    platformVersion: "15.3.0",
    architecture: "arm",
    userAgentTemplate: agent("Macintosh; Intel Mac OS X 10_15_7"),
  },
  windows: {
    ...COMPUTER,
    os: "windows",
    navigatorPlatform: "Win32",
    uaPlatform: "Windows",
    platformVersion: "15.0.0",
    userAgentTemplate: agent("Windows NT 10.0; Win64; x64"),
  },
  linux: {
    ...COMPUTER,
    os: "linux",
    navigatorPlatform: "Linux x86_64",
    uaPlatform: "Linux",
    platformVersion: "",
    userAgentTemplate: agent("X11; Linux x86_64"),
  },
  android: {
    os: "android",
    navigatorPlatform: "Linux armv81",
    uaPlatform: "Android",
    platformVersion: "14.0.0",
    architecture: "",
    bitness: "",
    model: "Pixel 8",
    mobile: true,
    userAgentTemplate: agent("Linux; Android 10; K", "Mobile "),
  },
};
export const systemOf = (platform: NodeJS.Platform): System =>
  platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";

export function buildPersonaUserAgent(
  major: number,
  { platform, mobile }: Partial<Contracts.RenderProfile> = {},
  host: NodeJS.Platform = process.platform,
): string {
  const { userAgentTemplate = "" } = PLATFORMS[platform?.os ?? (mobile ? "android" : systemOf(host))];
  return (platform?.userAgentTemplate ?? userAgentTemplate).replaceAll("{major}", String(major));
}

const MENU_BAR_PX = 25;
const LEAST_WORK_AREA_PX = 100;

/** The screen of a render profile. Unless it says otherwise, a phone's is its viewport and a computer's is larger. */
export function buildScreenInfoArg({ viewport, screen, mobile }: Partial<Contracts.RenderProfile>): string {
  const { width = 1280, height = 720, deviceScaleFactor } = viewport ?? {};
  // 0 is how one tells Chrome to leave it as it is.
  const scale = deviceScaleFactor || 1;
  const {
    width: across = mobile ? width : Math.max(1440, width),
    height: down = mobile ? height : Math.max(900, height),
    workAreaTop = mobile ? 0 : MENU_BAR_PX,
    colorDepth = 24,
    ...inset
  }: Partial<Contracts.ScreenSpec> = screen ?? {};
  const taken = (wanted = 0, free: number) => Math.max(0, Math.min(wanted, free - LEAST_WORK_AREA_PX));
  const left = taken(inset.workAreaLeft, across);
  const right = taken(inset.workAreaRight, across - left);
  const top = taken(workAreaTop, down);
  const bottom = taken(inset.workAreaBottom, down - top);
  // Chrome wants the pixels of the device here, and divides them itself.
  const px = (value: number) => Math.round(value * scale);
  const parts = [
    `${px(across)}x${px(down)}`,
    `workAreaLeft=${px(left)}`,
    `workAreaTop=${px(top)}`,
    `workAreaRight=${px(right)}`,
    `workAreaBottom=${px(bottom)}`,
    ...(scale === 1 ? [] : [`devicePixelRatio=${scale}`]),
    ...(colorDepth === 24 ? [] : [`colorDepth=${colorDepth}`]),
  ];
  return `--screen-info={${parts.join(" ")}}`;
}

interface Device {
  readonly id: string;
  readonly cores: number;
  readonly screen: Contracts.ScreenSpec;
  readonly viewport: Contracts.ViewportSpec;
  readonly windowPosition?: Contracts.WindowPositionSpec;
  /** What sets it apart from others with the same system. */
  readonly platform?: Partial<Contracts.PersonaPlatformSpec>;
}
const DEVICES: Readonly<Record<System, readonly [Device, ...Device[]]>> = {
  macos: [
    {
      id: "macos-mbp14",
      cores: 10,
      screen: { width: 1512, height: 982, workAreaTop: 32 },
      viewport: { width: 1360, height: 840, deviceScaleFactor: 2 },
      windowPosition: { x: 56, y: 48 },
    },
    {
      id: "macos-mba13",
      cores: 8,
      screen: { width: 1440, height: 900, workAreaTop: 25 },
      viewport: { width: 1280, height: 780, deviceScaleFactor: 2 },
      windowPosition: { x: 44, y: 42 },
      platform: { platformVersion: "15.2.0" },
    },
    {
      id: "macos-mbp16",
      cores: 12,
      screen: { width: 1728, height: 1117, workAreaTop: 37 },
      viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
      windowPosition: { x: 84, y: 58 },
      platform: { platformVersion: "15.4.0" },
    },
  ],
  windows: [
    {
      id: "win11-fhd",
      cores: 8,
      screen: { width: 1920, height: 1080, workAreaBottom: 48 },
      viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
      windowPosition: { x: 72, y: 44 },
    },
    {
      id: "win11-laptop-125",
      cores: 12,
      screen: { width: 1536, height: 864, workAreaBottom: 40 },
      viewport: { width: 1366, height: 768, deviceScaleFactor: 1.25 },
      windowPosition: { x: 48, y: 28 },
    },
    {
      id: "win11-qhd",
      cores: 16,
      screen: { width: 2560, height: 1440, workAreaBottom: 48 },
      viewport: { width: 1600, height: 960, deviceScaleFactor: 1 },
      windowPosition: { x: 120, y: 64 },
    },
  ],
  linux: [
    {
      id: "linux-fhd",
      cores: 8,
      screen: { width: 1920, height: 1080, workAreaTop: 27 },
      viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
      windowPosition: { x: 64, y: 48 },
    },
    {
      id: "linux-wxga",
      cores: 4,
      screen: { width: 1440, height: 900, workAreaTop: 27 },
      viewport: { width: 1280, height: 760, deviceScaleFactor: 1 },
      windowPosition: { x: 40, y: 40 },
    },
  ],
  android: [
    {
      id: "android-pixel8",
      cores: 8,
      screen: { width: 412, height: 915 },
      viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    },
    {
      id: "android-s24",
      cores: 8,
      screen: { width: 360, height: 780 },
      viewport: { width: 360, height: 780, deviceScaleFactor: 3 },
      platform: { model: "SM-S921B" },
    },
  ],
};
const SYSTEM_OF_PRESET: Partial<Record<Contracts.PersonaPresetName, System>> = {
  "macos-desktop": "macos",
  "windows-desktop": "windows",
  "linux-desktop": "linux",
  mobile: "android",
  "android-mobile": "android",
};

/** As Chrome asks for them: `locale` first, then its language, and English for those who do not have it. */
function acceptLanguageFor(locale: string, ...others: string[]): string {
  const [language = "en"] = locale.toLowerCase().split("-");
  const first = locale.toLowerCase() === language ? language : locale;
  const english = language === "en" ? [] : ["en-US", "en"];
  return [...new Set([first, ...others, language, ...english])]
    .map((tag, i) => (i ? `${tag};q=${1 - i / 10}` : tag))
    .join(",");
}

export interface GeoProfileSpec {
  readonly code: string;
  readonly country: string;
  readonly timeZone: string;
  readonly locale: string;
  readonly acceptLanguage: string;
}

/** Where a zone is shared, the last place listed is the one meant by it. */
const PLACES: readonly (readonly [code: string, timeZones: string[], ...languages: [string, ...string[]]])[] =
  [
    ["US", ["America/New_York"], "en-US"],
    ["US-NY", ["America/New_York", "America/Detroit"], "en-US"],
    ["US-TX", ["America/Chicago"], "en-US"],
    ["US-IL", ["America/Chicago"], "en-US"],
    ["US-WA", ["America/Los_Angeles"], "en-US"],
    ["US-CA", ["America/Los_Angeles", "America/Phoenix"], "en-US"],
    ["GB", ["Europe/London"], "en-GB", "en-US"],
    ["DE", ["Europe/Berlin"], "de-DE"],
    ["FR", ["Europe/Paris"], "fr-FR"],
    ["NL", ["Europe/Amsterdam"], "nl-NL"],
    ["ES", ["Europe/Madrid"], "es-ES"],
    ["IT", ["Europe/Rome"], "it-IT"],
    ["SE", ["Europe/Stockholm"], "sv-SE"],
    ["CH", ["Europe/Zurich"], "de-CH"],
    ["CA", ["America/Toronto", "America/Vancouver"], "en-CA", "en-US"],
    ["AU", ["Australia/Sydney", "Australia/Melbourne"], "en-AU", "en-US"],
    ["JP", ["Asia/Tokyo"], "ja-JP"],
    ["SG", ["Asia/Singapore"], "en-SG", "en-US"],
    ["KR", ["Asia/Seoul"], "ko-KR"],
    ["IN", ["Asia/Kolkata", "Asia/Calcutta"], "en-IN", "en-GB", "en-US"],
    ["BR", ["America/Sao_Paulo"], "pt-BR"],
  ];
const PLACE_OF_ZONE = new Map(PLACES.flatMap(([code, zones]) => zones.map((zone) => [zone, code])));
const profiles: Record<string, GeoProfileSpec> = Object.fromEntries(
  PLACES.map(([code, [timeZone = ""], locale, ...others]) => {
    const acceptLanguage = acceptLanguageFor(locale, ...others);
    return [code, { code, country: code.slice(0, 2), timeZone, locale, acceptLanguage }];
  }),
);
export const GEO_PROFILES: Readonly<typeof profiles> = {
  ...profiles,
  ...(profiles.GB && { UK: profiles.GB }),
};

export function normalizeGeoCode(raw = ""): string | undefined {
  const code = raw.trim().toUpperCase().replaceAll("_", "-");
  return (GEO_PROFILES[code] ?? GEO_PROFILES[code.split("-")[0] ?? ""])?.code;
}

/** What a proxy says about where it is, or else what its label or its user name gives away. */
export function inferGeoFromUpstreamProxy(
  proxy?: Contracts.UpstreamProxyConfig,
): Pick<Contracts.UpstreamProxyConfig, "geo" | "timeZone" | "locale"> {
  if (!proxy) return {};
  const { timeZone, locale } = proxy;
  const asked = normalizeGeoCode(proxy.geo);
  if (asked || timeZone || locale) return { geo: asked, timeZone, locale };

  const label = proxy.label?.toUpperCase() ?? "";
  const [, region] = /(?:^|[-_.\s])(US[-_](?:NY|CA|TX|IL|WA))(?:$|[-_.\s0-9])/.exec(label) ?? [];
  // "pool in us" can mean India or the United States, so a label counts when it names one place only.
  const named = new Set(label.split(/[^A-Z]+/).filter((word) => word.length === 2 && GEO_PROFILES[word]));
  const [place] = named;
  const known = normalizeGeoCode(region ?? (named.size === 1 ? place : undefined));
  if (known) return { geo: known };

  const { username = "" } = URL.parse(proxy.url) ?? {};
  const [, code] =
    /(?:^|[-_.:;])(?:country|cc|geo|loc|region)[-_:=]?([a-z]{2}(?:[-_][a-z]{2})?)(?:$|[-_.:;0-9])/i.exec(
      username.replace(/%3[abd]/gi, decodeURIComponent),
    ) ?? [];
  const geo = normalizeGeoCode(code);
  return geo ? { geo } : {};
}

function hashOf(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

/** One device that fits together, without scripts that a page could find. The same seed gives the same device. */
export function resolvePersona(
  input: Contracts.PersonaPresetName | Contracts.PersonaOptions = "auto",
  {
    hostPlatform = process.platform,
    hostArch = process.arch,
    hostCores = availableParallelism(),
    hostTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    mode = "headless-new",
    upstreamProxy,
  }: {
    hostPlatform?: NodeJS.Platform;
    hostArch?: string;
    hostCores?: number;
    hostTimeZone?: string;
    mode?: Contracts.RenderMode;
    upstreamProxy?: Contracts.UpstreamProxyConfig;
  } = {},
): Contracts.ResolvedPersona {
  const wanted: Contracts.PersonaOptions = typeof input === "string" ? { preset: input } : input;
  const { preset = "auto", seed, colorScheme } = wanted;
  const system = SYSTEM_OF_PRESET[preset] ?? systemOf(hostPlatform);
  const [first, ...others] = DEVICES[system];
  const device = (seed !== undefined && others[(hashOf(String(seed)) % (others.length + 1)) - 1]) || first;

  const exit = inferGeoFromUpstreamProxy(upstreamProxy);
  const zone = wanted.timeZone ?? exit.timeZone;
  const code = normalizeGeoCode(wanted.geo) ?? exit.geo ?? PLACE_OF_ZONE.get(zone ?? hostTimeZone) ?? "US";
  const place = GEO_PROFILES[code] as GeoProfileSpec;

  // Its real processor on a device of this system, so that it goes with the binary and the graphics card.
  const architecture = hostArch === "arm64" ? "arm" : "x86";
  const isLikeHost = system === systemOf(hostPlatform);
  const platform = { ...PLATFORMS[system], ...device.platform, ...(isLikeHost && { architecture }) };
  const renderProfile: Contracts.RenderProfile = {
    mode,
    viewport: wanted.viewport ?? device.viewport,
    screen: wanted.screen ?? { workAreaTop: 0, workAreaBottom: 0, colorDepth: 24, ...device.screen },
    windowPosition: wanted.windowPosition ?? device.windowPosition,
    locale: wanted.locale ?? exit.locale ?? place.locale,
    acceptLanguage:
      wanted.acceptLanguage ?? (wanted.locale ? acceptLanguageFor(wanted.locale) : place.acceptLanguage),
    timeZone: zone ?? place.timeZone,
    hardwareConcurrency: wanted.hardwareConcurrency ?? Math.min(device.cores, Math.max(4, hostCores)),
    mobile: platform.mobile,
    maxTouchPoints: platform.mobile ? 5 : 0,
    platform,
    colorScheme,
  };
  const id = `${device.id}:${place.code.toLowerCase()}`;
  return { id, preset, geo: place.code, renderProfile: defined(structuredClone(renderProfile)) };
}
