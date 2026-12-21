// SPDX-License-Identifier: Apache-2.0
// Sticky encrypted-profile fingerprints and custom/patched Chromium engine slot descriptors.
import {
  type HumanizeOptions,
  PERSONA_PRESET_NAMES,
  type PersonaOptions,
  type PersonaPlatformId,
  type PersonaPlatformSpec,
  type PersonaPresetName,
  type RenderMode,
  type RenderProfile,
  type ResolvedPersona,
} from "./render-profile.ts";

export const ENGINE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_MODES = new Set<string>(["headless-new", "headed", "xvfb"]);
const VALID_OS = new Set<string>(["macos", "windows", "linux", "android"]);
const VALID_PRESETS = new Set<string>(PERSONA_PRESET_NAMES);
const POLLUTING = new Set(["__proto__", "constructor", "prototype"]);

export function isValidEngineLabel(value: unknown): value is string {
  return typeof value === "string" && ENGINE_LABEL_RE.test(value);
}

/** Operator configuration for launching either stock Chrome or a custom/patched Chromium binary. */
export interface EngineSlotConfig {
  /** Executable path (defaults to `BELLJAR_CHROME_PATH` / auto-detected stock Chrome). */
  readonly executablePath?: string;
  /** Optional SHA-256 digest pin (`sha256:<64 hex>`) verified before launching Chrome. */
  readonly expectedDigest?: string;
  /** Optional fleet routing label (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`), e.g. `patched-chromium-136`. */
  readonly label?: string;
  /** Additional safe Chrome switches (validated against `RESERVED_CHROME_SWITCHES`). */
  readonly extraArgs?: readonly string[];
  /** Declares C++-level capabilities provided by a patched Chromium build. */
  readonly capabilities?: {
    readonly nativeCrossOsPersona?: boolean;
  };
}

/** Advertised engine slot identity on `CapacityV1`, `LocalLeaseProvider`, and `belljar doctor`. */
export interface EngineSlotInfo {
  readonly kind: "stock_chrome" | "custom_chromium";
  readonly productName: string;
  readonly version: string;
  readonly major: number;
  readonly digest: string;
  readonly label?: string;
  readonly capabilities?: {
    readonly nativeCrossOsPersona?: boolean;
  };
}

/** Coherent persona + hardware/render fingerprint encrypted inside `ProfileBundleData`. */
export interface StickyProfileFingerprint {
  readonly version: 1;
  readonly personaId?: string;
  readonly preset?: PersonaPresetName;
  readonly geo?: string;
  readonly renderProfile: RenderProfile;
  readonly humanize?: boolean | HumanizeOptions;
  readonly engineMajor?: number;
  readonly capturedAtMs: number;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const safeStr = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string" || v.length === 0 || v.length > max) return undefined;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return undefined;
  }
  return v;
};
const intIn = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
const numIn = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

function hasPollutingKey(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => POLLUTING.has(k));
}

function validatePlatform(raw: unknown): PersonaPlatformSpec | undefined {
  if (!isObj(raw) || hasPollutingKey(raw)) return undefined;
  if (typeof raw.os !== "string" || !VALID_OS.has(raw.os)) return undefined;
  const navigatorPlatform = safeStr(raw.navigatorPlatform, 64);
  const uaPlatform = safeStr(raw.uaPlatform, 64);
  const platformVersion = safeStr(raw.platformVersion, 64);
  const architecture = safeStr(raw.architecture, 32);
  const bitness = safeStr(raw.bitness, 16);
  const model = typeof raw.model === "string" && raw.model.length <= 64 ? raw.model : undefined;
  if (
    !navigatorPlatform ||
    !uaPlatform ||
    !platformVersion ||
    !architecture ||
    !bitness ||
    model === undefined
  ) {
    return undefined;
  }
  if (typeof raw.mobile !== "boolean") return undefined;
  const tpl = raw.userAgentTemplate !== undefined ? safeStr(raw.userAgentTemplate, 512) : undefined;
  if (raw.userAgentTemplate !== undefined && !tpl) return undefined;
  return {
    os: raw.os as PersonaPlatformId,
    navigatorPlatform,
    uaPlatform,
    platformVersion,
    architecture,
    bitness,
    model,
    mobile: raw.mobile,
    ...(tpl ? { userAgentTemplate: tpl } : {}),
  };
}

