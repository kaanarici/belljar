// Contract-agnostic dispatcher + transport. Both alternatives hand it a Contract; nothing here knows op names.
// Roles: inproc (tier 0, same process), all (tier 0 ephemeral / tier 1), control + node (tier 3 fleet).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Engine, OpError } from "./engine.ts";

export type Field = { name: string; type: "string" | "integer"; optional?: boolean; since: string; enum?: readonly string[] };
export type Ctx = { engine: Engine; session: string; project: string; args: Record<string, any> };
export type Handler = (ctx: Ctx) => Promise<unknown> | AsyncIterable<unknown>;
export type OpSpec = { name: string; since: string; rights: readonly string[]; stream: boolean; creates: boolean; mcp: boolean; fields: Field[]; handler: Handler };
export type Contract = { version: string; minClient: string; errors: Record<string, { status: number; retryable: boolean }>; ops: Map<string, OpSpec> };

export type OpRequest = { op: string; args: Record<string, any>; token?: string; version?: string };
type Key = { id: string; token: string; project: string; rights: string[]; expires: number };

const ver = (v: string) => v.split(".").map(Number) as [number, number];
const cmp = (a: string, b: string) => {
  const [a1, a2] = ver(a);
  const [b1, b2] = ver(b);
  return a1 - b1 || a2 - b2;
};

export function loadKeys(path: string): Key[] {
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`${path} must be 0600`);
  return JSON.parse(readFileSync(path, "utf8")).keys;
}

