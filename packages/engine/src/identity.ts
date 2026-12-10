import { execFileSync } from "node:child_process";
import type { RenderProfile } from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";

export interface BrandVersion {
  brand: string;
  version: string;
}

export interface CoherentIdentity {
  browserVersion: string;
  majorVersion: number;
  userAgent: string;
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

function stripHeadlessFromUserAgent(rawUserAgent: string): string {
  return rawUserAgent.replace(/HeadlessChrome\//g, "Chrome/");
}

export interface IdentityPlatformOverride {
  platform: string;
  platformVersion: string;
  architecture: string;
}

export function buildCoherentIdentity(
  browserVersion: string,
  rawUserAgent: string,
  profile: RenderProfile,
  platformOverride?: IdentityPlatformOverride,
): CoherentIdentity {
  const majorVersion = Number.parseInt(browserVersion.split(".")[0] ?? "0", 10) || 140;
  const platform = platformOverride?.platform ?? detectHostPlatformName();
  const platformVersion = platformOverride?.platformVersion ?? detectHostPlatformVersion();
  const architecture = platformOverride?.architecture ?? detectHostArch();
  const locale = profile.locale ?? "en-US";
  const acceptLanguage = profile.acceptLanguage ?? buildDefaultAcceptLanguage(locale);
  const timeZone = profile.timeZone ?? detectHostTimeZone();

  return {
    browserVersion,
    majorVersion,
    userAgent: stripHeadlessFromUserAgent(rawUserAgent),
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
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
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
  const defaultAcceptLang = buildDefaultAcceptLanguage(profile.locale ?? "en-US");
  const needsAcceptLangOverride =
    Boolean(profile.acceptLanguage) && profile.acceptLanguage !== defaultAcceptLang;

  const uaParams: Record<string, unknown> = {
    userAgent: identity.userAgent,
    userAgentMetadata: identity.userAgentMetadata,
  };
  if (needsAcceptLangOverride) {
    uaParams.acceptLanguage = toCdpAcceptLanguageList(identity.acceptLanguage);
  }
  return uaParams;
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

  if (profile.viewport?.deviceScaleFactor !== undefined) {
    tasks.push(
      cdp.send(
        "Emulation.setDeviceMetricsOverride",
        {
          width: profile.viewport.width,
          height: profile.viewport.height,
          deviceScaleFactor: profile.viewport.deviceScaleFactor,
          mobile: false,
          screenWidth: Math.max(1440, profile.viewport.width),
          screenHeight: Math.max(900, profile.viewport.height),
        },
        sessionId,
      ),
    );
  }

  await Promise.all(tasks);
}

const WORKER_TARGET_TYPES = new Set(["service_worker", "shared_worker", "worker"]);

export async function installWorkerIdentityAutoAttach(
  cdp: QuietCdpClient,
  pageSessionId: string,
  identity: CoherentIdentity,
  profile: RenderProfile,
): Promise<() => void> {
  const hostTz = detectHostTimeZone();
  const uaParams = buildUserAgentOverrideParams(identity, profile);
  const needsTz = identity.timeZone !== hostTz;

  const off = cdp.on("Target.attachedToTarget", (params) => {
    const targetInfo = params.targetInfo as { type?: string } | undefined;
    const childSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!childSessionId || !targetInfo?.type || !WORKER_TARGET_TYPES.has(targetInfo.type)) {
      return;
    }
    void cdp.send("Emulation.setUserAgentOverride", uaParams, childSessionId).catch(() => {});
    if (needsTz) {
      void cdp
        .send("Emulation.setTimezoneOverride", { timezoneId: identity.timeZone }, childSessionId)
        .catch(() => {});
    }
  });

  try {
    await cdp.send(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [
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
