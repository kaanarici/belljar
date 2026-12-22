// SPDX-License-Identifier: Apache-2.0
import { isValidExtensionId, isValidWorkspaceId } from "./artifact-types.ts";
import type { StrippableResourceType } from "./egress-policy.ts";
import {
  type CreateLease,
  type CreateLeaseEgress,
  checkAllowedKeys,
  type DecodeResult,
  fail,
  isNonEmptyStr,
  isNumIn,
  isPlainObject,
  isStringArray,
  WIRE_LIMITS,
} from "./http-types.ts";
import {
  decodeHumanizeInput,
  decodePersonaInput,
  decodeRenderProfile,
  decodeStealthInput,
} from "./render-profile-decoder.ts";
import { sessionTooLong } from "./state-machine.ts";
import { isValidEngineLabel } from "./sticky-fingerprint.ts";

export { decodeHumanizeInput, decodePersonaInput, decodeRenderProfile, decodeStealthInput };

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
const EGRESS_KEYS = new Set([
  "allowedOrigins",
  "allowPublicInternet",
  "allowLoopbackOrigins",
  "followOffsiteRedirects",
  "stripResourceTypes",
  "maxBytes",
  "readOnly",
]);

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
  if (!isNumIn(raw.ttlMs, WIRE_LIMITS.MIN_TTL_MS, WIRE_LIMITS.MAX_TTL_MS))
    return fail("invalid_ttlMs", typeof raw.ttlMs === "number" ? sessionTooLong(raw.ttlMs) : undefined);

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
    const rp = decodeRenderProfile(raw.renderProfile);
    if (!rp.ok) return rp;
    out.renderProfile = rp.value;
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
