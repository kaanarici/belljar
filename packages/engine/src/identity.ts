import { execFileSync } from "node:child_process";
import type { RenderProfile } from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";
import { buildPersonaUserAgent } from "./chrome-identity-args.ts";

export interface BrandVersion {
  brand: string;
  version: string;
}

export interface CoherentIdentity {
  browserVersion: string;
  majorVersion: number;
  userAgent: string;
  /** Optional native navigator.platform override (only set when profile specifies platform). */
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
const GREASE_CHARS = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"] as const;
const GREASE_VERSIONS = ["8", "99", "24"] as const;
const BRAND_ORDERS: ReadonlyArray<readonly [number, number, number]> = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

export function generateChromeBrandList(majorVersion: number, fullVersion?: string): BrandVersion[] {
  const c1 = GREASE_CHARS[majorVersion % GREASE_CHARS.length] ?? " ";
  const c2 = GREASE_CHARS[(majorVersion + 1) % GREASE_CHARS.length] ?? "(";
  const greaseBrand = `Not${c1}A${c2}Brand`;
  const greaseMajor = GREASE_VERSIONS[majorVersion % GREASE_VERSIONS.length] ?? "8";
  const greaseVer = fullVersion ? `${greaseMajor}.0.0.0` : greaseMajor;
  const chromeVer = fullVersion ?? String(majorVersion);

  const base: readonly [BrandVersion, BrandVersion, BrandVersion] = [
    { brand: greaseBrand, version: greaseVer },
    { brand: "Chromium", version: chromeVer },
    { brand: "Google Chrome", version: chromeVer },
  ];

  const order = BRAND_ORDERS[majorVersion % BRAND_ORDERS.length] ?? [0, 1, 2];
  const out = new Array<BrandVersion>(3);
  out[order[0]] = base[0];
  out[order[1]] = base[1];
  out[order[2]] = base[2];
  return out;
}

let cachedHostPlatformVersion: string | undefined;

function detectHostPlatformVersion(): string {
  if (cachedHostPlatformVersion !== undefined) return cachedHostPlatformVersion;

  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2_000 }).trim();
      const parts = raw.split(".").filter(Boolean);
      while (parts.length < 3) parts.push("0");
      cachedHostPlatformVersion = parts.slice(0, 3).join(".");
      return cachedHostPlatformVersion;
    } catch {
      cachedHostPlatformVersion = "15.0.0";
      return cachedHostPlatformVersion;
    }
  }
  if (process.platform === "win32") {
    cachedHostPlatformVersion = "15.0.0";
    return cachedHostPlatformVersion;
  }
  cachedHostPlatformVersion = "";
  return cachedHostPlatformVersion;
}

function detectHostPlatformName(): string {
  if (process.platform === "darwin") return "macOS";
  if (process.platform === "win32") return "Windows";
  return "Linux";
}

function detectHostArch(): string {
  return process.arch === "arm64" ? "arm" : "x86";
}

export function detectHostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function detectHostLocale(): string {
  return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
}

function normalizeLocaleTag(locale: string): string {
  return locale.trim().replace(/_/g, "-").toLowerCase();
}

