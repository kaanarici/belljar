import type { JsonSchemaSummary } from "@belljar/contracts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_RE = /^\d+$/;
const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;

const SAFE_REPLAY_HEADERS = new Set(["accept", "content-type", "accept-language"]);

export function inferJsonSchema(value: unknown, depth = 0): JsonSchemaSummary {
  if (depth > 8) return { type: "mixed" };
  if (value === null || value === undefined) return { type: "null", nullable: true };
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };

  if (Array.isArray(value)) {
    if (value.length === 0) return { type: "array", items: { type: "mixed" } };
    let itemSchema = inferJsonSchema(value[0], depth + 1);
    for (let i = 1; i < Math.min(value.length, 20); i++) {
      itemSchema = mergeSchemas(itemSchema, inferJsonSchema(value[i], depth + 1));
    }
    return { type: "array", items: itemSchema };
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const properties: Record<string, JsonSchemaSummary> = {};
    const required: string[] = [];
    for (const [k, v] of entries) {
      properties[k] = inferJsonSchema(v, depth + 1);
      if (v !== null && v !== undefined) required.push(k);
    }
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required: required.sort() } : {}),
    };
  }

  return { type: "mixed" };
}

export function mergeSchemas(a: JsonSchemaSummary, b: JsonSchemaSummary): JsonSchemaSummary {
  if (a.type === "null") return { ...b, nullable: true };
  if (b.type === "null") return { ...a, nullable: true };
  if (a.type !== b.type) {
    return { type: "mixed", ...(a.nullable || b.nullable ? { nullable: true } : {}) };
  }

  if (a.type === "array" && b.type === "array") {
    const items =
      a.items && b.items ? mergeSchemas(a.items, b.items) : (a.items ?? b.items ?? { type: "mixed" });
    return { type: "array", items, ...(a.nullable || b.nullable ? { nullable: true } : {}) };
  }

  if (a.type === "object" && b.type === "object") {
    const aProps = a.properties ?? {};
    const bProps = b.properties ?? {};
    const keys = new Set([...Object.keys(aProps), ...Object.keys(bProps)]);
    const properties: Record<string, JsonSchemaSummary> = {};
    for (const k of keys) {
      const aProp = aProps[k];
      const bProp = bProps[k];
      if (aProp && bProp) {
        properties[k] = mergeSchemas(aProp, bProp);
      } else {
        const single = aProp ?? bProp;
        if (single) {
          properties[k] = { ...single, nullable: true };
        }
      }
    }
    const aReq = new Set(a.required ?? []);
    const bReq = new Set(b.required ?? []);
    const required = [...aReq].filter((k) => bReq.has(k)).sort();
    return {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
      ...(a.nullable || b.nullable ? { nullable: true } : {}),
    };
  }

  return { ...a, ...(a.nullable || b.nullable ? { nullable: true } : {}) };
}

export function templatizePathname(pathname: string): { template: string; params: string[] } {
  const segments = pathname.split("/");
  const params: string[] = [];
  let paramCounter = 0;

  const templated = segments.map((seg, idx) => {
    if (!seg) return seg;
    if (UUID_RE.test(seg) || NUMERIC_ID_RE.test(seg) || LONG_HEX_RE.test(seg)) {
      const prev = segments[idx - 1]?.replace(/s$/, "").replace(/[^a-zA-Z0-9]/g, "") || "item";
      const baseName = UUID_RE.test(seg) ? `${prev}Uuid` : `${prev}Id`;
      const name = params.includes(baseName) ? `${baseName}${++paramCounter}` : baseName;
      params.push(name);
      return `{${name}}`;
    }
    return seg;
  });

  return { template: templated.join("/") || "/", params };
}

export function buildSafeReplayHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!SAFE_REPLAY_HEADERS.has(lower)) continue;
    if (value === "[REDACTED]") continue;
    out[lower] = value;
  }
  if (!out.accept) out.accept = "application/json";
  return out;
}
