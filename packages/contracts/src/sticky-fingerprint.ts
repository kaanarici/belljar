// SPDX-License-Identifier: Apache-2.0
// Sticky encrypted-profile fingerprints and custom/patched Chromium engine slot descriptors.
import {
  type HumanizeOptions,
  PERSONA_PRESET_NAMES,
  type PersonaCoherenceReport,
  type PersonaOptions,
  type PersonaPlatformId,
  type PersonaPresetName,
  type RenderMode,
  type RenderProfile,
  type ResolvedPersona,
} from "./render-profile.ts";
import { decodeHumanizeInput, decodeRenderProfile } from "./render-profile-decoder.ts";

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isNumIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const isPrintableAscii = (v: unknown, maxLen: number): v is string => {
  if (typeof v !== "string" || v.length > maxLen) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
};

export const ENGINE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ENGINE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const VALID_PRESETS = new Set<string>(PERSONA_PRESET_NAMES);
const POLLUTING = new Set(["__proto__", "constructor", "prototype"]);
const FINGERPRINT_KEYS = new Set([
  "version",
  "personaId",
  "preset",
  "geo",
  "renderProfile",
  "humanize",
  "engineMajor",
  "capturedAtMs",
]);

export function isValidEngineLabel(value: unknown): value is string {
  return typeof value === "string" && ENGINE_LABEL_RE.test(value);
}

export function isValidEngineDigest(value: unknown): value is string {
  return typeof value === "string" && ENGINE_DIGEST_RE.test(value);
}

/** Extracts Chrome/Chromium major version from raw version strings like "136.0.7103.0" or "Chrome/136.0.7103.0". */
export function parseEngineMajor(version?: string): number | undefined {
  if (!version) return undefined;
  const match = /\b(\d{2,3})\.\d+/.exec(version) ?? /^(\d{2,3})$/.exec(version.trim());
  if (!match?.[1]) return undefined;
  const major = Number.parseInt(match[1], 10);
  return Number.isInteger(major) && major >= 50 && major <= 999 ? major : undefined;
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

function hasPollutingKey(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => POLLUTING.has(k));
}

/** Validates an untrusted/deserialized `StickyProfileFingerprint`; returns null if malformed. */
export function validateStickyProfileFingerprint(raw: unknown): StickyProfileFingerprint | null {
  if (!isPlainObject(raw) || hasPollutingKey(raw) || raw.version !== 1) return null;
  for (const key of Object.keys(raw)) {
    if (!FINGERPRINT_KEYS.has(key)) return null;
  }
  const rp = decodeRenderProfile(raw.renderProfile);
  if (!rp.ok) return null;
  if (!isNumIn(raw.capturedAtMs, 1, Number.MAX_SAFE_INTEGER)) return null;
  let personaId: string | undefined;
  if (raw.personaId !== undefined) {
    if (!isPrintableAscii(raw.personaId, 128) || raw.personaId.length === 0) return null;
    personaId = raw.personaId;
  }
  let preset: PersonaPresetName | undefined;
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset)) return null;
    preset = raw.preset as PersonaPresetName;
  }
  let geo: string | undefined;
  if (raw.geo !== undefined) {
    if (!isPrintableAscii(raw.geo, 32) || raw.geo.length === 0) return null;
    geo = raw.geo;
  }
  let humanize: boolean | HumanizeOptions | undefined;
  if (raw.humanize !== undefined) {
    const h = decodeHumanizeInput(raw.humanize);
    if (!h.ok) return null;
    humanize = h.value;
  }
  let engineMajor: number | undefined;
  if (raw.engineMajor !== undefined) {
    if (!isIntIn(raw.engineMajor, 50, 999)) return null;
    engineMajor = raw.engineMajor;
  }
  return {
    version: 1,
    ...(personaId ? { personaId } : {}),
    ...(preset ? { preset } : {}),
    ...(geo ? { geo } : {}),
    renderProfile: rp.value,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(engineMajor !== undefined ? { engineMajor } : {}),
    capturedAtMs: raw.capturedAtMs,
  };
}

