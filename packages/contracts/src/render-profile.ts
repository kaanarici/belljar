import type { UpstreamProxyConfig } from "./egress-policy.ts";

export type RenderMode = "headless-new" | "headed" | "xvfb";

export type ChromeGraphicsMode = "default" | "lavapipe";

export type ChromeDisplayMode = "headless" | "xvfb";

export interface ViewportSpec {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

export interface ScreenSpec {
  width: number;
  height: number;
  workAreaLeft?: number;
  workAreaTop?: number;
  workAreaRight?: number;
  workAreaBottom?: number;
  colorDepth?: number;
}

export interface WindowPositionSpec {
  x: number;
  y: number;
}

export type PersonaPlatformId = "macos" | "windows" | "linux" | "android";

export const PERSONA_PRESET_NAMES = [
  "auto",
  "desktop",
  "macos-desktop",
  "windows-desktop",
  "linux-desktop",
  "mobile",
  "android-mobile",
] as const;

export type PersonaPresetName = (typeof PERSONA_PRESET_NAMES)[number];

export interface HumanizeOptions {
  /** Speed multiplier (1.0 = normal human pace, >1 faster, <1 slower; clamped to 0.25..4). Default: 1.0. */
  speed?: number;
  /** Optional deterministic PRNG seed for reproducible movement/cadence streams. */
  seed?: number;
  /** Curved mouse paths (Bezier + Fitts velocity + micro-jitter) and hover/click hold timing. Default: true. */
  pointer?: boolean;
  /** Variable keystroke hold and inter-key cadence with Shift overlap. Default: true. */
  keyboard?: boolean;
  /** Momentum-based wheel scroll steps. Default: true. */
  scroll?: boolean;
}

export interface StealthOptions {
  /** Coherent persona preset or detailed options (defaults to `"auto"`, host-matched and proxy-geo-matched). */
  persona?: PersonaPresetName | PersonaOptions;
  /** Realistic human pointer, wheel, and keyboard physics (defaults to `true` when `stealth` is enabled). */
  humanize?: boolean | HumanizeOptions;
}

/** Canonical session-level stealth option shape shared across SDK, daemon HTTP, CLI, MCP, and Firecracker. */
export interface SessionStealthOptions {
  persona?: PersonaPresetName | PersonaOptions;
  stealth?: boolean | StealthOptions;
  humanize?: boolean | HumanizeOptions;
}

/** Collapses `{ persona, stealth, humanize }` into effective `{ persona, humanize }` with explicit fields winning. */
export function normalizeSessionStealth(input: SessionStealthOptions): {
  persona?: PersonaPresetName | PersonaOptions;
  humanize?: boolean | HumanizeOptions;
} {
  const persona: PersonaPresetName | PersonaOptions | undefined =
    input.persona !== undefined
      ? input.persona
      : typeof input.stealth === "object" && input.stealth !== null
        ? (input.stealth.persona ?? "auto")
        : input.stealth === true
          ? "auto"
          : undefined;

  const humanize: boolean | HumanizeOptions | undefined =
    input.humanize !== undefined
      ? input.humanize
      : typeof input.stealth === "object" && input.stealth !== null
        ? (input.stealth.humanize ?? true)
        : input.stealth === true
          ? true
          : undefined;

  return {
    ...(persona !== undefined ? { persona } : {}),
    ...(humanize !== undefined ? { humanize } : {}),
  };
}

export interface PersonaContext {
  mode?: RenderMode;
  hostPlatform?: NodeJS.Platform;
  hostArch?: string;
  upstreamProxy?: UpstreamProxyConfig;
  /** True when a custom/patched Chromium engine slot provides native cross-OS WebGL/font/Worker coherence. */
  nativeCrossOsPersona?: boolean;
}

/** Engine persona resolvers, injected so contracts keeps zero workspace dependencies. */
export interface PersonaResolvers {
  resolveUpstreamProxyWithGeo(proxy?: UpstreamProxyConfig): Promise<UpstreamProxyConfig | undefined>;
  resolveMergedPersona(
    input: PersonaPresetName | PersonaOptions,
    explicitRenderProfile: RenderProfile | undefined,
    context: PersonaContext,
  ): { persona: ResolvedPersona; renderProfile: RenderProfile };
}

/** Probes proxy geo (when opted in) and overlays an explicit render profile on the resolved persona. */
export async function mergeSessionPersona(
  input: PersonaPresetName | PersonaOptions | undefined,
  explicitRenderProfile: RenderProfile | undefined,
  { upstreamProxy, ...context }: PersonaContext,
  resolvers: PersonaResolvers,
): Promise<{ persona: ResolvedPersona; renderProfile: RenderProfile } | undefined> {
  if (input === undefined) return undefined;
  const proxy = await resolvers.resolveUpstreamProxyWithGeo(upstreamProxy);
  return resolvers.resolveMergedPersona(input, explicitRenderProfile, {
    ...context,
    ...(proxy ? { upstreamProxy: proxy } : {}),
  });
}

export interface PersonaPlatformSpec {
  os: PersonaPlatformId;
  navigatorPlatform: string;
  uaPlatform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  mobile: boolean;
  /** Optional UA template where `{major}` is replaced with the Chrome major version. */
  userAgentTemplate?: string;
}

export interface PersonaOptions {
  /** Named preset: "auto"/"desktop" (matches host OS), "macos-desktop", "windows-desktop", "linux-desktop", "mobile"/"android-mobile". */
  preset?: PersonaPresetName;
  /** ISO country or regional geo code (e.g. "US", "US-NY", "GB", "DE", "JP"). Auto-inferred from upstreamProxy when omitted. */
  geo?: string;
  /** Deterministic seed for sticky geometry/hardware variant selection across sessions. */
  seed?: string | number;
  viewport?: ViewportSpec;
  screen?: ScreenSpec;
  windowPosition?: WindowPositionSpec;
  locale?: string;
  acceptLanguage?: string;
  timeZone?: string;
  hardwareConcurrency?: number;
  colorScheme?: "light" | "dark";
}

export interface PersonaCoherenceReport {
  /** True when the persona OS matches the host OS running Chrome. */
  readonly hostOsMatched: boolean;
  /** Expected WebGL renderer family for this persona (advisory; native GPU comes from the host or patched engine). */
  readonly expectedGpuClass: string;
  /** Expected deviceMemory tier in GiB (advisory; stock Chromium exposes no native CDP deviceMemory override). */
  readonly expectedDeviceMemoryGb: number;
  /** True when stock Chromium WorkerNavigator.platform matches the persona OS. */
  readonly workerPlatformCoherent: boolean;
  /** Honest warnings when a cross-OS persona is requested on stock Chromium without C++ engine patches. */
  readonly warnings: readonly string[];
}

export interface ResolvedPersona {
  readonly id: string;
  readonly preset: PersonaPresetName;
  readonly geo: string;
  readonly renderProfile: RenderProfile;
  readonly coherence: PersonaCoherenceReport;
}

export interface RenderProfile {
  mode: RenderMode;
  viewport?: ViewportSpec;
  screen?: ScreenSpec;
  windowPosition?: WindowPositionSpec;
  locale?: string;
  acceptLanguage?: string;
  timeZone?: string;
  /** Native CDP Emulation.setHardwareConcurrencyOverride value (1..128). */
  hardwareConcurrency?: number;
  /** Enables mobile device metrics, touch emulation, and mobile UA-CH metadata. */
  mobile?: boolean;
  /** Native navigator.maxTouchPoints via Emulation.setTouchEmulationEnabled. */
  maxTouchPoints?: number;
  /** Optional OS/platform identity applied natively via --user-agent and CDP Emulation.setUserAgentOverride. */
  platform?: PersonaPlatformSpec;
  /** Optional CSS prefers-color-scheme emulation. */
  colorScheme?: "light" | "dark";
  /**
   * Chrome's built-in PDF viewer (default `true`); `false` downloads `application/pdf` navigations instead.
   * Pages then see `navigator.pdfViewerEnabled === false` and empty `navigator.plugins`, unlike stock Chrome.
   */
  enablePdfViewer?: boolean;
}
