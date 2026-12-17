// Alternative A: build the dispatcher contract from the catalog. A catalog op without a handler fails at load.
import type { Contract, Handler } from "../shared/server.ts";
import { catalog, type Catalog } from "./catalog.ts";
import { handlers } from "./handlers.ts";

const ops: Contract["ops"] = new Map();
for (const [name, op] of Object.entries(catalog.ops as Catalog["ops"])) {
  const handler = (handlers as unknown as Record<string, Handler | undefined>)[name];
  if (!handler) throw new Error(`catalog op ${name} has no handler`);
  const fields = Object.entries(op.input).map(([n, f]) => ({ name: n, type: f.type, optional: f.optional, since: f.since ?? op.since, enum: f.enum }));
  ops.set(name, { name, since: op.since, rights: op.rights, stream: !!op.stream, creates: !!op.creates, mcp: op.mcp, fields, handler });
}
export const contract: Contract = { version: catalog.version, minClient: catalog.minClient, errors: catalog.errors, ops };
