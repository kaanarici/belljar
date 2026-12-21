// SPDX-License-Identifier: Apache-2.0
// Single-owner strict decoders for RenderProfile, Persona, Stealth, and Humanize shared by HTTP lease creation
// and encrypted sticky-profile fingerprint persistence.
import * as Render from "./render-profile.ts";

export type RenderDecodeResult<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): RenderDecodeResult<never> => ({ ok: false, reason });
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isNumIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const isNonEmptyStr = (v: unknown, maxLen: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= maxLen;
const isPrintableAscii = (v: unknown, maxLen: number): v is string => {
  if (typeof v !== "string" || v.length > maxLen) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
};
const checkAllowedKeys = (raw: Record<string, unknown>, allowed: ReadonlySet<string>): string | null => {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return `unknown_field_${key}`;
  }
  return null;
};

type DecodeResult<T> = RenderDecodeResult<T>;

const VALID_RENDER_MODES = new Set<string>(["headless-new", "headed", "xvfb"]);
const VALID_PERSONA_PRESETS = new Set<string>(Render.PERSONA_PRESET_NAMES);
const VALID_PERSONA_OS = new Set<string>(["macos", "windows", "linux", "android"]);
const VALID_COLOR_SCHEMES = new Set<string>(["light", "dark"]);
const BCP47_LOCALE_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

const RENDER_PROFILE_KEYS = new Set([
  "mode",
  "viewport",
  "screen",
  "windowPosition",
  "locale",
  "acceptLanguage",
  "timeZone",
  "hardwareConcurrency",
  "mobile",
  "maxTouchPoints",
  "platform",
  "colorScheme",
  "enablePdfViewer",
]);
const VIEWPORT_KEYS = new Set(["width", "height", "deviceScaleFactor"]);
const SCREEN_KEYS = new Set([
  "width",
  "height",
  "workAreaLeft",
  "workAreaTop",
  "workAreaRight",
  "workAreaBottom",
  "colorDepth",
]);
const WINDOW_POSITION_KEYS = new Set(["x", "y"]);
const PERSONA_PLATFORM_KEYS = new Set([
  "os",
  "navigatorPlatform",
  "uaPlatform",
  "platformVersion",
  "architecture",
  "bitness",
  "model",
  "mobile",
  "userAgentTemplate",
]);
const PERSONA_OPTIONS_KEYS = new Set([
  "preset",
  "geo",
  "seed",
  "viewport",
  "screen",
  "windowPosition",
  "locale",
  "acceptLanguage",
  "timeZone",
  "hardwareConcurrency",
  "colorScheme",
]);
const STEALTH_OPTIONS_KEYS = new Set(["persona", "humanize"]);
const HUMANIZE_KEYS = new Set(["speed", "seed", "pointer", "keyboard", "scroll"]);

export function isValidLocaleTag(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && BCP47_LOCALE_RE.test(value);
}

