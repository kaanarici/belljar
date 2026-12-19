// SPDX-License-Identifier: Apache-2.0
// GENERATED from packages/contracts/src/catalog.ts. Do not edit.
import type { CatalogInputMap, CatalogOpName } from "./catalog-types.ts";
import { validateCatalogOpInput } from "./catalog-validators.ts";

export interface CatalogCliFlagSpec {
  readonly field: string;
  readonly type: "string" | "integer" | "boolean";
  readonly cliType: "string" | "boolean";
}

export interface CatalogCliOpSpec {
  readonly op: CatalogOpName;
  readonly flags: Readonly<Record<string, CatalogCliFlagSpec>>;
}

export const CATALOG_CLI_SPECS: Readonly<Record<CatalogOpName, CatalogCliOpSpec>> = {
  snapshot: {
    op: "snapshot",
    flags: {
      "max-nodes": { field: "maxNodes", type: "integer", cliType: "string" },
      "max-text-length": { field: "maxTextLength", type: "integer", cliType: "string" },
      "include-text": { field: "includeText", type: "boolean", cliType: "boolean" },
      interactive: { field: "interactive", type: "boolean", cliType: "boolean" },
      diff: { field: "diff", type: "boolean", cliType: "boolean" },
      query: { field: "query", type: "string", cliType: "string" },
      "reset-diff": { field: "resetDiff", type: "boolean", cliType: "boolean" },
      "budget-tokens": { field: "budgetTokens", type: "integer", cliType: "string" },
      "read-only": { field: "readOnly", type: "boolean", cliType: "boolean" },
      search: { field: "search", type: "string", cliType: "string" },
      "context-lines": { field: "contextLines", type: "integer", cliType: "string" },
      "include-provenance": { field: "includeProvenance", type: "boolean", cliType: "boolean" },
    },
  },
  watch: {
    op: "watch",
    flags: {
      after: { field: "after", type: "integer", cliType: "string" },
      limit: { field: "limit", type: "integer", cliType: "string" },
      "wait-ms": { field: "waitMs", type: "integer", cliType: "string" },
      "poll-interval-ms": { field: "pollIntervalMs", type: "integer", cliType: "string" },
      "debounce-ms": { field: "debounceMs", type: "integer", cliType: "string" },
      query: { field: "query", type: "string", cliType: "string" },
      "budget-tokens": { field: "budgetTokens", type: "integer", cliType: "string" },
      interactive: { field: "interactive", type: "boolean", cliType: "boolean" },
    },
  },
};

export function catalogCliOptionMap(
  op: CatalogOpName,
): Record<string, { readonly type: "string" | "boolean" }> {
  const out: Record<string, { readonly type: "string" | "boolean" }> = {};
  for (const [flag, spec] of Object.entries(CATALOG_CLI_SPECS[op].flags)) {
    out[flag] = { type: spec.cliType };
  }
  return out;
}

export function parseCatalogCliInput<K extends CatalogOpName>(
  op: K,
  values: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly value: CatalogInputMap[K] }
  | { readonly ok: false; readonly reason: string } {
  const raw: Record<string, unknown> = {};
  for (const [flag, spec] of Object.entries(CATALOG_CLI_SPECS[op].flags)) {
    const val = values[flag];
    if (val === undefined) continue;
    if (spec.type === "boolean") {
      if (val === true) raw[spec.field] = true;
    } else if (spec.type === "integer") {
      if (typeof val !== "string" || !/^-?\d+$/.test(val.trim())) {
        return { ok: false, reason: `invalid_flag:--${flag}_must_be_integer` };
      }
      raw[spec.field] = Number.parseInt(val.trim(), 10);
    } else {
      if (typeof val !== "string") {
        return { ok: false, reason: `invalid_flag:--${flag}_must_be_string` };
      }
      const trimmed = val.trim();
      if (trimmed.length > 0) raw[spec.field] = trimmed;
    }
  }
  const validated = validateCatalogOpInput(op, raw);
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, value: validated.value };
}
