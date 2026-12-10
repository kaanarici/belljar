// SPDX-License-Identifier: Apache-2.0
import { availableParallelism } from "node:os";
import type {
  PersonaCoherenceReport,
  PersonaOptions,
  PersonaPlatformId,
  PersonaPlatformSpec,
  PersonaPresetName,
  RenderMode,
  RenderProfile,
  ResolvedPersona,
  ScreenSpec,
  UpstreamProxyConfig,
  ViewportSpec,
  WindowPositionSpec,
} from "@belljar/contracts";

export interface GeoProfileSpec {
  readonly code: string;
  readonly country: string;
  readonly timeZone: string;
  readonly locale: string;
  readonly acceptLanguage: string;
}

export const GEO_PROFILES: Readonly<Record<string, GeoProfileSpec>> = {
  US: {
    code: "US",
    country: "US",
    timeZone: "America/New_York",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  "US-NY": {
    code: "US-NY",
    country: "US",
    timeZone: "America/New_York",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  "US-IL": {
    code: "US-IL",
    country: "US",
    timeZone: "America/Chicago",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  "US-TX": {
    code: "US-TX",
    country: "US",
    timeZone: "America/Chicago",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  "US-CA": {
    code: "US-CA",
    country: "US",
    timeZone: "America/Los_Angeles",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  "US-WA": {
    code: "US-WA",
    country: "US",
    timeZone: "America/Los_Angeles",
    locale: "en-US",
    acceptLanguage: "en-US,en;q=0.9",
  },
  GB: {
    code: "GB",
    country: "GB",
    timeZone: "Europe/London",
    locale: "en-GB",
    acceptLanguage: "en-GB,en-US;q=0.9,en;q=0.8",
  },
  UK: {
    code: "GB",
    country: "GB",
    timeZone: "Europe/London",
    locale: "en-GB",
    acceptLanguage: "en-GB,en-US;q=0.9,en;q=0.8",
  },
  DE: {
    code: "DE",
    country: "DE",
    timeZone: "Europe/Berlin",
    locale: "de-DE",
    acceptLanguage: "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  FR: {
    code: "FR",
    country: "FR",
    timeZone: "Europe/Paris",
    locale: "fr-FR",
    acceptLanguage: "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  NL: {
    code: "NL",
    country: "NL",
    timeZone: "Europe/Amsterdam",
    locale: "nl-NL",
    acceptLanguage: "nl-NL,nl;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  ES: {
    code: "ES",
    country: "ES",
    timeZone: "Europe/Madrid",
    locale: "es-ES",
    acceptLanguage: "es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  IT: {
    code: "IT",
    country: "IT",
    timeZone: "Europe/Rome",
    locale: "it-IT",
    acceptLanguage: "it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  SE: {
    code: "SE",
    country: "SE",
    timeZone: "Europe/Stockholm",
    locale: "sv-SE",
    acceptLanguage: "sv-SE,sv;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  CH: {
    code: "CH",
    country: "CH",
    timeZone: "Europe/Zurich",
    locale: "de-CH",
    acceptLanguage: "de-CH,de;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  CA: {
    code: "CA",
    country: "CA",
    timeZone: "America/Toronto",
    locale: "en-CA",
    acceptLanguage: "en-CA,en-US;q=0.9,en;q=0.8",
  },
  AU: {
    code: "AU",
    country: "AU",
    timeZone: "Australia/Sydney",
    locale: "en-AU",
    acceptLanguage: "en-AU,en-US;q=0.9,en;q=0.8",
  },
  JP: {
    code: "JP",
    country: "JP",
    timeZone: "Asia/Tokyo",
    locale: "ja-JP",
    acceptLanguage: "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  SG: {
    code: "SG",
    country: "SG",
    timeZone: "Asia/Singapore",
    locale: "en-SG",
    acceptLanguage: "en-SG,en-US;q=0.9,en;q=0.8",
  },
  KR: {
    code: "KR",
    country: "KR",
    timeZone: "Asia/Seoul",
    locale: "ko-KR",
    acceptLanguage: "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  IN: {
    code: "IN",
    country: "IN",
    timeZone: "Asia/Kolkata",
    locale: "en-IN",
    acceptLanguage: "en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7",
  },
  BR: {
    code: "BR",
    country: "BR",
    timeZone: "America/Sao_Paulo",
    locale: "pt-BR",
    acceptLanguage: "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
  },
};

interface HardwareVariant {
  readonly id: string;
  readonly screen: ScreenSpec;
  readonly viewport: ViewportSpec;
  readonly windowPosition?: WindowPositionSpec;
  readonly hardwareConcurrency: number;
  readonly expectedDeviceMemoryGb: number;
  readonly expectedGpuClass: string;
  readonly maxTouchPoints: number;
  readonly platform: PersonaPlatformSpec;
}

const MACOS_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "macos-mbp14",
    screen: { width: 1512, height: 982, workAreaTop: 32, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1360, height: 840, deviceScaleFactor: 2 },
    windowPosition: { x: 56, y: 48 },
    hardwareConcurrency: 10,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "apple-metal",
    maxTouchPoints: 0,
    platform: {
      os: "macos",
      navigatorPlatform: "MacIntel",
      uaPlatform: "macOS",
      platformVersion: "15.3.0",
      architecture: "arm",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
  {
    id: "macos-mba13",
    screen: { width: 1440, height: 900, workAreaTop: 25, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1280, height: 780, deviceScaleFactor: 2 },
    windowPosition: { x: 44, y: 42 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "apple-metal",
    maxTouchPoints: 0,
    platform: {
      os: "macos",
      navigatorPlatform: "MacIntel",
      uaPlatform: "macOS",
      platformVersion: "15.2.0",
      architecture: "arm",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
  {
    id: "macos-mbp16",
    screen: { width: 1728, height: 1117, workAreaTop: 37, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    windowPosition: { x: 84, y: 58 },
    hardwareConcurrency: 12,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "apple-metal",
    maxTouchPoints: 0,
    platform: {
      os: "macos",
      navigatorPlatform: "MacIntel",
      uaPlatform: "macOS",
      platformVersion: "15.4.0",
      architecture: "arm",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
];

const WINDOWS_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "win11-fhd",
    screen: { width: 1920, height: 1080, workAreaTop: 0, workAreaBottom: 48, colorDepth: 24 },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    windowPosition: { x: 72, y: 44 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "d3d11-angle",
    maxTouchPoints: 0,
    platform: {
      os: "windows",
      navigatorPlatform: "Win32",
      uaPlatform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
  {
    id: "win11-laptop-125",
    screen: { width: 1536, height: 864, workAreaTop: 0, workAreaBottom: 40, colorDepth: 24 },
    viewport: { width: 1366, height: 768, deviceScaleFactor: 1.25 },
    windowPosition: { x: 48, y: 28 },
    hardwareConcurrency: 12,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "d3d11-angle",
    maxTouchPoints: 0,
    platform: {
      os: "windows",
      navigatorPlatform: "Win32",
      uaPlatform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
  {
    id: "win11-qhd",
    screen: { width: 2560, height: 1440, workAreaTop: 0, workAreaBottom: 48, colorDepth: 24 },
    viewport: { width: 1600, height: 960, deviceScaleFactor: 1 },
    windowPosition: { x: 120, y: 64 },
    hardwareConcurrency: 16,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "d3d11-angle",
    maxTouchPoints: 0,
    platform: {
      os: "windows",
      navigatorPlatform: "Win32",
      uaPlatform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
];

const LINUX_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "linux-fhd",
    screen: { width: 1920, height: 1080, workAreaTop: 27, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    windowPosition: { x: 64, y: 48 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "vulkan-gl-linux",
    maxTouchPoints: 0,
    platform: {
      os: "linux",
      navigatorPlatform: "Linux x86_64",
      uaPlatform: "Linux",
      platformVersion: "",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
  {
    id: "linux-wxga",
    screen: { width: 1440, height: 900, workAreaTop: 27, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1280, height: 760, deviceScaleFactor: 1 },
    windowPosition: { x: 40, y: 40 },
    hardwareConcurrency: 4,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "vulkan-gl-linux",
    maxTouchPoints: 0,
    platform: {
      os: "linux",
      navigatorPlatform: "Linux x86_64",
      uaPlatform: "Linux",
      platformVersion: "",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      userAgentTemplate:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
    },
  },
];

const ANDROID_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "android-pixel8",
    screen: { width: 412, height: 915, workAreaTop: 0, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "android-gles-vulkan",
    maxTouchPoints: 5,
    platform: {
      os: "android",
      navigatorPlatform: "Linux armv81",
      uaPlatform: "Android",
      platformVersion: "14.0.0",
      architecture: "",
      bitness: "",
      model: "Pixel 8",
      mobile: true,
      userAgentTemplate:
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Mobile Safari/537.36",
    },
  },
  {
    id: "android-s24",
    screen: { width: 360, height: 780, workAreaTop: 0, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 360, height: 780, deviceScaleFactor: 3 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "android-gles-vulkan",
    maxTouchPoints: 5,
    platform: {
      os: "android",
      navigatorPlatform: "Linux armv81",
      uaPlatform: "Android",
      platformVersion: "14.0.0",
      architecture: "",
      bitness: "",
      model: "SM-S921B",
      mobile: true,
      userAgentTemplate:
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Mobile Safari/537.36",
    },
  },
];

const TIMEZONE_TO_GEO: Readonly<Record<string, string>> = {
  "America/New_York": "US-NY",
  "America/Detroit": "US-NY",
  "America/Chicago": "US-IL",
  "America/Denver": "US",
  "America/Los_Angeles": "US-CA",
  "America/Phoenix": "US-CA",
  "America/Toronto": "CA",
  "America/Vancouver": "CA",
  "Europe/London": "GB",
  "Europe/Berlin": "DE",
  "Europe/Paris": "FR",
  "Europe/Amsterdam": "NL",
  "Europe/Madrid": "ES",
  "Europe/Rome": "IT",
  "Europe/Stockholm": "SE",
  "Europe/Zurich": "CH",
  "Australia/Sydney": "AU",
  "Australia/Melbourne": "AU",
  "Asia/Tokyo": "JP",
  "Asia/Singapore": "SG",
  "Asia/Seoul": "KR",
  "Asia/Kolkata": "IN",
  "Asia/Calcutta": "IN",
  "America/Sao_Paulo": "BR",
};

export interface ProxyGeoHint {
  readonly geo?: string;
  readonly timeZone?: string;
  readonly locale?: string;
}

export function normalizeGeoCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/_/g, "-");
  if (!cleaned) return undefined;
  if (GEO_PROFILES[cleaned]) return GEO_PROFILES[cleaned].code;
  const countryOnly = cleaned.split("-")[0] ?? "";
  if (countryOnly && GEO_PROFILES[countryOnly]) return GEO_PROFILES[countryOnly].code;
  return undefined;
}

/**
 * Infers geographic exit hints from an `UpstreamProxyConfig` without logging or exposing credentials.
 * Priority: explicit `geo`/`timeZone`/`locale` fields -> redacted `label` tokens -> common proxy
 * username conventions (`-country-de`, `-cc-gb`, `_country-us_ny`, etc.).
 */
export function inferGeoFromUpstreamProxy(proxy?: UpstreamProxyConfig): ProxyGeoHint {
  if (!proxy) return {};
  const explicitGeo = normalizeGeoCode(proxy.geo);
  if (explicitGeo || proxy.timeZone || proxy.locale) {
    return {
      ...(explicitGeo ? { geo: explicitGeo } : {}),
      ...(proxy.timeZone ? { timeZone: proxy.timeZone } : {}),
      ...(proxy.locale ? { locale: proxy.locale } : {}),
    };
  }

  // Check redacted label tokens (e.g. "residential-de-1", "isp-us-ny-0")
  if (proxy.label) {
    const labelUpper = proxy.label.toUpperCase();
    const regionalMatch = /(?:^|[-_.\s])(US[-_](?:NY|CA|TX|IL|WA))(?:$|[-_.\s0-9])/.exec(labelUpper);
    if (regionalMatch?.[1]) {
      const geo = normalizeGeoCode(regionalMatch[1]);
      if (geo) return { geo };
    }
    const tokens = labelUpper.split(/[^A-Z]+/).filter(Boolean);
    // Only trust a label with exactly one country-code token; "pool in us" is ambiguous (IN vs US) and is skipped.
    const geoTokens = [...new Set(tokens.filter((token) => token.length === 2 && GEO_PROFILES[token]))];
    const [onlyGeo] = geoTokens;
    if (geoTokens.length === 1 && onlyGeo && GEO_PROFILES[onlyGeo]) {
      return { geo: GEO_PROFILES[onlyGeo].code };
    }
  }

  // Check common residential proxy username parameters in memory only (never serialized or logged).
  try {
    const parsed = new URL(proxy.url);
    const username = decodeURIComponent(parsed.username);
    if (username) {
      const paramMatch =
        /(?:^|[-_.:;])(?:country|cc|geo|loc|region)[-_:=]?([a-z]{2}(?:[-_][a-z]{2})?)(?:$|[-_.:;0-9])/i.exec(
          username,
        );
      if (paramMatch?.[1]) {
        const geo = normalizeGeoCode(paramMatch[1]);
        if (geo) return { geo };
      }
    }
  } catch {
    // ignore malformed URLs; proxy config parser handles validation later
  }

  return {};
}

function fnv1aHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hostOsToPlatformId(hostPlatform: NodeJS.Platform): PersonaPlatformId {
  if (hostPlatform === "darwin") return "macos";
  if (hostPlatform === "win32") return "windows";
  return "linux";
}

function hostOsDefaultPreset(hostPlatform: NodeJS.Platform): PersonaPresetName {
  if (hostPlatform === "darwin") return "macos-desktop";
  if (hostPlatform === "win32") return "windows-desktop";
  return "linux-desktop";
}

function variantsForPreset(
  preset: PersonaPresetName,
  hostPlatform: NodeJS.Platform,
): readonly HardwareVariant[] {
  const effective = preset === "auto" || preset === "desktop" ? hostOsDefaultPreset(hostPlatform) : preset;
  switch (effective) {
    case "macos-desktop":
      return MACOS_VARIANTS;
    case "windows-desktop":
      return WINDOWS_VARIANTS;
    case "linux-desktop":
      return LINUX_VARIANTS;
    case "mobile":
    case "android-mobile":
      return ANDROID_VARIANTS;
    default:
      return MACOS_VARIANTS;
  }
}

export interface ResolvePersonaContext {
  hostPlatform?: NodeJS.Platform;
  hostArch?: string;
  hostCores?: number;
  hostTimeZone?: string;
  mode?: RenderMode;
  upstreamProxy?: UpstreamProxyConfig;
}

/**
 * Resolves a coherent desktop or mobile persona tying together OS/UA-CH, screen + workArea + DPR,
 * window position, hardwareConcurrency, locale, Accept-Language, and timezone without JS prototype hacks.
 */
export function resolvePersona(
  input: PersonaPresetName | PersonaOptions = "auto",
  context: ResolvePersonaContext = {},
): ResolvedPersona {
  const opts: PersonaOptions = typeof input === "string" ? { preset: input } : input;
  const hostPlatform = context.hostPlatform ?? process.platform;
  const hostArch = context.hostArch ?? process.arch;
  const hostCores = Math.max(1, context.hostCores ?? availableParallelism());
  const hostTz = context.hostTimeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const requestedPreset: PersonaPresetName = opts.preset ?? "auto";
  const variants = variantsForPreset(requestedPreset, hostPlatform);

  const variantIdx = opts.seed !== undefined ? fnv1aHash(String(opts.seed)) % variants.length : 0;
  const base = variants[variantIdx] ?? variants[0];
  if (!base) {
    throw new Error(`No hardware variants configured for persona preset "${requestedPreset}"`);
  }

  const proxyHint = inferGeoFromUpstreamProxy(context.upstreamProxy);
  const resolvedGeoCode =
    normalizeGeoCode(opts.geo) ??
    proxyHint.geo ??
    TIMEZONE_TO_GEO[opts.timeZone ?? proxyHint.timeZone ?? hostTz] ??
    "US";
  const geoSpec = GEO_PROFILES[resolvedGeoCode] ?? GEO_PROFILES.US;
  if (!geoSpec) {
    throw new Error("Default US geo profile missing");
  }

  const locale = opts.locale ?? proxyHint.locale ?? geoSpec.locale;
  const acceptLanguage =
    opts.acceptLanguage ?? (opts.locale ? buildAcceptLanguageForLocale(opts.locale) : geoSpec.acceptLanguage);
  const timeZone = opts.timeZone ?? proxyHint.timeZone ?? geoSpec.timeZone;

  const hostOs = hostOsToPlatformId(hostPlatform);
  const hostOsMatched = base.platform.os === hostOs;

  // Match real host architecture on host-OS personas so UA-CH architecture aligns with the real binary/GPU.
  const platformSpec: PersonaPlatformSpec =
    hostOsMatched && !base.platform.mobile
      ? {
          ...base.platform,
          architecture: hostArch === "arm64" ? "arm" : "x86",
        }
      : { ...base.platform };

  const clampedDefaultCores = Math.max(2, Math.min(base.hardwareConcurrency, Math.max(4, hostCores)));
  const hardwareConcurrency = opts.hardwareConcurrency ?? clampedDefaultCores;

  const screen: ScreenSpec = opts.screen ? { ...opts.screen } : { ...base.screen };
  const viewport: ViewportSpec = opts.viewport ? { ...opts.viewport } : { ...base.viewport };
  const windowPosition: WindowPositionSpec | undefined = opts.windowPosition
    ? { ...opts.windowPosition }
    : base.windowPosition
      ? { ...base.windowPosition }
      : undefined;

  const warnings: string[] = [];
  if (!hostOsMatched) {
    warnings.push(
      `Cross-OS persona (${platformSpec.os}) running on ${hostOs} host: WebGL renderer, OS font corpus, and WorkerNavigator.platform come from the underlying browser engine unless a C++-patched Chromium is supplied via BELLJAR_CHROME_PATH.`,
    );
  }
  warnings.push(
    "Stock Chromium exposes no native CDP override for navigator.deviceMemory; Belljar keeps navigator descriptors untouched rather than injecting main-world prototype overrides.",
  );

  const coherence: PersonaCoherenceReport = {
    hostOsMatched,
    expectedGpuClass: base.expectedGpuClass,
    expectedDeviceMemoryGb: base.expectedDeviceMemoryGb,
    workerPlatformCoherent: hostOsMatched,
    warnings,
  };

  const renderProfile: RenderProfile = {
    mode: context.mode ?? "headless-new",
    viewport,
    screen,
    ...(windowPosition ? { windowPosition } : {}),
    locale,
    acceptLanguage,
    timeZone,
    hardwareConcurrency,
    mobile: platformSpec.mobile,
    maxTouchPoints: base.maxTouchPoints,
    platform: platformSpec,
    ...(opts.colorScheme ? { colorScheme: opts.colorScheme } : {}),
  };

  return {
    id: `${base.id}:${geoSpec.code.toLowerCase()}`,
    preset: requestedPreset,
    geo: geoSpec.code,
    renderProfile,
    coherence,
  };
}

function buildAcceptLanguageForLocale(locale: string): string {
  const base = locale.split("-")[0]?.toLowerCase() ?? "en";
  if (base === "en") {
    return locale.toLowerCase() === "en" ? "en" : `${locale},en;q=0.9`;
  }
  if (locale.toLowerCase() === base) {
    return `${base},en-US;q=0.9,en;q=0.8`;
  }
  return `${locale},${base};q=0.9,en-US;q=0.8,en;q=0.7`;
}

export interface EngineStealthGapEntry {
  readonly surface: string;
  readonly layer: "belljar_native" | "requires_cpp_chromium_patch";
  readonly status: "solved" | "host_matched" | "engine_gap";
  readonly detail: string;
}

/**
 * Honest boundary map separating what Belljar solves natively via Chrome flags + quiet CDP
 * from signals that genuinely require C++ Chromium source patches (usable via BELLJAR_CHROME_PATH).
 */
export const ENGINE_STEALTH_GAP_MAP: readonly EngineStealthGapEntry[] = [
  {
    surface: "Main-world CDP / Runtime.enable side channels",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Quiet CDP forbids main-world Runtime.enable; DOM reads and actions run in Page.createIsolatedWorld.",
  },
  {
    surface: "navigator.webdriver & automation switches",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Pipe transport (--remote-debugging-pipe) + --disable-blink-features=AutomationControlled; zero JS overrides.",
  },
  {
    surface: "UA / UA-CH / GREASE / formFactors / Sec-Fetch / Accept-Language coherence",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Exact Chromium GREASE brand order, formFactors (Desktop/Mobile), CLI --user-agent, startup Preferences intl.accept_languages, and native Emulation.setUserAgentOverride & setLocaleOverride.",
  },
  {
    surface: "Screen workArea, outer/inner geometry (no infobar delta), DPR, screenX/screenY",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Physical-scaled --screen-info with workArea insets and devicePixelRatio, --window-position, and --disable-infobars (eliminates the 56px automation infobar delta so outerHeight - innerHeight matches stock Chrome).",
  },
  {
    surface: "Worker, nested Worker, SharedWorker, ServiceWorker, and OOPIF identity parity",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Pipelined Emulation overrides on paused page/browser/nested child targets before Runtime.runIfWaitingForDebugger, plus full profile propagation to openTab().",
  },
  {
    surface: "navigator.hardwareConcurrency & mobile touch media queries",
    layer: "belljar_native",
    status: "solved",
    detail:
      "Native CDP Emulation.setHardwareConcurrencyOverride and Emulation.setTouchEmulationEnabled with zero prototype pollution.",
  },
  {
    surface: "WebRTC IP leaks & DNS leaks",
    layer: "belljar_native",
    status: "solved",
    detail:
      "--webrtc-ip-handling-policy=disable_non_proxied_udp + seeded Preferences + host-brokered DNS/egress proxy.",
  },
  {
    surface: "Behavioral mouse, scroll, keystroke physics, and PointerEvent.pressure",
    layer: "belljar_native",
    status: "solved",
    detail:
      "W3C PointerEvent pressure (0.5 on mousePressed, 0 on mouseReleased) on all clicks plus opt-in humanize physics: cubic Bezier + Fitts velocity + micro-jitter mouse paths, wheel momentum ticks, variable key hold/flight cadence (isTrusted: true).",
  },
  {
    surface: "WebGL vendor/renderer strings & GPU hardware identity",
    layer: "requires_cpp_chromium_patch",
    status: "host_matched",
    detail:
      "Matches naturally on host-OS personas with hardware GPU. Spoofing a different GPU or hiding SwiftShader/Lavapipe on GPU-less Linux requires C++ ANGLE/Blink patches.",
  },
  {
    surface: "navigator.deviceMemory",
    layer: "requires_cpp_chromium_patch",
    status: "engine_gap",
    detail:
      "Stock Chromium has no CDP override for deviceMemory; patching blink::NavigatorDeviceMemory in C++ avoids main-world prototype tells.",
  },
  {
    surface: "Cross-OS WorkerNavigator.platform",
    layer: "requires_cpp_chromium_patch",
    status: "host_matched",
    detail:
      "Stock Blink ignores Emulation.setUserAgentOverride.platform inside WorkerGlobalScope/ServiceWorkerGlobalScope; matches cleanly on host-OS personas or requires a Blink C++ patch.",
  },
  {
    surface: "Cross-OS font corpus, Canvas 2D, and AudioContext rendering hashes",
    layer: "requires_cpp_chromium_patch",
    status: "host_matched",
    detail:
      "Authentic for the host OS; spoofing Windows/macOS fonts or deterministic per-seed Canvas/Audio noise without JS lies requires C++ Skia/Blink/WebAudio patches.",
  },
  {
    surface: "TLS/JA4/HTTP2 stack customization beyond installed Google Chrome",
    layer: "requires_cpp_chromium_patch",
    status: "host_matched",
    detail:
      "Matches installed Google Chrome Stable natively (55/55 oracle). Customizing BoringSSL JA4/H2 profiles or mimicking non-Chromium browsers requires C++ network-stack patches.",
  },
];
