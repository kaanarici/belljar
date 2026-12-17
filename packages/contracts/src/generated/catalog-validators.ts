// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts. Do not edit.
import {
  type CatalogErrorCode,
  type CatalogFieldSpec,
  compareCatalogVersion,
  negotiateCatalogVersion,
  OPERATION_CATALOG,
} from "../catalog.ts";
import type { CatalogInputMap, CatalogOpName } from "./catalog-types.ts";

export type CatalogValidationResult<T> =
  | { readonly ok: true; readonly value: T; readonly version: string }
  | { readonly ok: false; readonly code: CatalogErrorCode; readonly reason: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateField(op: string, name: string, spec: CatalogFieldSpec, raw: unknown): string | null {
  if (spec.type === "string") {
    if (typeof raw !== "string") return `${op}.${name}_must_be_string`;
    if (spec.maxLength !== undefined && raw.length > spec.maxLength) {
      return `${op}.${name}_exceeds_max_length`;
    }
    if (spec.enum && !spec.enum.includes(raw)) return `${op}.${name}_invalid_enum`;
    return null;
  }
  if (spec.type === "boolean") {
    return typeof raw === "boolean" ? null : `${op}.${name}_must_be_boolean`;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) return `${op}.${name}_must_be_integer`;
  if (spec.min !== undefined && raw < spec.min) return `${op}.${name}_below_min`;
  if (spec.max !== undefined && raw > spec.max) return `${op}.${name}_above_max`;
  return null;
}

export function validateCatalogOpInput<K extends CatalogOpName>(
  op: K,
  raw: unknown,
  clientVersion: string = "1.1",
): CatalogValidationResult<CatalogInputMap[K]> {
  const ver = negotiateCatalogVersion(clientVersion, OPERATION_CATALOG.minClient, OPERATION_CATALOG.version);
  if (!ver.ok) return { ok: false, code: ver.code, reason: ver.reason };
  const opSpec = OPERATION_CATALOG.ops[op];
  if (!opSpec || compareCatalogVersion(opSpec.since, ver.version) > 0) {
    return { ok: false, code: "unknown_op", reason: `op_${op}_unavailable_in_${ver.version}` };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_argument", reason: `${op}_args_must_be_object` };
  }
  const fields = opSpec.input as Readonly<Record<string, CatalogFieldSpec>>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === undefined) continue;
    const spec = fields[key];
    if (!spec || compareCatalogVersion(spec.since ?? opSpec.since, ver.version) > 0) {
      return { ok: false, code: "invalid_argument", reason: `unknown_field:${op}.${key}` };
    }
    const err = validateField(op, key, spec, val);
    if (err) return { ok: false, code: "invalid_argument", reason: err };
    cleaned[key] = val;
  }
  for (const [key, spec] of Object.entries(fields)) {
    if (compareCatalogVersion(spec.since ?? opSpec.since, ver.version) > 0) continue;
    if (!spec.optional && cleaned[key] === undefined) {
      return { ok: false, code: "invalid_argument", reason: `missing_field:${op}.${key}` };
    }
  }
  return { ok: true, value: cleaned as CatalogInputMap[K], version: ver.version };
}
