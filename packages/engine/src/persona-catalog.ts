import type { PersonaPlatformSpec, ScreenSpec, ViewportSpec, WindowPositionSpec } from "@belljar/contracts";

export interface GeoProfileSpec {
  readonly code: string;
  readonly country: string;
  readonly timeZone: string;
  readonly locale: string;
  readonly acceptLanguage: string;
}

function geo(
  code: string,
  country: string,
  timeZone: string,
  locale: string,
  acceptLanguage: string,
): GeoProfileSpec {
  return { code, country, timeZone, locale, acceptLanguage };
}
export const GEO_PROFILES: Readonly<Record<string, GeoProfileSpec>> = {
  US: geo("US", "US", "America/New_York", "en-US", "en-US,en;q=0.9"),
  "US-NY": geo("US-NY", "US", "America/New_York", "en-US", "en-US,en;q=0.9"),
  "US-IL": geo("US-IL", "US", "America/Chicago", "en-US", "en-US,en;q=0.9"),
  "US-TX": geo("US-TX", "US", "America/Chicago", "en-US", "en-US,en;q=0.9"),
  "US-CA": geo("US-CA", "US", "America/Los_Angeles", "en-US", "en-US,en;q=0.9"),
  "US-WA": geo("US-WA", "US", "America/Los_Angeles", "en-US", "en-US,en;q=0.9"),
  GB: geo("GB", "GB", "Europe/London", "en-GB", "en-GB,en-US;q=0.9,en;q=0.8"),
  UK: geo("GB", "GB", "Europe/London", "en-GB", "en-GB,en-US;q=0.9,en;q=0.8"),
  DE: geo("DE", "DE", "Europe/Berlin", "de-DE", "de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7"),
  FR: geo("FR", "FR", "Europe/Paris", "fr-FR", "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7"),
  NL: geo("NL", "NL", "Europe/Amsterdam", "nl-NL", "nl-NL,nl;q=0.9,en-US;q=0.8,en;q=0.7"),
  ES: geo("ES", "ES", "Europe/Madrid", "es-ES", "es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7"),
  IT: geo("IT", "IT", "Europe/Rome", "it-IT", "it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7"),
  SE: geo("SE", "SE", "Europe/Stockholm", "sv-SE", "sv-SE,sv;q=0.9,en-US;q=0.8,en;q=0.7"),
  CH: geo("CH", "CH", "Europe/Zurich", "de-CH", "de-CH,de;q=0.9,en-US;q=0.8,en;q=0.7"),
  CA: geo("CA", "CA", "America/Toronto", "en-CA", "en-CA,en-US;q=0.9,en;q=0.8"),
  AU: geo("AU", "AU", "Australia/Sydney", "en-AU", "en-AU,en-US;q=0.9,en;q=0.8"),
  JP: geo("JP", "JP", "Asia/Tokyo", "ja-JP", "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7"),
  SG: geo("SG", "SG", "Asia/Singapore", "en-SG", "en-SG,en-US;q=0.9,en;q=0.8"),
  KR: geo("KR", "KR", "Asia/Seoul", "ko-KR", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"),
  IN: geo("IN", "IN", "Asia/Kolkata", "en-IN", "en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7"),
  BR: geo("BR", "BR", "America/Sao_Paulo", "pt-BR", "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7"),
};

export interface HardwareVariant {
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

export const MACOS_VARIANTS: readonly HardwareVariant[] = [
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

function windowsPlatform(): PersonaPlatformSpec {
  return {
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
  };
}

export const WINDOWS_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "win11-fhd",
    screen: { width: 1920, height: 1080, workAreaTop: 0, workAreaBottom: 48, colorDepth: 24 },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    windowPosition: { x: 72, y: 44 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "d3d11-angle",
    maxTouchPoints: 0,
    platform: windowsPlatform(),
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
    platform: windowsPlatform(),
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
    platform: windowsPlatform(),
  },
];

function linuxPlatform(): PersonaPlatformSpec {
  return {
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
  };
}

export const LINUX_VARIANTS: readonly HardwareVariant[] = [
  {
    id: "linux-fhd",
    screen: { width: 1920, height: 1080, workAreaTop: 27, workAreaBottom: 0, colorDepth: 24 },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    windowPosition: { x: 64, y: 48 },
    hardwareConcurrency: 8,
    expectedDeviceMemoryGb: 8,
    expectedGpuClass: "vulkan-gl-linux",
    maxTouchPoints: 0,
    platform: linuxPlatform(),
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
    platform: linuxPlatform(),
  },
];

export const ANDROID_VARIANTS: readonly HardwareVariant[] = [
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

export const TIMEZONE_TO_GEO: Readonly<Record<string, string>> = {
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