function clampHumanizeForSave(
  raw: boolean | HumanizeOptions | undefined,
): boolean | HumanizeOptions | undefined {
  if (raw === undefined || typeof raw === "boolean") return raw;
  const normalized: HumanizeOptions = {
    ...raw,
    ...(raw.speed !== undefined && Number.isFinite(raw.speed)
      ? { speed: Math.max(0.25, Math.min(4, raw.speed)) }
      : {}),
  };
  const decoded = decodeHumanizeInput(normalized);
  if (!decoded.ok) throw new RangeError(`Invalid humanize config for sticky fingerprint: ${decoded.reason}`);
  return decoded.value;
}

function sanitizeRenderProfileForSave(input: RenderProfile): RenderProfile {
  const cloned = structuredClone(input);
  if (cloned.windowPosition) {
    cloned.windowPosition = {
      x: Math.max(0, Math.min(7680, Math.round(cloned.windowPosition.x))),
      y: Math.max(0, Math.min(4320, Math.round(cloned.windowPosition.y))),
    };
  }
  if (
    cloned.viewport?.deviceScaleFactor !== undefined &&
    Number.isFinite(cloned.viewport.deviceScaleFactor)
  ) {
    cloned.viewport.deviceScaleFactor = Math.max(0.25, Math.min(4, cloned.viewport.deviceScaleFactor));
  }
  const decoded = decodeRenderProfile(cloned);
  if (!decoded.ok) {
    throw new RangeError(`Invalid renderProfile for sticky fingerprint: ${decoded.reason}`);
  }
  return decoded.value;
}

/** Captures a sanitized `StickyProfileFingerprint` snapshot from an active session's render/persona state. */
export function buildStickyProfileFingerprint(input: {
  readonly persona?: ResolvedPersona;
  readonly renderProfile: RenderProfile;
  readonly humanize?: boolean | HumanizeOptions;
  readonly engineMajor?: number;
  readonly nowMs?: number;
}): StickyProfileFingerprint {
  const renderProfile = sanitizeRenderProfileForSave(input.renderProfile);
  const humanize = clampHumanizeForSave(input.humanize);
  const engineMajor =
    input.engineMajor !== undefined && isIntIn(input.engineMajor, 50, 999) ? input.engineMajor : undefined;
  return {
    version: 1,
    ...(input.persona?.id ? { personaId: input.persona.id } : {}),
    ...(input.persona?.preset ? { preset: input.persona.preset } : {}),
    ...(input.persona?.geo ? { geo: input.persona.geo } : {}),
    renderProfile,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(engineMajor !== undefined ? { engineMajor } : {}),
    capturedAtMs: input.nowMs ?? Date.now(),
  };
}

