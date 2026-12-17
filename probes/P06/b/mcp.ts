// Alternative B: handwritten MCP tool list (declared subset). TOOLS is checked by check.ts.
import { mcpServe } from "../shared/mcp.ts";

const s = { type: "string" };
const i = { type: "integer" };
const obj = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
export const TOOLS = [
  { name: "create", stream: false, inputSchema: obj({ url: s }) },
  { name: "snapshot", stream: false, inputSchema: obj({ session: s }) },
  { name: "act", stream: false, inputSchema: obj({ session: s, ref: s, action: { type: "string", enum: ["click"] } }) },
  { name: "handoff", stream: false, inputSchema: obj({ session: s, to: { type: "string", enum: ["agent", "human"] }, reason: s }, ["session", "to"]) },
  { name: "watch", stream: true, inputSchema: obj({ session: s, after: i, limit: i, wait_ms: i }) },
  { name: "close", stream: false, inputSchema: obj({ session: s }) },
];

if (import.meta.main) await mcpServe(TOOLS, "1.1", async () => (await import("./ops.ts")).contract);