function validateRenderProfile(raw: unknown): RenderProfile | null {
  if (!isObj(raw) || hasPollutingKey(raw)) return null;
  if (typeof raw.mode !== "string" || !VALID_MODES.has(raw.mode)) return null;
  const out: RenderProfile = { mode: raw.mode as RenderMode };
  if (raw.viewport !== undefined) {
    if (!isObj(raw.viewport) || hasPollutingKey(raw.viewport)) return null;
    const width = intIn(raw.viewport.width, 100, 10_000);
    const height = intIn(raw.viewport.height, 100, 10_000);
    if (!width || !height) return null;
    const dpr =
      raw.viewport.deviceScaleFactor !== undefined
        ? numIn(raw.viewport.deviceScaleFactor, 0.25, 8)
        : undefined;
    if (raw.viewport.deviceScaleFactor !== undefined && dpr === undefined) return null;
    out.viewport = { width, height, ...(dpr !== undefined ? { deviceScaleFactor: dpr } : {}) };
  }
  if (raw.screen !== undefined) {
    if (!isObj(raw.screen) || hasPollutingKey(raw.screen)) return null;
    const width = intIn(raw.screen.width, 100, 16_384);
    const height = intIn(raw.screen.height, 100, 16_384);
    if (!width || !height) return null;
    const colorDepth = raw.screen.colorDepth !== undefined ? intIn(raw.screen.colorDepth, 8, 48) : undefined;
    const workAreaTop =
      raw.screen.workAreaTop !== undefined ? intIn(raw.screen.workAreaTop, 0, height) : undefined;
    const workAreaBottom =
      raw.screen.workAreaBottom !== undefined ? intIn(raw.screen.workAreaBottom, 0, height) : undefined;
    const workAreaLeft =
      raw.screen.workAreaLeft !== undefined ? intIn(raw.screen.workAreaLeft, 0, width) : undefined;
    const workAreaRight =
      raw.screen.workAreaRight !== undefined ? intIn(raw.screen.workAreaRight, 0, width) : undefined;
    out.screen = {
      width,
      height,
      ...(workAreaLeft !== undefined ? { workAreaLeft } : {}),
      ...(workAreaTop !== undefined ? { workAreaTop } : {}),
      ...(workAreaRight !== undefined ? { workAreaRight } : {}),
      ...(workAreaBottom !== undefined ? { workAreaBottom } : {}),
      ...(colorDepth !== undefined ? { colorDepth } : {}),
    };
  }
  if (raw.windowPosition !== undefined) {
    if (!isObj(raw.windowPosition) || hasPollutingKey(raw.windowPosition)) return null;
    const x = intIn(raw.windowPosition.x, -8_192, 8_192);
    const y = intIn(raw.windowPosition.y, -8_192, 8_192);
    if (x === undefined || y === undefined) return null;
    out.windowPosition = { x, y };
  }
  const locale = raw.locale !== undefined ? safeStr(raw.locale, 64) : undefined;
  const acceptLanguage = raw.acceptLanguage !== undefined ? safeStr(raw.acceptLanguage, 256) : undefined;
  const timeZone = raw.timeZone !== undefined ? safeStr(raw.timeZone, 128) : undefined;
  if (
    (raw.locale !== undefined && !locale) ||
    (raw.acceptLanguage !== undefined && !acceptLanguage) ||
    (raw.timeZone !== undefined && !timeZone)
  ) {
    return null;
  }
  if (locale) out.locale = locale;
  if (acceptLanguage) out.acceptLanguage = acceptLanguage;
  if (timeZone) out.timeZone = timeZone;
  if (raw.hardwareConcurrency !== undefined) {
    const hc = intIn(raw.hardwareConcurrency, 1, 128);
    if (hc === undefined) return null;
    out.hardwareConcurrency = hc;
  }
  if (typeof raw.mobile === "boolean") out.mobile = raw.mobile;
  if (raw.maxTouchPoints !== undefined) {
    const mtp = intIn(raw.maxTouchPoints, 0, 20);
    if (mtp === undefined) return null;
    out.maxTouchPoints = mtp;
  }
  if (raw.colorScheme === "light" || raw.colorScheme === "dark") out.colorScheme = raw.colorScheme;
  if (typeof raw.enablePdfViewer === "boolean") out.enablePdfViewer = raw.enablePdfViewer;
  if (raw.platform !== undefined) {
    const platform = validatePlatform(raw.platform);
    if (!platform) return null;
    out.platform = platform;
  }
  return out;
}

