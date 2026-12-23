// SPDX-License-Identifier: Apache-2.0
// Flags for how a session looks to sites, and how it moves.
import {
  type DecodeResult,
  decodeHumanizeInput,
  decodePersonaInput,
  type HumanizeOptions,
  PERSONA_PRESET_NAMES,
  type SessionStealthOptions,
} from "@belljar/contracts";
import { badRequest, type Flags, flag, option } from "./command.ts";

export const HUMANIZE_OPTIONS = {
  humanize: flag("Enable humanized mouse, wheel, and keyboard physics"),
  "no-humanize": flag("Disable humanized input physics (fast path)"),
  "humanize-speed": option("<0.25..4>", "Humanized input speed multiplier (implies --humanize)"),
  "humanize-seed": option("<n>", "Deterministic PRNG seed for humanized input (implies --humanize)"),
};
export const STEALTH_OPTIONS = {
  stealth: flag("Enable host-coherent persona ('auto') plus humanized input physics"),
  persona: option("<preset>", `Persona preset (${PERSONA_PRESET_NAMES.join("|")})`),
  geo: option("<code>", "Geo code for timezone/locale/Accept-Language alignment (e.g. US, DE, GB, JP)"),
  seed: option("<value>", "Deterministic seed for persona hardware/geometry variant selection"),
  locale: option("<tag>", "BCP-47 locale override for the persona (e.g. de-DE)"),
  timezone: option("<tz>", "IANA time zone override for the persona (e.g. Europe/Berlin)"),
  "color-scheme": option("<light|dark>", "Emulated CSS prefers-color-scheme"),
  ...HUMANIZE_OPTIONS,
};

function accepted<T>(what: string, result: DecodeResult<T>): T {
  if (result.ok) return result.value;
  throw badRequest(`Invalid ${what} option (${result.reason})`);
}

export function humanizeFrom(flags: Flags): boolean | HumanizeOptions | undefined {
  const [speed, seed] = ["humanize-speed", "humanize-seed"].map((name) => flags.text(name));
  const isTuned = speed !== undefined || seed !== undefined;
  const isOn = isTuned || flags.on("humanize");
  if (!flags.on("no-humanize")) {
    if (!isTuned) return isOn || undefined;
    const options = { speed: speed && Number(speed), seed: seed && Number(seed) };
    return accepted("humanize", decodeHumanizeInput(options));
  }
  if (isOn)
    throw badRequest(
      "--no-humanize cannot be combined with --humanize, --humanize-speed, or --humanize-seed",
    );
  return false;
}

export function looksFrom(flags: Flags): SessionStealthOptions {
  const preset = flags.text("persona");
  const fields = {
    geo: flags.text("geo"),
    seed: flags.text("seed"),
    locale: flags.text("locale"),
    timeZone: flags.text("timezone"),
    colorScheme: flags.text("color-scheme"),
  };
  const isTuned = Object.values(fields).some(Boolean);
  const persona = isTuned ? { preset, ...fields } : preset;
  return {
    stealth: flags.on("stealth") || undefined,
    persona: persona ? accepted("persona", decodePersonaInput(persona)) : undefined,
    humanize: humanizeFrom(flags),
  };
}