// Session directory: local map (tiers 0/1) or one-file-per-session shared dir (fleet stand-in for Postgres).
class Directory {
  private local = new Map<string, { project: string; node: number }>();
  constructor(private dir?: string) {
    if (dir) mkdirSync(dir, { recursive: true });
  }
  get(id: string) {
    if (!this.dir) return this.local.get(id);
    const p = join(this.dir, `${id.replace(/[^a-z0-9]/gi, "")}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as { project: string; node: number }) : undefined;
  }
  put(id: string, v: { project: string; node: number }) {
    if (!this.dir) return void this.local.set(id, v);
    const p = join(this.dir, `${id}.json`);
    writeFileSync(`${p}.tmp`, JSON.stringify(v));
    renameSync(`${p}.tmp`, p);
  }
}

export type DispatchOpts = { contract: Contract; keysPath: string; auditPath: string; directory?: string; nodes?: string[]; secret?: string };

export class Dispatcher {
  readonly engine = new Engine();
  private dir: Directory;
  constructor(readonly o: DispatchOpts) {
    this.dir = new Directory(o.directory);
  }

  audit(entry: Record<string, unknown>) {
    appendFileSync(this.o.auditPath, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  }

  // Version negotiation, auth, rights-before-lookup, validation, project isolation. Returns the result or throws OpError.
  async invoke(req: OpRequest): Promise<unknown> {
    const c = this.o.contract;
    let key: Key | undefined;
    try {
      const v = req.version ?? "";
      if (!/^\d+\.\d+$/.test(v) || cmp(v, c.minClient) < 0 || cmp(v, c.version) > 0)
        throw new OpError("version_unsupported", `client ${v || "?"} unsupported; server speaks ${c.minClient}..${c.version}`);
      key = loadKeys(this.o.keysPath).find((k) => k.token === req.token);
      if (!key || key.expires < Date.now()) throw new OpError("unauthenticated", "missing, unknown or expired credential");
      const spec = c.ops.get(req.op);
      if (!spec || cmp(spec.since, v) > 0) throw new OpError("unknown_op", `operation ${req.op} not in ${v}`);
      for (const r of spec.rights) if (!key.rights.includes(r)) throw new OpError("forbidden", `${req.op} requires ${r}`);
      const args = req.args ?? {};
      for (const name of Object.keys(args)) {
        const f = spec.fields.find((x) => x.name === name);
        if (!f || cmp(f.since, v) > 0) throw new OpError("invalid_argument", `unknown field ${req.op}.${name} for ${v}`);
      }
      for (const f of spec.fields) {
        const val = args[f.name];
        if (val === undefined) {
          if (!f.optional) throw new OpError("invalid_argument", `missing ${req.op}.${f.name}`);
          continue;
        }
        const ok = f.type === "integer" ? Number.isInteger(val) : typeof val === "string";
        if (!ok || (f.enum && !f.enum.includes(val))) throw new OpError("invalid_argument", `bad ${req.op}.${f.name}`);
      }
      let session = String(args.session ?? "");
      let node = 0;
      if (spec.creates) {
        session = `s${randomBytes(6).toString("hex")}`;
        node = this.o.nodes ? Number.parseInt(session.slice(1, 5), 16) % this.o.nodes.length : 0;
        this.dir.put(session, { project: key.project, node });
      } else {
        const meta = this.dir.get(session);
        if (!meta || meta.project !== key.project) throw new OpError("not_found", `session ${session} not found`);
        node = meta.node;
      }
      this.audit({ key: key.id, op: req.op, session, decision: "allow" });
      if (this.o.nodes) return forward(this.o.nodes[node]!, this.o.secret!, { op: req.op, session, project: key.project, args, stream: spec.stream });
      return spec.handler({ engine: this.engine, session, project: key.project, args });
    } catch (e) {
      const err = e instanceof OpError ? e : new OpError("internal", String(e));
      if (err.code !== "internal") this.audit({ key: key?.id ?? null, op: req.op, decision: "deny", code: err.code });
      (err as any).audited = true;
      throw err;
    }
  }

  authorizeUpgrade(token: string | undefined, session: string): Key {
    const key = loadKeys(this.o.keysPath).find((k) => k.token === token);
    const meta = this.dir.get(session);
    if (!key || key.expires < Date.now() || !key.rights.includes("session:control") || !meta || meta.project !== key.project) {
      this.audit({ key: key?.id ?? null, op: "cdp.upgrade", session, decision: "deny", code: "forbidden" });
      throw Object.assign(new OpError("forbidden"), { audited: true });
    }
    this.audit({ key: key.id, op: "cdp.upgrade", session, decision: "allow" });
    return key;
  }

  nodeOf(session: string): number {
    return this.dir.get(session)?.node ?? 0;
  }
}

// ---- internal grants (control -> node) ----
type Grant = { op: string; session: string; project: string; args: Record<string, any>; stream: boolean; exp: number };
const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

async function forward(node: string, secret: string, g: Omit<Grant, "exp">): Promise<unknown> {
  const body = JSON.stringify({ ...g, exp: Date.now() + 30_000 });
  const res = await fetch(`${node}/internal/exec`, { method: "POST", body, headers: { "bj-grant": sign(secret, body) } });
  if (!res.ok) {
    const { error } = (await res.json()) as { error: { code: string; message: string } };
    throw new OpError(error.code, error.message);
  }
  if (!g.stream) return res.json();
  return parseNdjson(res.body!);
}

export async function* parseNdjson(body: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

function verifyGrant(secret: string, body: string, mac: string | null): Grant {
  const want = Buffer.from(sign(secret, body));
  const got = Buffer.from(mac ?? "");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new OpError("unauthenticated", "bad internal grant");
  const g = JSON.parse(body) as Grant;
  if (g.exp < Date.now()) throw new OpError("unauthenticated", "expired internal grant");
  return g;
}

// ---- HTTP ----
function errorResponse(c: Contract, e: unknown): Response {
  const err = e instanceof OpError ? e : new OpError("internal", String(e));
  const meta = c.errors[err.code] ?? { status: 500, retryable: true };
  return Response.json({ error: { code: err.code, message: err.message, retryable: meta.retryable } }, { status: meta.status });
}

function streamResponse(it: AsyncIterable<unknown>): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(ctrl) {
        try {
          for await (const ev of it) ctrl.enqueue(enc.encode(`${JSON.stringify(ev)}\n`));
        } catch (e) {
          ctrl.enqueue(enc.encode(`${JSON.stringify({ error: { code: e instanceof OpError ? e.code : "internal", message: String(e) } })}\n`));
        }
        ctrl.close();
      },
    }),
    { headers: { "content-type": "application/x-ndjson" } },
  );
}

const isStream = (x: unknown): x is AsyncIterable<unknown> => !!x && typeof (x as any)[Symbol.asyncIterator] === "function";

function localOnly(req: Request, port: number): boolean {
  const ok = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origin = req.headers.get("origin");
  return ok.has(req.headers.get("host") ?? "") && (!origin || ok.has(origin.replace(/^http:\/\//, "")));
}

type WsData = { kind: "cdp"; upstream?: WebSocket; pending: string[] };

export function serve(role: "all" | "control" | "node", o: DispatchOpts) {
  const d = new Dispatcher(o);
  const c = o.contract;
  const server: ReturnType<typeof Bun.serve<WsData, any>> = Bun.serve<WsData, any>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
      try {
        if (role === "node") {
          const body = url.pathname.startsWith("/internal/cdp/") ? JSON.stringify({ session: url.pathname.slice(14), exp: Number(url.searchParams.get("exp")) }) : await req.text();
          const g = verifyGrant(o.secret!, body, req.headers.get("bj-grant"));
          if (url.pathname.startsWith("/internal/cdp/")) return srv.upgrade(req, { data: { kind: "cdp", pending: [] } }) ? undefined : new Response("upgrade failed", { status: 400 });
          const out = await c.ops.get(g.op)!.handler({ engine: d.engine, session: g.session, project: g.project, args: g.args });
          return isStream(out) ? streamResponse(out) : Response.json(out);
        }
        if (!localOnly(req, server.port!)) throw new OpError("forbidden", "host or origin not allowed");
        if (url.pathname === "/v1/version") return Response.json({ version: c.version, min: c.minClient });
        const cdp = url.pathname.match(/^\/v1\/sessions\/([a-z0-9]+)\/cdp$/);
        if (cdp) {
          d.authorizeUpgrade(token, cdp[1]!);
          const data: WsData = { kind: "cdp", pending: [] };
          if (role === "control") {
            const exp = Date.now() + 30_000;
            const g = sign(o.secret!, JSON.stringify({ session: cdp[1], exp }));
            const up = new WebSocket(`${o.nodes![d.nodeOf(cdp[1]!)]!.replace("http", "ws")}/internal/cdp/${cdp[1]}?exp=${exp}`, { headers: { "bj-grant": g } } as any);
            data.upstream = up;
          }
          return srv.upgrade(req, { data }) ? undefined : new Response("upgrade failed", { status: 400 });
        }
        const op = url.pathname.match(/^\/v1\/ops\/([a-z_]+)$/)?.[1];
        if (!op || req.method !== "POST") throw new OpError("unknown_op", url.pathname);
        const out = await d.invoke({ op, args: (await req.json()) as any, token, version: req.headers.get("bj-version") ?? undefined });
        return isStream(out) ? streamResponse(out) : Response.json(out);
      } catch (e) {
        if (e instanceof OpError && !(e as any).audited) d.audit({ key: null, op: url.pathname, decision: "deny", code: e.code, role });
        return errorResponse(c, e);
      }
    },
    websocket: {
      open(ws) {
        const up = ws.data.upstream;
        if (!up) return;
        up.onmessage = (m) => ws.send(String(m.data));
        up.onopen = () => {
          for (const p of ws.data.pending) up.send(p);
          ws.data.pending = [];
        };
        up.onclose = () => ws.close();
      },
      message(ws, msg) {
        const text = String(msg);
        const up = ws.data.upstream;
        if (up) return up.readyState === WebSocket.OPEN ? up.send(text) : void ws.data.pending.push(text);
        d.engine.cdp().sendRaw(JSON.parse(text), (m) => ws.send(JSON.stringify(m)));
      },
      close(ws) {
        ws.data.upstream?.close();
      },
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => (server.stop(true), d.engine.shutdown()) };
}

// In-process: the same Dispatcher, no transport.
export function inproc(o: DispatchOpts) {
  const d = new Dispatcher(o);
  return {
    invoke: (req: OpRequest) => d.invoke(req),
    close: () => d.engine.shutdown(),
  };
}

// CLI entry: bun shared/server.ts <alt> <role> <keys> <audit> [directory nodes secretFile]
if (import.meta.main) {
  const [alt, role, keysPath, auditPath, directory, nodes, secretFile] = process.argv.slice(2) as string[];
  const { contract } = (await import(`../${alt}/contract.ts`)) as { contract: Contract };
  const secret = secretFile ? readFileSync(secretFile, "utf8").trim() : undefined;
  const s = serve(role as "all" | "control" | "node", {
    contract,
    keysPath: keysPath!,
    auditPath: auditPath!,
    directory: directory || undefined,
    nodes: nodes ? nodes.split(",") : undefined,
    secret,
  });
  process.stdout.write(`READY ${s.url}\n`);
  process.stdin.on("end", () => (s.stop(), process.exit(0)));
  process.stdin.resume();
  process.on("SIGTERM", () => (s.stop(), process.exit(0)));
}