export function extractFullBrowserVersion(rawVersion: string): string {
  const match = rawVersion.match(/(\d+\.\d+\.\d+\.\d+)/);
  return match?.[1] ?? rawVersion.replace(/^[A-Za-z0-9._-]+\//, "");
}

function stripHeadlessFromUserAgent(rawUserAgent: string): string {
  return rawUserAgent.replace(/HeadlessChrome\//g, "Chrome/").replace(/HeadlessChromium\//g, "Chrome/");
}

export interface IdentityPlatformOverride {
  platform: string;
  platformVersion: string;
  architecture: string;
}

export function buildCoherentIdentity(
  rawBrowserVersion: string,
  rawUserAgent: string,
  profile: RenderProfile,
  platformOverride?: IdentityPlatformOverride,
): CoherentIdentity {
  const browserVersion = extractFullBrowserVersion(rawBrowserVersion);
  const majorVersion = Number.parseInt(browserVersion.split(".")[0] ?? "0", 10) || 140;
  const profilePlatform = profile.platform;
  const hostPlatformName = detectHostPlatformName();
  const hostMatchesProfile =
    profilePlatform !== undefined &&
    ((profilePlatform.os === "macos" && process.platform === "darwin") ||
      (profilePlatform.os === "windows" && process.platform === "win32") ||
      (profilePlatform.os === "linux" && process.platform === "linux"));

  const platform = profilePlatform?.uaPlatform ?? platformOverride?.platform ?? hostPlatformName;
  const platformVersion = profilePlatform
    ? hostMatchesProfile
      ? detectHostPlatformVersion()
      : profilePlatform.platformVersion
    : (platformOverride?.platformVersion ?? detectHostPlatformVersion());
  const architecture = profilePlatform
    ? profilePlatform.architecture
    : (platformOverride?.architecture ?? detectHostArch());
  const bitness = profilePlatform ? profilePlatform.bitness : "64";
  const model = profilePlatform ? profilePlatform.model : "";
  const mobile = Boolean(profile.mobile ?? profilePlatform?.mobile ?? false);

  const locale = profile.locale ?? "en-US";
  const acceptLanguage = profile.acceptLanguage ?? buildDefaultAcceptLanguage(locale);
  const timeZone = profile.timeZone ?? detectHostTimeZone();
  const userAgent =
    profilePlatform || profile.mobile
      ? buildPersonaUserAgent(majorVersion, profile)
      : stripHeadlessFromUserAgent(rawUserAgent);

  return {
    browserVersion,
    majorVersion,
    userAgent,
    ...(profilePlatform ? { navigatorPlatform: profilePlatform.navigatorPlatform } : {}),
    acceptLanguage,
    locale,
    timeZone,
    userAgentMetadata: {
      brands: generateChromeBrandList(majorVersion),
      fullVersionList: generateChromeBrandList(majorVersion, browserVersion),
      fullVersion: browserVersion,
      platform,
      platformVersion,
      architecture,
      model,
      mobile,
      bitness,
      wow64: false,
      formFactors: mobile ? ["Mobile"] : ["Desktop"],
    },
  };
}

function buildDefaultAcceptLanguage(locale: string): string {
  const base = locale.split("-")[0]?.toLowerCase() ?? "en";
  if (locale.toLowerCase() === base) return locale;
  return `${locale},${base};q=0.9`;
}

// Chrome's Emulation.setUserAgentOverride expects a comma-separated list of language tags
// (without q-weights) and generates the HTTP Accept-Language q-weights automatically.
function toCdpAcceptLanguageList(acceptLanguage: string): string {
  return acceptLanguage
    .split(",")
    .map((part) => part.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join(",");
}

function buildUserAgentOverrideParams(
  identity: CoherentIdentity,
  profile: RenderProfile,
): Record<string, unknown> {
  const hostLocale = detectHostLocale();
  const defaultAcceptLang = buildDefaultAcceptLanguage(profile.locale ?? "en-US");
  const localeDiffersFromHost =
    Boolean(profile.locale) && normalizeLocaleTag(profile.locale ?? "") !== normalizeLocaleTag(hostLocale);
  const needsAcceptLangOverride =
    localeDiffersFromHost ||
    (Boolean(profile.acceptLanguage) && profile.acceptLanguage !== defaultAcceptLang);

  const uaParams: Record<string, unknown> = {
    userAgent: identity.userAgent,
    userAgentMetadata: identity.userAgentMetadata,
  };
  if (identity.navigatorPlatform) {
    uaParams.platform = identity.navigatorPlatform;
  }
  if (needsAcceptLangOverride) {
    uaParams.acceptLanguage = toCdpAcceptLanguageList(identity.acceptLanguage);
  }
  return uaParams;
}

function needsLocaleOverride(identity: CoherentIdentity, profile: RenderProfile): boolean {
  if (!profile.locale && !profile.platform) return false;
  return normalizeLocaleTag(identity.locale) !== normalizeLocaleTag(detectHostLocale());
}

function clampHardwareConcurrency(value: number): number {
  return Math.max(1, Math.min(128, Math.round(value)));
}

function touchEmulationParams(profile: RenderProfile): { enabled: true; maxTouchPoints: number } | null {
  const isMobile = Boolean(profile.mobile ?? profile.platform?.mobile);
  const touchPoints = profile.maxTouchPoints ?? (isMobile ? 5 : 0);
  if (!isMobile && touchPoints <= 0) return null;
  return { enabled: true, maxTouchPoints: Math.max(1, touchPoints) };
}

export async function applyCoherentIdentity(
  cdp: QuietCdpClient,
  sessionId: string,
  identity: CoherentIdentity,
  profile: RenderProfile,
): Promise<void> {
  const hostTz = detectHostTimeZone();
  const uaParams = buildUserAgentOverrideParams(identity, profile);

  const tasks: Promise<unknown>[] = [
    cdp.send("Emulation.setUserAgentOverride", uaParams, sessionId),
    cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId),
  ];

  if (identity.timeZone !== hostTz) {
    tasks.push(cdp.send("Emulation.setTimezoneOverride", { timezoneId: identity.timeZone }, sessionId));
  }

  if (needsLocaleOverride(identity, profile)) {
    tasks.push(
      cdp.send("Emulation.setLocaleOverride", { locale: identity.locale }, sessionId).catch(() => {}),
    );
  }

  if (profile.hardwareConcurrency !== undefined) {
    tasks.push(
      cdp.send(
        "Emulation.setHardwareConcurrencyOverride",
        { hardwareConcurrency: clampHardwareConcurrency(profile.hardwareConcurrency) },
        sessionId,
      ),
    );
  }

  if (profile.colorScheme) {
    tasks.push(
      cdp.send(
        "Emulation.setEmulatedMedia",
        { features: [{ name: "prefers-color-scheme", value: profile.colorScheme }] },
        sessionId,
      ),
    );
  }

  const isMobile = Boolean(profile.mobile ?? profile.platform?.mobile);
  const touchParams = touchEmulationParams(profile);
  if (touchParams) {
    tasks.push(cdp.send("Emulation.setTouchEmulationEnabled", touchParams, sessionId));
  }

  // On headless-new desktop, --screen-info sets screen, workArea, and DPR natively without collapsing
  // outerHeight === innerHeight or clearing screen.availTop/availHeight. Only call setDeviceMetricsOverride
  // for mobile emulation or non-headless desktop modes with non-1 DPR.
  const dpr = profile.viewport?.deviceScaleFactor;
  if (isMobile && profile.viewport) {
    const screenWidth = profile.screen?.width ?? profile.viewport.width;
    const screenHeight = profile.screen?.height ?? profile.viewport.height;
    tasks.push(
      cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: profile.viewport.width,
          height: profile.viewport.height,
          deviceScaleFactor: dpr ?? 2,
          mobile: true,
          screenWidth,
          screenHeight,
          screenOrientation: {
            type: screenHeight >= screenWidth ? "portraitPrimary" : "landscapePrimary",
            angle: 0,
          },
        },
        sessionId,
      ),
    );
  } else if (!isMobile && profile.mode !== "headless-new" && dpr !== undefined && dpr !== 1) {
    const width = profile.viewport?.width ?? 1280;
    const height = profile.viewport?.height ?? 720;
    tasks.push(
      cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width,
          height,
          deviceScaleFactor: dpr,
          mobile: false,
          screenWidth: profile.screen?.width ?? Math.max(1440, width),
          screenHeight: profile.screen?.height ?? Math.max(900, height),
        },
        sessionId,
      ),
    );
  }

  await Promise.all(tasks);
}