function validateHumanize(raw: unknown): boolean | HumanizeOptions | undefined {
  if (typeof raw === "boolean") return raw;
  if (!isObj(raw) || hasPollutingKey(raw)) return undefined;
  const out: HumanizeOptions = {};
  if (raw.speed !== undefined) {
    const speed = numIn(raw.speed, 0.25, 4);
    if (speed === undefined) return undefined;
    out.speed = speed;
  }
  if (raw.seed !== undefined) {
    const seed = numIn(raw.seed, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    if (seed === undefined) return undefined;
    out.seed = seed;
  }
  if (typeof raw.pointer === "boolean") out.pointer = raw.pointer;
  if (typeof raw.keyboard === "boolean") out.keyboard = raw.keyboard;
  if (typeof raw.scroll === "boolean") out.scroll = raw.scroll;
  return out;
}

/** Validates an untrusted/deserialized `StickyProfileFingerprint`; returns null if malformed. */
export function validateStickyProfileFingerprint(raw: unknown): StickyProfileFingerprint | null {
  if (!isObj(raw) || hasPollutingKey(raw) || raw.version !== 1) return null;
  const renderProfile = validateRenderProfile(raw.renderProfile);
  if (!renderProfile) return null;
  const capturedAtMs = numIn(raw.capturedAtMs, 1, Number.MAX_SAFE_INTEGER);
  if (capturedAtMs === undefined) return null;
  const personaId = raw.personaId !== undefined ? safeStr(raw.personaId, 128) : undefined;
  const preset =
    typeof raw.preset === "string" && VALID_PRESETS.has(raw.preset)
      ? (raw.preset as PersonaPresetName)
      : undefined;
  const geo = raw.geo !== undefined ? safeStr(raw.geo, 32) : undefined;
  const humanize = raw.humanize !== undefined ? validateHumanize(raw.humanize) : undefined;
  const engineMajor = raw.engineMajor !== undefined ? intIn(raw.engineMajor, 50, 999) : undefined;
  if (
    (raw.personaId !== undefined && !personaId) ||
    (raw.preset !== undefined && !preset) ||
    (raw.geo !== undefined && !geo) ||
    (raw.humanize !== undefined && humanize === undefined) ||
    (raw.engineMajor !== undefined && engineMajor === undefined)
  ) {
    return null;
  }
  return {
    version: 1,
    ...(personaId ? { personaId } : {}),
    ...(preset ? { preset } : {}),
    ...(geo ? { geo } : {}),
    renderProfile,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(engineMajor !== undefined ? { engineMajor } : {}),
    capturedAtMs,
  };
}

/** Captures a sanitized `StickyProfileFingerprint` snapshot from an active session's render/persona state. */
export function buildStickyProfileFingerprint(input: {
  readonly persona?: ResolvedPersona;
  readonly renderProfile: RenderProfile;
  readonly humanize?: boolean | HumanizeOptions;
  readonly engineMajor?: number;
  readonly nowMs?: number;
}): StickyProfileFingerprint {
  const rp = validateRenderProfile(structuredClone(input.renderProfile)) ?? {
    mode: input.renderProfile.mode,
  };
  const humanize = input.humanize !== undefined ? validateHumanize(input.humanize) : undefined;
  const engineMajor = input.engineMajor !== undefined ? intIn(input.engineMajor, 50, 999) : undefined;
  return {
    version: 1,
    ...(input.persona?.id ? { personaId: input.persona.id } : {}),
    ...(input.persona?.preset ? { preset: input.persona.preset } : {}),
    ...(input.persona?.geo ? { geo: input.persona.geo } : {}),
    renderProfile: rp,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(engineMajor !== undefined ? { engineMajor } : {}),
    capturedAtMs: input.nowMs ?? Date.now(),
  };
}

/**
 * Single-owner sticky profile fingerprint resolver shared by local SDK and remote Daemon.
 * When a profile carries a validated sticky fingerprint and the caller did not specify an explicit
 * persona/stealth override, restores the saved coherent renderProfile + humanize while honoring explicit field overrides.
 */
export function resolveStickyProfileOptions(
  savedRaw: StickyProfileFingerprint | undefined,
  explicit: {
    readonly persona?: PersonaPresetName | PersonaOptions;
    readonly renderProfile?: RenderProfile;
    readonly humanize?: boolean | HumanizeOptions;
    readonly enablePdfViewer?: boolean;
    readonly fallbackMode?: RenderMode;
    readonly supportedModes?: readonly RenderMode[];
  },
): {
  readonly applied: boolean;
  readonly renderProfile?: RenderProfile;
  readonly humanize?: boolean | HumanizeOptions;
  readonly stickyPersona?: ResolvedPersona;
} {
  if (explicit.persona !== undefined) return { applied: false };
  const saved = validateStickyProfileFingerprint(savedRaw);
  if (!saved) return { applied: false };
  const supported = explicit.supportedModes;
  const preferredMode = explicit.renderProfile?.mode ?? saved.renderProfile.mode;
  const mode: RenderMode =
    !supported || supported.includes(preferredMode)
      ? preferredMode
      : (explicit.fallbackMode ?? supported[0] ?? "headless-new");
  const merged: RenderProfile = {
    ...saved.renderProfile,
    ...(explicit.renderProfile ?? {}),
    mode,
    ...(explicit.enablePdfViewer !== undefined ? { enablePdfViewer: explicit.enablePdfViewer } : {}),
  };
  const humanize = explicit.humanize !== undefined ? explicit.humanize : saved.humanize;
  const stickyPersona: ResolvedPersona | undefined =
    saved.personaId || saved.preset || saved.geo
      ? {
          id: saved.personaId ?? "sticky-profile",
          preset: saved.preset ?? "auto",
          geo: saved.geo ?? "US",
          renderProfile: merged,
          coherence: {
            hostOsMatched: true,
            expectedGpuClass: "sticky_profile",
            expectedDeviceMemoryGb: 8,
            workerPlatformCoherent: true,
            warnings: [],
          },
        }
      : undefined;
  return {
    applied: true,
    renderProfile: merged,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(stickyPersona ? { stickyPersona } : {}),
  };
}
