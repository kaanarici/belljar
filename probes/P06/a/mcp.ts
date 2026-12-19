// Alternative A: MCP server over stdio. Tools = generated declared subset; each maps 1:1 onto a catalog op.
import { mcpServe } from "../shared/mcp.ts";
import { catalog } from "./catalog.ts";
import tools from "./gen/mcp.json";

await mcpServe(tools, catalog.version, async () => (await import("./contract.ts")).contract);
