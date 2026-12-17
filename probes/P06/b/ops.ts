// Alternative B: typed implementations carry their own descriptors. Clients are handwritten and checked against these.
import type { Contract, Ctx, Field, Handler } from "../shared/server.ts";

type FieldDesc = { type: "string" | "integer"; optional?: true; since?: string; enum?: readonly string[] };
type Val<F extends FieldDesc> = F["enum"] extends readonly (infer E)[] ? E : F["type"] extends "integer" ? number : string;
type Args<I extends Record<string, FieldDesc>> = { [K in keyof I as I[K]["optional"] extends true ? never : K]: Val<I[K]> } & {
  [K in keyof I as I[K]["optional"] extends true ? K : never]?: Val<I[K]>;
};
type Desc<I> = { since: string; rights: readonly string[]; mcp: boolean; stream?: true; creates?: true; input: I };

function op<const I extends Record<string, FieldDesc>, O>(d: Desc<I>, handler: (ctx: Ctx & { args: Args<I> }) => O) {
  return { ...d, handler };
}

const session = { type: "string" } as const;

export const ops = {
  create: op({ since: "1.0", rights: ["session:create"], mcp: true, creates: true, input: { url: { type: "string" } } }, async ({ engine, session, args }) => {
    await engine.create(session, args.url);
    return { session };
  }),
  snapshot: op({ since: "1.0", rights: ["session:read"], mcp: true, input: { session } }, ({ engine, session }) => engine.snapshot(session)),
  act: op({ since: "1.0", rights: ["session:write"], mcp: true, input: { session, ref: { type: "string" }, action: { type: "string", enum: ["click"] } } }, async ({ engine, session, args }) => {
    engine.requireAgentControl(session);
    return engine.act(session, args.ref, args.action);
  }),
  upload: op(
    { since: "1.0", rights: ["session:write"], mcp: false, input: { session, ref: { type: "string" }, name: { type: "string" }, data_b64: { type: "string" } } },
    async ({ engine, session, args }) => {
      engine.requireAgentControl(session);
      return engine.upload(session, args.ref, args.name, Buffer.from(args.data_b64, "base64"));
    },
  ),
  handoff: op(
    { since: "1.0", rights: ["session:control"], mcp: true, input: { session, to: { type: "string", enum: ["agent", "human"] }, reason: { type: "string", optional: true, since: "1.1" } } },
    async ({ engine, session, args }) => engine.handoff(session, args.to, args.reason),
  ),
  watch: op(
    { since: "1.0", rights: ["session:read"], mcp: true, stream: true, input: { session, after: { type: "integer" }, limit: { type: "integer" }, wait_ms: { type: "integer" } } },
    ({ engine, session, args }) => engine.watch(session, args.after, args.limit, args.wait_ms),
  ),
  close: op({ since: "1.0", rights: ["session:create"], mcp: true, input: { session } }, ({ engine, session }) => engine.close(session)),
};

export type OpName = keyof typeof ops;
export type Input<K extends OpName> = Parameters<(typeof ops)[K]["handler"]>[0]["args"];
type R<K extends OpName> = ReturnType<(typeof ops)[K]["handler"]>;
export type Output<K extends OpName> = R<K> extends AsyncIterable<infer E> ? E[] : Awaited<R<K>>;

export const errors = {
  unauthenticated: { status: 401, retryable: false },
  forbidden: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  unknown_op: { status: 404, retryable: false },
  invalid_argument: { status: 400, retryable: false },
  version_unsupported: { status: 426, retryable: false },
  control_held: { status: 409, retryable: true },
  stale_ref: { status: 409, retryable: false },
  internal: { status: 500, retryable: true },
};

export const VERSION = "1.1";
export const MIN_CLIENT = "1.0";

export function descriptors() {
  return Object.entries(ops).map(([name, o]) => ({
    name,
    since: o.since,
    rights: o.rights,
    mcp: o.mcp,
    stream: !!("stream" in o && o.stream),
    creates: !!("creates" in o && o.creates),
    fields: Object.entries(o.input as Record<string, FieldDesc>).map(([n, f]) => ({ name: n, type: f.type, optional: !!f.optional, since: f.since ?? o.since, enum: f.enum })) as Field[],
  }));
}

export const contract: Contract = {
  version: VERSION,
  minClient: MIN_CLIENT,
  errors,
  ops: new Map(descriptors().map((d) => [d.name, { ...d, handler: ops[d.name as OpName].handler as unknown as Handler }])),
};
