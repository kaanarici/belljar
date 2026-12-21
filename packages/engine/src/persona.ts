// SPDX-License-Identifier: Apache-2.0
import { availableParallelism } from "node:os";
import type * as Contracts from "@belljar/contracts";
import * as PersonaCatalog from "./persona-catalog.ts";

export interface ProxyGeoHint {
  readonly geo?: string;
  readonly timeZone?: string;
  readonly locale?: string;
}

export function normalizeGeoCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/_/g, "-");
  if (!cleaned) return undefined;
  if (PersonaCatalog.GEO_PROFILES[cleaned]) return PersonaCatalog.GEO_PROFILES[cleaned].code;
  const countryOnly = cleaned.split("-")[0] ?? "";
  if (countryOnly && PersonaCatalog.GEO_PROFILES[countryOnly])
    return PersonaCatalog.GEO_PROFILES[countryOnly].code;
  return undefined;
}

/**
 * Infers geographic exit hints from an `UpstreamProxyConfig` without logging or exposing credentials.
 * Priority: explicit `geo`/`timeZone`/`locale` fields -> redacted `label` tokens -> common proxy
 * username conventions (`-country-de`, `-cc-gb`, `_country-us_ny`, etc.).
 */
export function inferGeoFromUpstreamProxy(proxy?: Contracts.UpstreamProxyConfig): ProxyGeoHint {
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
    const geoTokens = [
      ...new Set(tokens.filter((token) => token.length === 2 && PersonaCatalog.GEO_PROFILES[token])),
    ];
    const [onlyGeo] = geoTokens;
    if (geoTokens.length === 1 && onlyGeo && PersonaCatalog.GEO_PROFILES[onlyGeo]) {
      return { geo: PersonaCatalog.GEO_PROFILES[onlyGeo].code };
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

function hostOsToPlatformId(hostPlatform: NodeJS.Platform): Contracts.PersonaPlatformId {
  if (hostPlatform === "darwin") return "macos";
  if (hostPlatform === "win32") return "windows";
  return "linux";
}

function hostOsDefaultPreset(hostPlatform: NodeJS.Platform): Contracts.PersonaPresetName {
  if (hostPlatform === "darwin") return "macos-desktop";
  if (hostPlatform === "win32") return "windows-desktop";
  return "linux-desktop";
}

function variantsForPreset(
  preset: Contracts.PersonaPresetName,
  hostPlatform: NodeJS.Platform,
): readonly PersonaCatalog.HardwareVariant[] {
  const effective = preset === "auto" || preset === "desktop" ? hostOsDefaultPreset(hostPlatform) : preset;
  switch (effective) {
    case "macos-desktop":
      return PersonaCatalog.MACOS_VARIANTS;
    case "windows-desktop":
      return PersonaCatalog.WINDOWS_VARIANTS;
    case "linux-desktop":
      return PersonaCatalog.LINUX_VARIANTS;
    case "mobile":
    case "android-mobile":
      return PersonaCatalog.ANDROID_VARIANTS;
    default:
      return PersonaCatalog.MACOS_VARIANTS;
  }
}

export interface ResolvePersonaContext {
  hostPlatform?: NodeJS.Platform;
  hostArch?: string;
  hostCores?: number;
  hostTimeZone?: string;
  mode?: Contracts.RenderMode;
  upstreamProxy?: Contracts.UpstreamProxyConfig;
  /** Custom/patched Chromium engine slot supplies native cross-OS WebGL/font/WorkerNavigator coherence. */
  nativeCrossOsPersona?: boolean;
}

/**
 * Resolves a coherent desktop or mobile persona tying together OS/UA-CH, screen + workArea + DPR,
 * window position, hardwareConcurrency, locale, Accept-Language, and timezone without JS prototype hacks.
 */
export function resolvePersona(
  input: Contracts.PersonaPresetName | Contracts.PersonaOptions = "auto",
  context: ResolvePersonaContext = {},
): Contracts.ResolvedPersona {
  const opts: Contracts.PersonaOptions = typeof input === "string" ? { preset: input } : input;
  const hostPlatform = context.hostPlatform ?? process.platform;
  const hostArch = context.hostArch ?? process.arch;
  const hostCores = Math.max(1, context.hostCores ?? availableParallelism());
  const hostTz = context.hostTimeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const requestedPreset: Contracts.PersonaPresetName = opts.preset ?? "auto";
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
    PersonaCatalog.TIMEZONE_TO_GEO[opts.timeZone ?? proxyHint.timeZone ?? hostTz] ??
    "US";
  const geoSpec = PersonaCatalog.GEO_PROFILES[resolvedGeoCode] ?? PersonaCatalog.GEO_PROFILES.US;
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
  const platformSpec: Contracts.PersonaPlatformSpec =
    hostOsMatched && !base.platform.mobile
      ? {
          ...base.platform,
          architecture: hostArch === "arm64" ? "arm" : "x86",
        }
      : { ...base.platform };

  const clampedDefaultCores = Math.max(2, Math.min(base.hardwareConcurrency, Math.max(4, hostCores)));
  const hardwareConcurrency = opts.hardwareConcurrency ?? clampedDefaultCores;

  const screen: Contracts.ScreenSpec = opts.screen ? { ...opts.screen } : { ...base.screen };
  const viewport: Contracts.ViewportSpec = opts.viewport ? { ...opts.viewport } : { ...base.viewport };
  const windowPosition: Contracts.WindowPositionSpec | undefined = opts.windowPosition
    ? { ...opts.windowPosition }
    : base.windowPosition
      ? { ...base.windowPosition }
      : undefined;

  const nativeCrossOs = context.nativeCrossOsPersona === true;
  const warnings: string[] = [];
  if (!hostOsMatched && !nativeCrossOs) {
    warnings.push(
      `Cross-OS persona (${platformSpec.os}) running on ${hostOs} host: WebGL renderer, OS font corpus, and WorkerNavigator.platform come from the underlying browser engine unless a C++-patched Chromium is supplied via BELLJAR_CHROME_PATH.`,
    );
  }
  warnings.push(
    "Stock Chromium exposes no native CDP override for navigator.deviceMemory; Belljar keeps navigator descriptors untouched rather than injecting main-world prototype overrides.",
  );

  const coherence: Contracts.PersonaCoherenceReport = {
    hostOsMatched,
    expectedGpuClass: base.expectedGpuClass,
    expectedDeviceMemoryGb: base.expectedDeviceMemoryGb,
    workerPlatformCoherent: hostOsMatched || nativeCrossOs,
    warnings,
  };

  const renderProfile: Contracts.RenderProfile = {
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

/**
 * Resolves a persona and overlays any caller-supplied `RenderProfile` overrides on top,
 * keeping `resolvedPersona.renderProfile` and `renderProfile` in sync.
 */
export function resolveMergedPersona(
  input: Contracts.PersonaPresetName | Contracts.PersonaOptions,
  explicitRenderProfile: Contracts.RenderProfile | undefined,
  context: ResolvePersonaContext = {},
): { persona: Contracts.ResolvedPersona; renderProfile: Contracts.RenderProfile } {
  const resolved = resolvePersona(input, context);
  const renderProfile = explicitRenderProfile
    ? { ...resolved.renderProfile, ...explicitRenderProfile }
    : resolved.renderProfile;
  const persona = renderProfile === resolved.renderProfile ? resolved : { ...resolved, renderProfile };
  return { persona, renderProfile };
}
