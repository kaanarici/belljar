import { isValidExtensionId, isValidWorkspaceId } from "./artifact-types.ts";
import type { StrippableResourceType } from "./egress-policy.ts";
import {
  type CreateLease,
  type CreateLeaseEgress,
  checkAllowedKeys,
  type DecodeResult,
  fail,
  isIntIn,
  isNonEmptyStr,
  isNumIn,
  isPlainObject,
  isPrintableAscii,
  isStringArray,
  WIRE_LIMITS,
} from "./http-types.ts";
import * as Render from "./render-profile.ts";
import { isValidEngineLabel } from "./sticky-fingerprint.ts";

const VALID_RENDER_MODES = new Set<string>(["headless-new", "headed", "xvfb"]);
const VALID_STRIP_TYPES = new Set<string>(["image", "media", "font"]);
export const VALID_CAPABILITIES = new Set<string>(["read", "interact", "full"]);
export const VALID_HANDOFF_REASONS = new Set<string>([
  "interactive_challenge",
  "auth_required",
  "security_block",
  "manual",
]);
export const VALID_RETIREMENT_REASONS = new Set<string>([
  "completed",
  "client_ended",
  "engine_crash",
  "pool_shutdown",
]);

const CREATE_LEASE_KEYS = new Set([
  "ttlMs",
  "labels",
  "engineDigest",
  "engineLabel",
  "renderProfile",
  "enablePdfViewer",
  "egress",
  "persona",
  "stealth",
  "humanize",
  "workspaceId",
  "extensionIds",
]);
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
const VALID_PERSONA_PRESETS = new Set<string>(Render.PERSONA_PRESET_NAMES);
const VALID_PERSONA_OS = new Set<string>(["macos", "windows", "linux", "android"]);
const VALID_COLOR_SCHEMES = new Set<string>(["light", "dark"]);
const HUMANIZE_KEYS = new Set(["speed", "seed", "pointer", "keyboard", "scroll"]);
const EGRESS_KEYS = new Set([
  "allowedOrigins",
  "allowPublicInternet",
  "allowLoopbackOrigins",
  "followOffsiteRedirects",
  "stripResourceTypes",
  "maxBytes",
  "readOnly",
]);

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
  for (const field of ["locale", "acceptLanguage", "timeZone"] as const) {
    const val = raw[field];
    if (val !== undefined) {
      if (!isNonEmptyStr(val, 128)) return fail(`invalid_${field}`);
      out[field] = val;
    }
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

function decodeCreateLeaseEgress(raw: unknown): DecodeResult<CreateLeaseEgress> {
  if (!isPlainObject(raw)) return fail("invalid_egress");
  const egUnknown = checkAllowedKeys(raw, EGRESS_KEYS);
  if (egUnknown) return fail(`egress.${egUnknown}`);
  const egress: CreateLeaseEgress = {};
  for (const key of ["allowedOrigins", "allowLoopbackOrigins"] as const) {
    if (raw[key] !== undefined) {
      if (!isStringArray(raw[key])) return fail(`invalid_${key}`);
      egress[key] = [...raw[key]];
    }
  }
  for (const key of ["allowPublicInternet", "followOffsiteRedirects"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") return fail(`invalid_${key}`);
      egress[key] = raw[key];
    }
  }
  if (raw.stripResourceTypes !== undefined) {
    if (
      !Array.isArray(raw.stripResourceTypes) ||
      !raw.stripResourceTypes.every((t) => typeof t === "string" && VALID_STRIP_TYPES.has(t))
    ) {
      return fail("invalid_stripResourceTypes");
    }
    egress.stripResourceTypes = [...(raw.stripResourceTypes as StrippableResourceType[])];
  }
  if (raw.maxBytes !== undefined) {
    if (typeof raw.maxBytes !== "number" || !Number.isFinite(raw.maxBytes) || raw.maxBytes <= 0) {
      return fail("invalid_maxBytes");
    }
    egress.maxBytes = Math.floor(raw.maxBytes);
  }
  if (raw.readOnly !== undefined) {
    if (typeof raw.readOnly !== "boolean") return fail("invalid_readOnly");
    egress.readOnly = raw.readOnly;
  }
  return { ok: true, value: egress };
}

export function decodeLabels(raw: unknown): DecodeResult<Record<string, string>> {
  if (!isPlainObject(raw)) return fail("invalid_labels:expected_object");
  const entries = Object.entries(raw);
  if (entries.length > 16) return fail("invalid_labels:too_many");
  const labels: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(key)) return fail("invalid_labels:invalid_key");
    if (typeof value !== "string" || value.length > 128 || /\p{Cc}/u.test(value))
      return fail(`invalid_labels:invalid_value:${key}`);
    labels[key] = value;
  }
  return { ok: true, value: labels };
}

export function decodeLabelFilters(query: URLSearchParams): DecodeResult<[string, string][]> {
  const filters: [string, string][] = [];
  for (const raw of query.getAll("label")) {
    const split = raw.search(/[:=]/);
    if (split < 1) return fail("invalid_labels:expected_key_value");
    const key = raw.slice(0, split);
    const value = raw.slice(split + 1);
    const decoded = decodeLabels({ [key]: value });
    if (!decoded.ok) return decoded;
    filters.push([key, value]);
  }
  return { ok: true, value: filters };
}