export function isValidTimeZone(value: unknown): value is string {
  if (!isPrintableAscii(value, 128) || value.length === 0 || /\s/.test(value)) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function decodeViewport(raw: unknown): DecodeResult<Render.ViewportSpec> {
  if (!isPlainObject(raw)) return fail("invalid_viewport");
  const vpUnknown = checkAllowedKeys(raw, VIEWPORT_KEYS);
  if (vpUnknown) return fail(`viewport.${vpUnknown}`);
  const { width, height, deviceScaleFactor: dsf } = raw;
  if (!isIntIn(width, 100, 7680) || !isIntIn(height, 100, 4320)) return fail("invalid_viewport_dimensions");
  if (dsf !== undefined && (typeof dsf !== "number" || !Number.isFinite(dsf) || dsf <= 0 || dsf > 4)) {
    return fail("invalid_deviceScaleFactor");
  }
  return { ok: true, value: { width, height, ...(dsf !== undefined ? { deviceScaleFactor: dsf } : {}) } };
}

function decodeScreen(raw: unknown): DecodeResult<Render.ScreenSpec> {
  if (!isPlainObject(raw)) return fail("invalid_screen");
  const scrUnknown = checkAllowedKeys(raw, SCREEN_KEYS);
  if (scrUnknown) return fail(`screen.${scrUnknown}`);
  const { width, height, colorDepth } = raw;
  if (!isIntIn(width, 100, 7680) || !isIntIn(height, 100, 4320)) return fail("invalid_screen_dimensions");
  const screenSpec: Render.ScreenSpec = { width, height };
  for (const key of ["workAreaLeft", "workAreaTop", "workAreaRight", "workAreaBottom"] as const) {
    const inset = raw[key];
    if (inset !== undefined) {
      if (!isIntIn(inset, 0, 1000)) return fail(`invalid_${key}`);
      screenSpec[key] = inset;
    }
  }
  if (colorDepth !== undefined) {
    if (!isIntIn(colorDepth, 8, 48)) return fail("invalid_colorDepth");
    screenSpec.colorDepth = colorDepth;
  }
  return { ok: true, value: screenSpec };
}

function decodeWindowPosition(raw: unknown): DecodeResult<Render.WindowPositionSpec> {
  if (!isPlainObject(raw)) return fail("invalid_windowPosition");
  const wpUnknown = checkAllowedKeys(raw, WINDOW_POSITION_KEYS);
  if (wpUnknown) return fail(`windowPosition.${wpUnknown}`);
  if (!isIntIn(raw.x, 0, 7680) || !isIntIn(raw.y, 0, 4320)) return fail("invalid_windowPosition");
  return { ok: true, value: { x: raw.x, y: raw.y } };
}

type SharedDisplayFields = Pick<
  Render.PersonaOptions,
  | "viewport"
  | "screen"
  | "windowPosition"
  | "locale"
  | "acceptLanguage"
  | "timeZone"
  | "hardwareConcurrency"
  | "colorScheme"
>;

function applyLocaleFields(raw: Record<string, unknown>, out: SharedDisplayFields): DecodeResult<null> {
  if (raw.locale !== undefined) {
    if (!isValidLocaleTag(raw.locale)) return fail("invalid_locale");
    out.locale = raw.locale;
  }
  if (raw.acceptLanguage !== undefined) {
    if (!isPrintableAscii(raw.acceptLanguage, 128) || raw.acceptLanguage.length === 0) {
      return fail("invalid_acceptLanguage");
    }
    out.acceptLanguage = raw.acceptLanguage;
  }
  if (raw.timeZone !== undefined) {
    if (!isValidTimeZone(raw.timeZone)) return fail("invalid_timeZone");
    out.timeZone = raw.timeZone;
  }
  return { ok: true, value: null };
}

function applySharedDisplayFields(
  raw: Record<string, unknown>,
  out: SharedDisplayFields,
  options: { localeFirst?: boolean; includeColorScheme?: boolean } = {},
): DecodeResult<null> {
  if (raw.viewport !== undefined) {
    const vp = decodeViewport(raw.viewport);
    if (!vp.ok) return vp;
    out.viewport = vp.value;
  }
  if (options.localeFirst) {
    const loc = applyLocaleFields(raw, out);
    if (!loc.ok) return loc;
  }
  if (raw.screen !== undefined) {
    const scr = decodeScreen(raw.screen);
    if (!scr.ok) return scr;
    out.screen = scr.value;
  }
  if (raw.windowPosition !== undefined) {
    const wp = decodeWindowPosition(raw.windowPosition);
    if (!wp.ok) return wp;
    out.windowPosition = wp.value;
  }
  if (!options.localeFirst) {
    const loc = applyLocaleFields(raw, out);
    if (!loc.ok) return loc;
  }
  if (raw.hardwareConcurrency !== undefined) {
    if (!isIntIn(raw.hardwareConcurrency, 1, 128)) return fail("invalid_hardwareConcurrency");
    out.hardwareConcurrency = raw.hardwareConcurrency;
  }
  if (options.includeColorScheme !== false && raw.colorScheme !== undefined) {
    if (typeof raw.colorScheme !== "string" || !VALID_COLOR_SCHEMES.has(raw.colorScheme)) {
      return fail("invalid_colorScheme");
    }
    out.colorScheme = raw.colorScheme as "light" | "dark";
  }
  return { ok: true, value: null };
}

function decodePlatformSpec(raw: unknown): DecodeResult<Render.PersonaPlatformSpec> {
  if (!isPlainObject(raw)) return fail("invalid_platform");
  const plUnknown = checkAllowedKeys(raw, PERSONA_PLATFORM_KEYS);
  if (plUnknown) return fail(`platform.${plUnknown}`);
  if (
    typeof raw.os !== "string" ||
    !VALID_PERSONA_OS.has(raw.os) ||
    !isPrintableAscii(raw.navigatorPlatform, 64) ||
    !isPrintableAscii(raw.uaPlatform, 64) ||
    !isPrintableAscii(raw.platformVersion, 64) ||
    !isPrintableAscii(raw.architecture, 32) ||
    !isPrintableAscii(raw.bitness, 16) ||
    !isPrintableAscii(raw.model, 64) ||
    typeof raw.mobile !== "boolean"
  ) {
    return fail("invalid_platform");
  }
  if (
    raw.userAgentTemplate !== undefined &&
    (!isPrintableAscii(raw.userAgentTemplate, 320) || raw.userAgentTemplate.length === 0)
  ) {
    return fail("invalid_userAgentTemplate");
  }
  return {
    ok: true,
    value: {
      os: raw.os as Render.PersonaPlatformId,
      navigatorPlatform: raw.navigatorPlatform,
      uaPlatform: raw.uaPlatform,
      platformVersion: raw.platformVersion,
      architecture: raw.architecture,
      bitness: raw.bitness,
      model: raw.model,
      mobile: raw.mobile,
      ...(raw.userAgentTemplate !== undefined ? { userAgentTemplate: raw.userAgentTemplate } : {}),
    },
  };
}

export function decodeRenderProfile(raw: unknown): DecodeResult<Render.RenderProfile> {
  if (!isPlainObject(raw)) return fail("invalid_renderProfile");
  const rpUnknown = checkAllowedKeys(raw, RENDER_PROFILE_KEYS);
  if (rpUnknown) return fail(`renderProfile.${rpUnknown}`);
  if (typeof raw.mode !== "string" || !VALID_RENDER_MODES.has(raw.mode)) {
    return fail("invalid_renderProfile_mode");
  }
  const rp: Render.RenderProfile = { mode: raw.mode as Render.RenderMode };
  const shared = applySharedDisplayFields(raw, rp, { localeFirst: true, includeColorScheme: false });
  if (!shared.ok) return shared;
  if (raw.mobile !== undefined) {
    if (typeof raw.mobile !== "boolean") return fail("invalid_mobile");
    rp.mobile = raw.mobile;
  }
  if (raw.maxTouchPoints !== undefined) {
    if (!isIntIn(raw.maxTouchPoints, 0, 20)) return fail("invalid_maxTouchPoints");
    rp.maxTouchPoints = raw.maxTouchPoints;
  }
  if (raw.colorScheme !== undefined) {
    if (typeof raw.colorScheme !== "string" || !VALID_COLOR_SCHEMES.has(raw.colorScheme)) {
      return fail("invalid_colorScheme");
    }
    rp.colorScheme = raw.colorScheme as "light" | "dark";
  }
  if (raw.platform !== undefined) {
    const pl = decodePlatformSpec(raw.platform);
    if (!pl.ok) return pl;
    rp.platform = pl.value;
  }
  if (raw.enablePdfViewer !== undefined) {
    if (typeof raw.enablePdfViewer !== "boolean") return fail("invalid_enablePdfViewer");
    rp.enablePdfViewer = raw.enablePdfViewer;
  }
  return { ok: true, value: rp };
}

export function decodeHumanizeInput(raw: unknown): DecodeResult<boolean | Render.HumanizeOptions> {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (!isPlainObject(raw)) return fail("invalid_humanize");
  const unknown = checkAllowedKeys(raw, HUMANIZE_KEYS);
  if (unknown) return fail(`humanize.${unknown}`);
  const out: Render.HumanizeOptions = {};
  if (raw.speed !== undefined) {
    if (!isNumIn(raw.speed, 0.25, 4)) return fail("invalid_humanize_speed");
    out.speed = raw.speed;
  }
  if (raw.seed !== undefined) {
    if (typeof raw.seed !== "number" || !Number.isFinite(raw.seed)) return fail("invalid_humanize_seed");
    out.seed = raw.seed;
  }
  for (const flag of ["pointer", "keyboard", "scroll"] as const) {
    if (raw[flag] !== undefined) {
      if (typeof raw[flag] !== "boolean") return fail(`invalid_humanize_${flag}`);
      out[flag] = raw[flag];
    }
  }
  return { ok: true, value: out };
}

export function decodePersonaInput(
  raw: unknown,
): DecodeResult<Render.PersonaPresetName | Render.PersonaOptions> {
  if (typeof raw === "string") {
    return VALID_PERSONA_PRESETS.has(raw)
      ? { ok: true, value: raw as Render.PersonaPresetName }
      : fail("invalid_persona_preset");
  }
  if (!isPlainObject(raw)) return fail("invalid_persona");
  const unknown = checkAllowedKeys(raw, PERSONA_OPTIONS_KEYS);
  if (unknown) return fail(`persona.${unknown}`);
  const out: Render.PersonaOptions = {};
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PERSONA_PRESETS.has(raw.preset)) {
      return fail("invalid_persona_preset");
    }
    out.preset = raw.preset as Render.PersonaPresetName;
  }
  if (raw.geo !== undefined) {
    if (typeof raw.geo !== "string" || raw.geo.trim().length === 0 || raw.geo.length > 32) {
      return fail("invalid_persona_geo");
    }
    out.geo = raw.geo.trim();
  }
  if (raw.seed !== undefined) {
    if (!isNonEmptyStr(raw.seed, 128) && (typeof raw.seed !== "number" || !Number.isFinite(raw.seed))) {
      return fail("invalid_persona_seed");
    }
    out.seed = raw.seed;
  }
  const shared = applySharedDisplayFields(raw, out);
  if (!shared.ok) return shared;
  return { ok: true, value: out };
}

export function decodeStealthInput(raw: unknown): DecodeResult<boolean | Render.StealthOptions> {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (!isPlainObject(raw)) return fail("invalid_stealth");
  const unknown = checkAllowedKeys(raw, STEALTH_OPTIONS_KEYS);
  if (unknown) return fail(`stealth.${unknown}`);
  const out: Render.StealthOptions = {};
  if (raw.persona !== undefined) {
    const p = decodePersonaInput(raw.persona);
    if (!p.ok) return p;
    out.persona = p.value;
  }
  if (raw.humanize !== undefined) {
    const h = decodeHumanizeInput(raw.humanize);
    if (!h.ok) return h;
    out.humanize = h.value;
  }
  return { ok: true, value: out };
}
