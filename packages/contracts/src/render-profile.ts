// SPDX-License-Identifier: Apache-2.0
import {
  bool,
  type Check,
  type DecodeResult,
  decode,
  either,
  int,
  map,
  num,
  object,
  oneOf,
  text,
} from "./shape.ts";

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

/** The session's effective persona and humanize settings; explicit fields win over `stealth`. */
export function normalizeSessionStealth({
  persona,
  stealth,
  humanize,
}: SessionStealthOptions): Pick<SessionStealthOptions, "persona" | "humanize"> {
  const options = stealth === true ? {} : stealth || undefined;
  return {
    persona: persona ?? (options && (options.persona ?? "auto")),
    humanize: humanize ?? (options && (options.humanize ?? true)),
  };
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

export interface ResolvedPersona {
  readonly id: string;
  readonly preset: PersonaPresetName;
  readonly geo: string;
  readonly renderProfile: RenderProfile;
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

const FINITE = num(-Number.MAX_VALUE, Number.MAX_VALUE);
const ascii = (max: number, min = 1) => text(max, /^[\x20-\x7e]*$/, min);
const size = { width: int(100, 7680), height: int(100, 4320) };
const inset = int(0, 1000);

function isTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

const displayFields = {
  viewport: object<ViewportSpec>(
    { ...size, deviceScaleFactor: num(Number.MIN_VALUE, 4) },
    { name: "viewport", required: ["width", "height"] },
  ),
  screen: object<ScreenSpec>(
    {
      ...size,
      workAreaLeft: inset,
      workAreaTop: inset,
      workAreaRight: inset,
      workAreaBottom: inset,
      colorDepth: int(8, 48),
    },
    { name: "screen", required: ["width", "height"] },
  ),
  windowPosition: object<WindowPositionSpec>(
    { x: int(0, 7680), y: int(0, 4320) },
    { name: "windowPosition", required: ["x", "y"] },
  ),
  locale: text(128, /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/),
  acceptLanguage: ascii(128),
  timeZone: map(text(128, /^\S+$/), (zone) => (isTimeZone(zone) ? zone : undefined)),
  hardwareConcurrency: int(1, 128),
  colorScheme: oneOf("light", "dark"),
};

const platform = object<PersonaPlatformSpec>(
  {
    os: oneOf("macos", "windows", "linux", "android"),
    navigatorPlatform: ascii(64, 0),
    uaPlatform: ascii(64, 0),
    platformVersion: ascii(64, 0),
    architecture: ascii(32, 0),
    bitness: ascii(16, 0),
    model: ascii(64, 0),
    mobile: bool,
    userAgentTemplate: ascii(320),
  },
  {
    name: "platform",
    required: [
      "os",
      "navigatorPlatform",
      "uaPlatform",
      "platformVersion",
      "architecture",
      "bitness",
      "model",
      "mobile",
    ],
  },
);

export const renderProfile: Check<RenderProfile> = object<RenderProfile>(
  {
    ...displayFields,
    mode: oneOf("headless-new", "headed", "xvfb"),
    mobile: bool,
    maxTouchPoints: int(0, 20),
    platform,
    enablePdfViewer: bool,
  },
  { required: ["mode"] },
);

const personaOptions = object<PersonaOptions>(
  {
    ...displayFields,
    preset: oneOf(...PERSONA_PRESET_NAMES),
    geo: map(text(32), (geo) => geo.trim() || undefined),
    seed: either(text(128), FINITE),
  },
  { name: "persona" },
);
export const persona = either(oneOf(...PERSONA_PRESET_NAMES), personaOptions);

export const humanize = either(
  bool,
  object<HumanizeOptions>(
    { speed: num(0.25, 4), seed: FINITE, pointer: bool, keyboard: bool, scroll: bool },
    { name: "humanize" },
  ),
);

export const stealth = either(bool, object<StealthOptions>({ persona, humanize }, { name: "stealth" }));

export const decodePersonaInput = (raw: unknown): DecodeResult<PersonaPresetName | PersonaOptions> =>
  decode(persona, raw, "invalid_persona");
export const decodeHumanizeInput = (raw: unknown): DecodeResult<boolean | HumanizeOptions> =>
  decode(humanize, raw, "invalid_humanize");
export const decodeStealthInput = (raw: unknown): DecodeResult<boolean | StealthOptions> =>
  decode(stealth, raw, "invalid_stealth");
