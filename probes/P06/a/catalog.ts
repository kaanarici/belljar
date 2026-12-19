// Alternative A: the catalog is the only source of truth. Server types, TS/Python/Go clients, CLI and MCP are generated.
export const catalog = {
  version: "1.1",
  minClient: "1.0",
  errors: {
    unauthenticated: { status: 401, retryable: false },
    forbidden: { status: 403, retryable: false },
    not_found: { status: 404, retryable: false },
    unknown_op: { status: 404, retryable: false },
    invalid_argument: { status: 400, retryable: false },
    version_unsupported: { status: 426, retryable: false },
    control_held: { status: 409, retryable: true },
    stale_ref: { status: 409, retryable: false },
    internal: { status: 500, retryable: true },
  },
  ops: {
    create: { since: "1.0", rights: ["session:create"], creates: true, mcp: true, input: { url: { type: "string" } }, output: { session: "string" } },
    snapshot: { since: "1.0", rights: ["session:read"], mcp: true, input: { session: { type: "string" } }, output: { url: "string", title: "string", elements: "array", revision: "integer" } },
    act: { since: "1.0", rights: ["session:write"], mcp: true, input: { session: { type: "string" }, ref: { type: "string" }, action: { type: "string", enum: ["click"] } }, output: { revision: "integer" } },
    upload: { since: "1.0", rights: ["session:write"], mcp: false, input: { session: { type: "string" }, ref: { type: "string" }, name: { type: "string" }, data_b64: { type: "string", cli: "file" } }, output: { bytes: "integer", sha256: "string", revision: "integer" } },
    handoff: { since: "1.0", rights: ["session:control"], mcp: true, input: { session: { type: "string" }, to: { type: "string", enum: ["agent", "human"] }, reason: { type: "string", optional: true, since: "1.1" } }, output: { controller: "string", epoch: "integer" } },
    watch: { since: "1.0", rights: ["session:read"], mcp: true, stream: true, input: { session: { type: "string" }, after: { type: "integer" }, limit: { type: "integer" }, wait_ms: { type: "integer" } }, output: { seq: "integer", type: "string", data: "object" } },
    close: { since: "1.0", rights: ["session:create"], mcp: true, input: { session: { type: "string" } }, output: { closed: "boolean" } },
  },
} as const satisfies Catalog;

export type FieldSpec = { type: "string" | "integer"; optional?: boolean; since?: string; enum?: readonly string[]; cli?: "file" };
export type OpDef = { since: string; rights: readonly string[]; mcp: boolean; creates?: boolean; stream?: boolean; input: Record<string, FieldSpec>; output: Record<string, string> };
export type Catalog = { version: string; minClient: string; errors: Record<string, { status: number; retryable: boolean }>; ops: Record<string, OpDef> };
