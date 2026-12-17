// MCP stdio loop shared by both alternatives. Each alternative supplies its declared tool list.
import { createInterface } from "node:readline";
import { BjError, http, local, type Transport } from "./rt.ts";
import { inproc, type Contract } from "./server.ts";

type Tool = { name: string; stream: boolean; inputSchema: object };

export async function mcpServe(tools: Tool[], version: string, loadContract: () => Promise<Contract>) {
  let t: Transport;
  let close = () => {};
  if (process.env.BJ_URL) t = http(process.env.BJ_URL, process.env.BJ_TOKEN!, version);
  else {
    const contract = await loadContract();
    const s = inproc({ contract, keysPath: process.env.BJ_KEYS!, auditPath: process.env.BJ_AUDIT! });
    t = local(s.invoke, process.env.BJ_TOKEN!, version, contract.errors);
    close = s.close;
  }
  const reply = (id: unknown, body: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line) as { id?: unknown; method: string; params?: any };
    if (msg.method === "initialize")
      reply(msg.id, { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "belljar-p06", version } } });
    else if (msg.method === "tools/list") reply(msg.id, { result: { tools: tools.map(({ name, inputSchema }) => ({ name, inputSchema })) } });
    else if (msg.method === "tools/call") {
      const tool = tools.find((x) => x.name === msg.params.name);
      try {
        if (!tool) throw new BjError("unknown_op", `no tool ${msg.params.name}`, false);
        const out = await t(tool.name, msg.params.arguments ?? {}, tool.stream);
        const structuredContent = tool.stream ? { events: out } : out;
        reply(msg.id, { result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } });
      } catch (e) {
        const err = e instanceof BjError ? e : new BjError("internal", String(e), true);
        const structuredContent = { error: { code: err.code, retryable: err.retryable } };
        reply(msg.id, { result: { isError: true, content: [{ type: "text", text: err.message }], structuredContent } });
      }
    } else if (msg.id !== undefined) reply(msg.id, { error: { code: -32601, message: "method not found" } });
  }
  close();
  process.exit(0);
}
