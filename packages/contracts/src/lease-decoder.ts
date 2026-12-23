// SPDX-License-Identifier: Apache-2.0
import { type CreateLease, type CreateLeaseEgress, WIRE_LIMITS } from "./http-types.ts";
import { tooLong } from "./refusals.ts";
import { humanize, persona, renderProfile, stealth } from "./render-profile.ts";
import {
  bool,
  type Check,
  type DecodeResult,
  decode,
  isPlainObject,
  list,
  map,
  num,
  object,
  oneOf,
  refuse,
  text,
} from "./shape.ts";
import { isValidId } from "./traces.ts";

export const originList = list(text(2048), 256);
/** The name of a saved login. */
export const profileName = text(128, /^(?!\.{1,2}$)[\w.-]+$/);
/** A positive amount, rounded down. */
const whole = (min: number, max = Number.MAX_VALUE) => map(num(min, max), Math.floor);

const egress = object<CreateLeaseEgress>(
  {
    allowedOrigins: originList,
    allowLoopbackOrigins: originList,
    allowPublicInternet: bool,
    followOffsiteRedirects: bool,
    stripResourceTypes: list(oneOf("image", "media", "font"), 256),
    maxBytes: whole(Number.MIN_VALUE),
    readOnly: bool,
  },
  { name: "egress", prefix: "" },
);

const labels: Check<Record<string, string>> = (raw) => {
  if (!isPlainObject(raw)) return refuse("invalid_labels:expected_object");
  const entries = Object.entries(raw);
  if (entries.length > 16) refuse("invalid_labels:too_many");
  for (const [key, value] of entries) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(key)) refuse("invalid_labels:invalid_key");
    if (typeof value !== "string" || value.length > 128 || /\p{Cc}/u.test(value))
      refuse(`invalid_labels:invalid_value:${key}`);
  }
  return raw as Record<string, string>;
};

const ttlMs: Check<number> = (raw) => {
  const why = typeof raw === "number" ? tooLong(raw) : undefined;
  return why ? refuse("invalid_ttlMs", why) : whole(WIRE_LIMITS.MIN_TTL_MS)(raw);
};

const createLease = object<CreateLease>(
  {
    ttlMs,
    labels,
    engineDigest: text(256),
    renderProfile,
    enablePdfViewer: bool,
    persona,
    stealth,
    humanize,
    egress,
    profileId: profileName,
    secretsOf: text(2_048),
    workspaceId: (raw) => (isValidId(raw) ? raw : undefined),
    extensionIds: map(
      list((raw) => (isValidId(raw) ? raw : undefined), 8),
      (ids) => [...new Set(ids)],
    ),
  },
  { required: ["ttlMs"] },
);

export const decodeCreateLease = (raw: unknown): DecodeResult<CreateLease> => decode(createLease, raw);
export const decodeLabels = (raw: unknown): DecodeResult<Record<string, string>> => decode(labels, raw);

/** `?label=key=value` (or `key:value`), repeatable. */
export function decodeLabelFilters(query: URLSearchParams): DecodeResult<[string, string][]> {
  const label: Check<[string, string]> = (raw) => {
    const [, key, value = ""] =
      /^([^:=]+)[:=](.*)$/s.exec(String(raw)) ?? refuse("invalid_labels:expected_key_value");
    return labels({ [key ?? ""]: value }) && [key ?? "", value];
  };
  return decode(list(label, Number.POSITIVE_INFINITY), query.getAll("label"));
}
