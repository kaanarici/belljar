// Alternative A: handlers only. Rights, schemas, versions and exposure come from catalog.ts.
import type { Handlers } from "./gen/types.ts";

export const handlers = {
  create: async ({ engine, session, args }) => (await engine.create(session, args.url), { session }),
  snapshot: ({ engine, session }) => engine.snapshot(session),
  act: async ({ engine, session, args }) => (engine.requireAgentControl(session), engine.act(session, args.ref, args.action)),
  upload: async ({ engine, session, args }) => (engine.requireAgentControl(session), engine.upload(session, args.ref, args.name, Buffer.from(args.data_b64, "base64"))),
  handoff: async ({ engine, session, args }) => engine.handoff(session, args.to, args.reason),
  watch: ({ engine, session, args }) => engine.watch(session, args.after, args.limit, args.wait_ms),
  close: ({ engine, session }) => engine.close(session),
} satisfies Handlers;