function hostOsId(platform: NodeJS.Platform): PersonaPlatformId {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function buildStickyCoherence(
  merged: RenderProfile,
  savedEngineMajor: number | undefined,
  options: {
    readonly hostPlatform?: NodeJS.Platform;
    readonly nativeCrossOsPersona?: boolean;
    readonly currentEngineMajor?: number;
  },
): PersonaCoherenceReport {
  const hostOs = hostOsId(options.hostPlatform ?? process.platform);
  const personaOs = merged.platform?.os;
  const hostOsMatched = !personaOs || personaOs === hostOs;
  const nativeCrossOs = options.nativeCrossOsPersona === true;
  const workerPlatformCoherent = hostOsMatched || nativeCrossOs;
  const warnings: string[] = [];
  if (!hostOsMatched && !nativeCrossOs) {
    warnings.push(
      `Sticky profile persona "${personaOs}" differs from host OS "${hostOs}": stock Chromium cannot override WebGL renderer, OS fonts, or WorkerNavigator.platform without a custom engine.`,
    );
  }
  if (
    savedEngineMajor !== undefined &&
    options.currentEngineMajor !== undefined &&
    savedEngineMajor !== options.currentEngineMajor
  ) {
    warnings.push(
      `Sticky profile was saved on Chrome major ${savedEngineMajor} and restored on Chrome major ${options.currentEngineMajor}.`,
    );
  }
  return {
    hostOsMatched,
    expectedGpuClass: "sticky_profile",
    expectedDeviceMemoryGb: 8,
    workerPlatformCoherent,
    warnings,
  };
}

/**
 * Single-owner sticky profile fingerprint resolver shared by local SDK and remote Daemon.
 * When a profile carries a validated sticky fingerprint and the caller did not specify an explicit
 * persona or disable stealth (`stealth: false`), restores the saved coherent renderProfile + humanize
 * while honoring explicit field overrides and computing honest cross-OS coherence against the current host.
 */
export function resolveStickyProfileOptions(
  savedRaw: StickyProfileFingerprint | undefined,
  explicit: {
    readonly persona?: PersonaPresetName | PersonaOptions;
    readonly stealthDisabled?: boolean;
    readonly renderProfile?: RenderProfile;
    readonly humanize?: boolean | HumanizeOptions;
    readonly enablePdfViewer?: boolean;
    readonly fallbackMode?: RenderMode;
    readonly supportedModes?: readonly RenderMode[];
    readonly hostPlatform?: NodeJS.Platform;
    readonly nativeCrossOsPersona?: boolean;
    readonly currentEngineMajor?: number;
  },
): {
  readonly applied: boolean;
  readonly renderProfile?: RenderProfile;
  readonly humanize?: boolean | HumanizeOptions;
  readonly stickyPersona?: ResolvedPersona;
} {
  if (explicit.stealthDisabled === true || explicit.persona !== undefined) return { applied: false };
  const saved = validateStickyProfileFingerprint(savedRaw);
  if (!saved) return { applied: false };
  const supported = explicit.supportedModes;
  const preferredMode = explicit.renderProfile?.mode ?? saved.renderProfile.mode;
  const mode: RenderMode =
    !supported || supported.includes(preferredMode)
      ? preferredMode
      : (explicit.fallbackMode ?? supported[0] ?? "headless-new");
  const localeOverridden =
    explicit.renderProfile?.locale !== undefined &&
    explicit.renderProfile.locale !== saved.renderProfile.locale;
  const mergedBase: RenderProfile = {
    ...saved.renderProfile,
    ...(explicit.renderProfile ?? {}),
    mode,
    ...(explicit.enablePdfViewer !== undefined ? { enablePdfViewer: explicit.enablePdfViewer } : {}),
  };
  if (localeOverridden && explicit.renderProfile?.acceptLanguage === undefined) {
    delete mergedBase.acceptLanguage;
  }
  const identityOverridden =
    localeOverridden ||
    (explicit.renderProfile?.timeZone !== undefined &&
      explicit.renderProfile.timeZone !== saved.renderProfile.timeZone) ||
    explicit.renderProfile?.platform !== undefined;
  const humanize = explicit.humanize !== undefined ? explicit.humanize : saved.humanize;
  const stickyPersona: ResolvedPersona | undefined =
    saved.personaId || saved.preset || saved.geo || mergedBase.platform
      ? {
          id: identityOverridden ? "sticky-profile-overridden" : (saved.personaId ?? "sticky-profile"),
          preset: identityOverridden ? "auto" : (saved.preset ?? "auto"),
          geo: identityOverridden ? "CUSTOM" : (saved.geo ?? "US"),
          renderProfile: mergedBase,
          coherence: buildStickyCoherence(mergedBase, saved.engineMajor, explicit),
        }
      : undefined;
  return {
    applied: true,
    renderProfile: mergedBase,
    ...(humanize !== undefined ? { humanize } : {}),
    ...(stickyPersona ? { stickyPersona } : {}),
  };
}