export function decodeCreateLease(raw: unknown): DecodeResult<CreateLease> {
  if (!isPlainObject(raw)) return fail("body_must_be_object");
  const unknownKey = checkAllowedKeys(raw, CREATE_LEASE_KEYS);
  if (unknownKey) return fail(unknownKey);
  if (!isNumIn(raw.ttlMs, WIRE_LIMITS.MIN_TTL_MS, WIRE_LIMITS.MAX_TTL_MS)) return fail("invalid_ttlMs");

  const out: CreateLease = { ttlMs: Math.floor(raw.ttlMs) };
  if (raw.labels !== undefined) {
    const labels = decodeLabels(raw.labels);
    if (!labels.ok) return labels;
    out.labels = labels.value;
  }
  if (raw.engineDigest !== undefined) {
    if (!isNonEmptyStr(raw.engineDigest, 256)) return fail("invalid_engineDigest");
    out.engineDigest = raw.engineDigest;
  }
  if (raw.engineLabel !== undefined) {
    if (!isValidEngineLabel(raw.engineLabel)) return fail("invalid_engineLabel");
    out.engineLabel = raw.engineLabel;
  }
  if (raw.renderProfile !== undefined) {
    if (!isPlainObject(raw.renderProfile)) return fail("invalid_renderProfile");
    const rpUnknown = checkAllowedKeys(raw.renderProfile, RENDER_PROFILE_KEYS);
    if (rpUnknown) return fail(`renderProfile.${rpUnknown}`);
    if (typeof raw.renderProfile.mode !== "string" || !VALID_RENDER_MODES.has(raw.renderProfile.mode)) {
      return fail("invalid_renderProfile_mode");
    }
    const rp: Render.RenderProfile = { mode: raw.renderProfile.mode as Render.RenderMode };
    const shared = applySharedDisplayFields(raw.renderProfile, rp, {
      localeFirst: true,
      includeColorScheme: false,
    });
    if (!shared.ok) return shared;
    if (raw.renderProfile.mobile !== undefined) {
      if (typeof raw.renderProfile.mobile !== "boolean") return fail("invalid_mobile");
      rp.mobile = raw.renderProfile.mobile;
    }
    if (raw.renderProfile.maxTouchPoints !== undefined) {
      if (!isIntIn(raw.renderProfile.maxTouchPoints, 0, 20)) return fail("invalid_maxTouchPoints");
      rp.maxTouchPoints = raw.renderProfile.maxTouchPoints;
    }
    if (raw.renderProfile.colorScheme !== undefined) {
      if (
        typeof raw.renderProfile.colorScheme !== "string" ||
        !VALID_COLOR_SCHEMES.has(raw.renderProfile.colorScheme)
      ) {
        return fail("invalid_colorScheme");
      }
      rp.colorScheme = raw.renderProfile.colorScheme as "light" | "dark";
    }
    if (raw.renderProfile.platform !== undefined) {
      const pl = decodePlatformSpec(raw.renderProfile.platform);
      if (!pl.ok) return pl;
      rp.platform = pl.value;
    }
    if (raw.renderProfile.enablePdfViewer !== undefined) {
      if (typeof raw.renderProfile.enablePdfViewer !== "boolean") return fail("invalid_enablePdfViewer");
      rp.enablePdfViewer = raw.renderProfile.enablePdfViewer;
    }
    out.renderProfile = rp;
  }
  if (raw.enablePdfViewer !== undefined) {
    if (typeof raw.enablePdfViewer !== "boolean") return fail("invalid_enablePdfViewer");
    out.enablePdfViewer = raw.enablePdfViewer;
  }
  if (raw.persona !== undefined) {
    const p = decodePersonaInput(raw.persona);
    if (!p.ok) return p;
    out.persona = p.value;
  }
  if (raw.stealth !== undefined) {
    const s = decodeStealthInput(raw.stealth);
    if (!s.ok) return s;
    out.stealth = s.value;
  }
  if (raw.humanize !== undefined) {
    const h = decodeHumanizeInput(raw.humanize);
    if (!h.ok) return h;
    out.humanize = h.value;
  }
  if (raw.egress !== undefined) {
    const eg = decodeCreateLeaseEgress(raw.egress);
    if (!eg.ok) return eg;
    out.egress = eg.value;
  }
  if (raw.workspaceId !== undefined) {
    if (!isValidWorkspaceId(raw.workspaceId)) return fail("invalid_workspaceId");
    out.workspaceId = raw.workspaceId;
  }
  if (raw.extensionIds !== undefined) {
    const ids = raw.extensionIds;
    if (!Array.isArray(ids) || ids.length > 8 || !ids.every(isValidExtensionId))
      return fail("invalid_extensionIds");
    out.extensionIds = [...new Set(ids)];
  }
  return { ok: true, value: out };
}
