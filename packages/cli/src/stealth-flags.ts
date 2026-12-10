// SPDX-License-Identifier: Apache-2.0
import {
  decodeHumanizeInput,
  decodePersonaInput,
  type HumanizeOptions,
  PERSONA_PRESET_NAMES,
  type PersonaOptions,
  type PersonaPresetName,
  type SessionStealthOptions,
} from "@belljar/contracts";
import { type CliOptionSpecMap, getTrimmedString, type ParsedOptionValue } from "./args.ts";

export const HUMANIZE_ACTION_CLI_OPTIONS: CliOptionSpecMap = {
  humanize: {
    type: "boolean",
    help: "Enable humanized mouse, wheel, and keyboard physics",
  },
  "no-humanize": {
    type: "boolean",
    help: "Disable humanized input physics (fast path)",
  },
  "humanize-speed": {
    type: "string",
    valueName: "<0.25..4>",
    help: "Humanized input speed multiplier (implies --humanize)",
  },
  "humanize-seed": {
    type: "string",
    valueName: "<n>",
    help: "Deterministic PRNG seed for humanized input (implies --humanize)",
  },
};

export const STEALTH_SESSION_CLI_OPTIONS: CliOptionSpecMap = {
  stealth: {
    type: "boolean",
    help: "Enable host-coherent persona ('auto') plus humanized input physics",
  },
  persona: {
    type: "string",
    valueName: "<preset>",
    help: `Persona preset (${PERSONA_PRESET_NAMES.join("|")})`,
  },
  geo: {
    type: "string",
    valueName: "<code>",
    help: "Geo code for timezone/locale/Accept-Language alignment (e.g. US, DE, GB, JP)",
  },
  seed: {
    type: "string",
    valueName: "<value>",
    help: "Deterministic seed for persona hardware/geometry variant selection",
  },
  locale: {
    type: "string",
    valueName: "<tag>",
    help: "BCP-47 locale override for the persona (e.g. de-DE)",
  },
  timezone: {
    type: "string",
    valueName: "<tz>",
    help: "IANA time zone override for the persona (e.g. Europe/Berlin)",
  },
  "color-scheme": {
    type: "string",
    valueName: "<light|dark>",
    help: "Emulated CSS prefers-color-scheme",
  },
  ...HUMANIZE_ACTION_CLI_OPTIONS,
};

export function parseHumanizeActionFlags(
  values: Record<string, ParsedOptionValue>,
): { ok: true; value?: boolean | HumanizeOptions } | { ok: false; error: string } {
  const enable = values.humanize === true;
  const disable = values["no-humanize"] === true;
  const rawSpeed = getTrimmedString(values["humanize-speed"]);
  const rawSeed = getTrimmedString(values["humanize-seed"]);

  if (disable && (enable || rawSpeed !== undefined || rawSeed !== undefined)) {
    return {
      ok: false,
      error: "--no-humanize cannot be combined with --humanize, --humanize-speed, or --humanize-seed",
    };
  }
  if (disable) return { ok: true, value: false };
  if (!enable && rawSpeed === undefined && rawSeed === undefined) return { ok: true };
  if (rawSpeed === undefined && rawSeed === undefined) return { ok: true, value: true };

  const opts: Record<string, unknown> = {};
  if (rawSpeed !== undefined) {
    const speed = Number(rawSpeed);
    if (!Number.isFinite(speed)) {
      return { ok: false, error: `Invalid --humanize-speed: "${rawSpeed}" (expected number in 0.25..4)` };
    }
    opts.speed = speed;
  }
  if (rawSeed !== undefined) {
    const seed = Number(rawSeed);
    if (!Number.isFinite(seed)) {
      return { ok: false, error: `Invalid --humanize-seed: "${rawSeed}" (expected finite number)` };
    }
    opts.seed = seed;
  }
  const decoded = decodeHumanizeInput(opts);
  if (!decoded.ok) return { ok: false, error: `Invalid humanize option (${decoded.reason})` };
  return { ok: true, value: decoded.value };
}

export function parseSessionStealthFlags(
  values: Record<string, ParsedOptionValue>,
): { ok: true; value: SessionStealthOptions } | { ok: false; error: string } {
  const humanizeRes = parseHumanizeActionFlags(values);
  if (!humanizeRes.ok) return humanizeRes;

  const stealthFlag = values.stealth === true;
  const preset = getTrimmedString(values.persona);
  const geo = getTrimmedString(values.geo);
  const seed = getTrimmedString(values.seed);
  const locale = getTrimmedString(values.locale);
  const timeZone = getTrimmedString(values.timezone);
  const colorScheme = getTrimmedString(values["color-scheme"]);

  let persona: PersonaPresetName | PersonaOptions | undefined;
  const hasPersonaFields =
    geo !== undefined ||
    seed !== undefined ||
    locale !== undefined ||
    timeZone !== undefined ||
    colorScheme !== undefined;

  if (hasPersonaFields) {
    const rawPersona: Record<string, unknown> = {
      ...(preset !== undefined ? { preset } : {}),
      ...(geo !== undefined ? { geo } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(locale !== undefined ? { locale } : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
      ...(colorScheme !== undefined ? { colorScheme } : {}),
    };
    const decoded = decodePersonaInput(rawPersona);
    if (!decoded.ok) {
      return { ok: false, error: `Invalid persona option (${decoded.reason})` };
    }
    persona = decoded.value;
  } else if (preset !== undefined) {
    const decoded = decodePersonaInput(preset);
    if (!decoded.ok) {
      return {
        ok: false,
        error: `Invalid --persona: "${preset}" (expected ${PERSONA_PRESET_NAMES.join("|")})`,
      };
    }
    persona = decoded.value;
  }

  return {
    ok: true,
    value: {
      ...(stealthFlag ? { stealth: true } : {}),
      ...(persona !== undefined ? { persona } : {}),
      ...(humanizeRes.value !== undefined ? { humanize: humanizeRes.value } : {}),
    },
  };
}