const CHILD_IDENTITY_TARGET_TYPES = new Set(["iframe", "service_worker", "shared_worker", "worker"]);
const appliedChildIdentitySessions = new WeakMap<QuietCdpClient, Set<string>>();

function claimChildIdentitySession(cdp: QuietCdpClient, childSessionId: string): boolean {
  let seen = appliedChildIdentitySessions.get(cdp);
  if (!seen) {
    seen = new Set<string>();
    appliedChildIdentitySessions.set(cdp, seen);
    cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId === "string") {
        seen?.delete(params.sessionId);
      }
    });
  }
  if (seen.has(childSessionId)) return false;
  if (seen.size >= 512) seen.clear();
  seen.add(childSessionId);
  return true;
}

/**
 * Pipelines native CDP identity overrides onto a newly attached worker or cross-origin iframe session.
 * Intentionally fire-and-forget on the ordered CDP pipe so callers can follow immediately with
 * `Runtime.runIfWaitingForDebugger` (service workers deadlock if awaiting Emulation replies while paused).
 * Idempotent per `(cdp, childSessionId)` so page and control listeners never double-send overrides.
 */
export function applyChildTargetIdentity(
  cdp: QuietCdpClient,
  childSessionId: string,
  targetType: string,
  identity: CoherentIdentity,
  profile: RenderProfile,
): void {
  if (!CHILD_IDENTITY_TARGET_TYPES.has(targetType)) return;
  if (!claimChildIdentitySession(cdp, childSessionId)) return;
  const hostTz = detectHostTimeZone();
  const uaParams = buildUserAgentOverrideParams(identity, profile);

  void cdp.send("Emulation.setUserAgentOverride", uaParams, childSessionId).catch(() => {});
  if (identity.timeZone !== hostTz) {
    void cdp
      .send("Emulation.setTimezoneOverride", { timezoneId: identity.timeZone }, childSessionId)
      .catch(() => {});
  }
  if (needsLocaleOverride(identity, profile)) {
    void cdp.send("Emulation.setLocaleOverride", { locale: identity.locale }, childSessionId).catch(() => {});
  }
  if (profile.hardwareConcurrency !== undefined) {
    void cdp
      .send(
        "Emulation.setHardwareConcurrencyOverride",
        { hardwareConcurrency: clampHardwareConcurrency(profile.hardwareConcurrency) },
        childSessionId,
      )
      .catch(() => {});
  }
  if (targetType === "iframe") {
    if (profile.colorScheme) {
      void cdp
        .send(
          "Emulation.setEmulatedMedia",
          { features: [{ name: "prefers-color-scheme", value: profile.colorScheme }] },
          childSessionId,
        )
        .catch(() => {});
    }
    const touchParams = touchEmulationParams(profile);
    if (touchParams) {
      void cdp.send("Emulation.setTouchEmulationEnabled", touchParams, childSessionId).catch(() => {});
    }
  }
}

export async function installWorkerIdentityAutoAttach(
  cdp: QuietCdpClient,
  pageSessionId: string,
  identity: CoherentIdentity,
  profile: RenderProfile,
): Promise<() => void> {
  const off = cdp.on("Target.attachedToTarget", (params) => {
    const targetInfo = params.targetInfo as { type?: string } | undefined;
    const childSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!childSessionId || !targetInfo?.type || !CHILD_IDENTITY_TARGET_TYPES.has(targetInfo.type)) {
      return;
    }
    applyChildTargetIdentity(cdp, childSessionId, targetInfo.type, identity, profile);
  });

  try {
    await cdp.send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [
          { type: "iframe", exclude: false },
          { type: "service_worker", exclude: false },
          { type: "shared_worker", exclude: false },
          { type: "worker", exclude: false },
        ],
      },
      pageSessionId,
    );
  } catch {
    await cdp
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        pageSessionId,
      )
      .catch(() => {});
  }

  return off;
}
