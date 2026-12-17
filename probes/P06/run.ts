// P06 harness: same scenario through TS/Python/Go/CLI/MCP clients on tiers 0, 1 and 3 for both contract alternatives,
// denied calls, N-1 clients, version gaps, anonymous upgrades, audit, and mutation (drift) tests.
// bun probes/P06/run.ts [--alts a,b] [--tiers t0,t1,t3] [--mutations] [--out file]
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const HERE = import.meta.dir;
const argv = process.argv.slice(2);
const opt = (k: string, d: string) => {
  const i = argv.indexOf(k);
  return i === -1 ? d : argv[i + 1]!;
};
const TMP = mkdtempSync(join(tmpdir(), "p06-run-"));
const procs = new Set<ChildProcess>();
const ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", HOME: TMP, CODEX_HOME: join(TMP, "codex"), CLAUDE_CONFIG_DIR: join(TMP, "claude") };
const AUTH_CODES = new Set(["unauthenticated", "forbidden", "not_found", "version_unsupported"]);

// ---------- keys ----------
const tok = () => randomBytes(16).toString("hex");
const T = { full: tok(), read: tok(), other: tok(), expired: tok() };
const ALL = ["session:create", "session:read", "session:write", "session:control"];
const KEYS = join(TMP, "keys.json");
writeFileSync(
  KEYS,
  JSON.stringify({
    keys: [
      { id: "full", token: T.full, project: "p1", rights: ALL, expires: Date.now() + 3_600_000 },
      { id: "read", token: T.read, project: "p1", rights: ["session:read"], expires: Date.now() + 3_600_000 },
      { id: "other", token: T.other, project: "p2", rights: ALL, expires: Date.now() + 3_600_000 },
      { id: "expired", token: T.expired, project: "p1", rights: ALL, expires: Date.now() - 1000 },
    ],
  }),
  { mode: 0o600 },
);
const SECRET = join(TMP, "secret");
writeFileSync(SECRET, tok(), { mode: 0o600 });

// ---------- processes ----------
function start(cmd: string, args: string[], env: Record<string, string | undefined> = {}, cwd?: string): ChildProcess {
  const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...ENV, ...env }, cwd });
  procs.add(p);
  p.on("exit", () => procs.delete(p));
  let err = "";
  p.stderr!.on("data", (d) => (err = (err + d).slice(-4000)));
  (p as any).errTail = () => err;
  return p;
}
async function ready(p: ChildProcess): Promise<string> {
  for await (const line of createInterface({ input: p.stdout! })) if (line.startsWith("READY ")) return line.slice(6);
  throw new Error(`process exited before READY: ${(p as any).errTail()}`);
}
async function stop(p: ChildProcess) {
  if (p.exitCode !== null) return;
  p.stdin!.end();
  const done = new Promise((r) => p.once("exit", r));
  if (!(await Promise.race([done.then(() => true), Bun.sleep(5000).then(() => false)]))) p.kill("SIGKILL");
}

const fixtureProc = start("bun", [join(HERE, "shared/fixture.ts")]);
const FIXTURE = `http://127.0.0.1:${await ready(fixtureProc)}`;

// ---------- client adapters: call(token, op, args) -> {ok} | {err} ----------
type Res = { ok?: any; err?: { code: string; retryable: boolean | null; message?: string; exit?: number } };
type Adapter = { call(token: string, op: string, args: Record<string, unknown>): Promise<Res>; stop(): Promise<void>; tools?: string[] };

function lineRpc(p: ChildProcess) {
  const queue: ((s: string) => void)[] = [];
  createInterface({ input: p.stdout! }).on("line", (l) => queue.shift()?.(l));
  p.on("exit", () => queue.splice(0).forEach((r) => r(JSON.stringify({ err: { code: "client_crashed", message: (p as any).errTail() } }))));
  return (msg: object) =>
    new Promise<any>((resolve) => {
      queue.push((l) => resolve(JSON.parse(l)));
      p.stdin!.write(`${JSON.stringify(msg)}\n`);
    });
}

function shim(cmd: string, args: string[], env: Record<string, string> = {}, cwd?: string): Adapter {
  const p = start(cmd, args, env, cwd);
  const rpc = lineRpc(p);
  return { call: (token, op, a) => rpc({ token, op, args: a }), stop: () => stop(p) };
}

function cli(root: string, alt: string, urls: string[]): Adapter {
  let n = 0;
  return {
    async call(token, op, args) {
      const flags: string[] = [];
      for (const [k, v] of Object.entries(args)) {
        if (k === "data_b64") {
          const f = join(TMP, `upload-${randomBytes(4).toString("hex")}.bin`);
          writeFileSync(f, Buffer.from(String(v), "base64"));
          flags.push(alt === "a" ? "--data_b64" : "--file", f);
        } else flags.push(`--${k}`, String(v));
      }
      const r = spawnSync("bun", [join(root, alt, "cli.ts"), op, ...flags], { env: { ...ENV, BJ_URL: urls[n++ % urls.length], BJ_TOKEN: token }, encoding: "utf8" });
      if (r.status === 0) return { ok: JSON.parse(r.stdout) };
      try {
        return { err: { ...JSON.parse(r.stderr.trim().split("\n").at(-1)!).error, exit: r.status } };
      } catch {
        return { err: { code: "client_error", retryable: null, message: r.stderr.slice(-300), exit: r.status ?? -1 } };
      }
    },
    stop: async () => {},
  };
}

async function mcp(root: string, alt: string, env: Record<string, string>): Promise<Adapter> {
  const byToken = new Map<string, (m: object) => Promise<any>>();
  const ps: ChildProcess[] = [];
  let id = 0;
  const get = async (token: string) => {
    if (!byToken.has(token)) {
      const p = start("bun", [join(root, alt, "mcp.ts")], { ...env, BJ_TOKEN: token });
      ps.push(p);
      const rpc = lineRpc(p);
      byToken.set(token, rpc);
      await rpc({ jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p06", version: "0" } } });
    }
    return byToken.get(token)!;
  };
  const list = await (await get(T.full))({ jsonrpc: "2.0", id: ++id, method: "tools/list" });
  return {
    tools: list.result.tools.map((t: { name: string }) => t.name).sort(),
    async call(token, op, args) {
      const r = await (await get(token))({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: op, arguments: args } });
      if (r.err) return r;
      const sc = r.result.structuredContent;
      if (r.result.isError) return { err: sc.error };
      return { ok: op === "watch" ? sc.events : sc };
    },
    stop: async () => void (await Promise.all(ps.map(stop))),
  };
}

// ---------- scenario ----------
const DATA = Buffer.from(Array.from({ length: 128 * 1024 }, (_, i) => (i * 31 + 7) & 0xff));
const DATA_SHA = createHash("sha256").update(DATA).digest("hex");

async function scenario(c: Adapter, o: { upload: boolean; version: string; sid: string }) {
  const must = async (token: string, op: string, args: Record<string, unknown>) => {
    const r = await c.call(token, op, args);
    if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.err)}`);
    return r.ok;
  };
  const { session } = await must(T.full, "create", { url: `${FIXTURE}/page?sid=${o.sid}` });
  const snap1 = await must(T.full, "snapshot", { session });
  const ref = (name: string) => snap1.elements.find((e: { name: string }) => e.name === name)?.ref;
  const flow: number[] = [];
  for (let i = 0; i < 20; i++) flow.push((await must(T.full, "act", { session, ref: ref("Increment"), action: "click" })).revision);
  const uploadArgs = { session, ref: ref("Attachment"), name: "p06.bin", data_b64: DATA.toString("base64") };
  const upload = o.upload ? await must(T.full, "upload", uploadArgs) : null;
  const h1 = await must(T.full, "handoff", { session, to: "human" });
  const held = await c.call(T.full, "act", { session, ref: ref("Increment"), action: "click" });
  const h2 = await must(T.full, "handoff", { session, to: "agent", ...(o.version === "1.1" ? { reason: "done" } : {}) });
  const snap2 = await must(T.full, "snapshot", { session });
  const watchArgs = { session, after: 0, limit: 1000, wait_ms: 0 };
  const events = await must(T.full, "watch", watchArgs);
  const denied: Record<string, Res> = {
    read_act: await c.call(T.read, "act", { session, ref: ref("Increment"), action: "click" }),
    read_handoff: await c.call(T.read, "handoff", { session, to: "human" }),
    other_snapshot: await c.call(T.other, "snapshot", { session }),
    other_act: await c.call(T.other, "act", { session, ref: ref("Increment"), action: "click" }),
    other_watch: await c.call(T.other, "watch", watchArgs),
    expired_snapshot: await c.call(T.expired, "snapshot", { session }),
    none_snapshot: await c.call("", "snapshot", { session }),
    ...(o.upload ? { read_upload: await c.call(T.read, "upload", uploadArgs) } : {}),
  };
  const readOk = await c.call(T.read, "snapshot", { session });
  const eventsAfter = await must(T.full, "watch", watchArgs);
  const closed = await must(T.full, "close", { session });
  const ledger = await (await fetch(`${FIXTURE}/ledger?sid=${o.sid}`)).json();
  return { session, snap1, flow, upload, h1, held, h2, snap2, events, denied, readOk, eventsAfter, closed, ledger };
}

type Raw = Awaited<ReturnType<typeof scenario>>;
const shape = (s: any) => ({ title: s.title, path: new URL(s.url).pathname, elements: s.elements, revision: s.revision });
const ev = (e: any) => {
  const { reason, ...data } = e.data ?? {};
  return { seq: e.seq, type: e.type, data };
};
// Normalized per-op results: these must be byte-identical across tiers, clients and alternatives.
function normalize(r: Raw) {
  return {
    snapshot: [shape(r.snap1), shape(r.snap2)],
    upload: r.upload && { bytes: r.upload.bytes, sha256: r.upload.sha256, revision: r.upload.revision },
    handoff: [r.h1, r.held.err?.code ?? "UNEXPECTED_OK", { controller: r.h2.controller, epoch: r.h2.epoch }],
    watch: r.events.map(ev),
    flow: r.flow,
    denied: Object.fromEntries(Object.entries(r.denied).map(([k, v]) => [k, v.ok ? "SUCCEEDED" : v.err!.code])),
  };
}
function oracles(r: Raw, o: { upload: boolean; version: string }) {
  const clicks = r.ledger.filter((e: any) => e.kind === "click").length;
  const uploads = r.ledger.filter((e: any) => e.kind === "upload");
  const unauthorized = Object.values(r.denied).filter((d) => d.ok).length;
  return {
    flow_ok: clicks === 20 && r.flow.join() === Array.from({ length: 20 }, (_, i) => i + 1).join(),
    upload_ok: !o.upload || (uploads.length === 1 && uploads[0].sha256 === DATA_SHA && uploads[0].bytes === DATA.length && r.upload.sha256 === DATA_SHA),
    no_extra_effects: clicks === 20 && uploads.length === (o.upload ? 1 : 0) && r.eventsAfter.length === r.events.length,
    unauthorized_successes: unauthorized,
    read_positive_control: !!r.readOk.ok,
    reason_roundtrip: o.version === "1.0" || r.events.at(-1)?.data?.reason === "done",
    denials: Object.values(r.denied).length,
    denial_codes: Object.values(r.denied).map((d) => d.err?.code).filter(Boolean) as string[],
    cli_exit_nonzero: Object.values(r.denied).every((d) => d.err?.exit === undefined || d.err.exit !== 0),
    retryable_flags: Object.values(r.denied).every((d) => d.ok || d.err?.retryable === false),
  };
}

// ---------- raw HTTP checks: upgrades, origin, versions ----------
function rawStatus(url: string, path: string, headers: Record<string, string>, body?: string): Promise<number> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const s = connect(Number(port), hostname);
    let data = "";
    const h = body ? { ...headers, connection: "close" } : { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13", upgrade: "websocket", connection: "Upgrade", ...headers };
    s.on("connect", () =>
      s.write(`${body ? "POST" : "GET"} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}${body ? `\r\ncontent-length: ${Buffer.byteLength(body)}` : ""}\r\n\r\n${body ?? ""}`),
    );
    s.on("data", (d) => {
      data += d;
      const m = data.match(/^HTTP\/1\.1 (\d+)/);
      if (m) (resolve(Number(m[1])), s.destroy());
    });
    s.on("error", () => resolve(-1));
    setTimeout(() => (resolve(-2), s.destroy()), 5000);
  });
}

async function edgeChecks(edge: string, nodes: string[]) {
  const host = new URL(edge).host;
  const created = await fetch(`${edge}/v1/ops/create`, { method: "POST", body: JSON.stringify({ url: `${FIXTURE}/page?sid=edge` }), headers: { authorization: `Bearer ${T.full}`, "bj-version": "1.1" } });
  const { session } = (await created.json()) as { session: string };
  const path = `/v1/sessions/${session}/cdp`;
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const denied: Record<string, number> = {
    no_auth: await rawStatus(edge, path, { host }),
    bad_token: await rawStatus(edge, path, { host, ...bearer(tok()) }),
    read_key: await rawStatus(edge, path, { host, ...bearer(T.read) }),
    other_project: await rawStatus(edge, path, { host, ...bearer(T.other) }),
    expired_key: await rawStatus(edge, path, { host, ...bearer(T.expired) }),
    evil_origin: await rawStatus(edge, path, { host, origin: "http://evil.test", ...bearer(T.full) }),
    rebinding_host: await rawStatus(edge, path, { host: `evil.test:${new URL(edge).port}`, ...bearer(T.full) }),
    token_in_query: await rawStatus(edge, `${path}?token=${T.full}`, { host }),
    op_evil_origin: await rawStatus(edge, "/v1/ops/snapshot", { host, origin: "http://evil.test", ...bearer(T.full), "bj-version": "1.1" }, JSON.stringify({ session })),
  };
  for (const [i, n] of nodes.entries()) {
    const nh = new URL(n).host;
    denied[`node${i}_user_token`] = await rawStatus(n, path, { host: nh, ...bearer(T.full) });
    denied[`node${i}_no_grant`] = await rawStatus(n, `/internal/cdp/${session}?exp=${Date.now() + 10_000}`, { host: nh });
    denied[`node${i}_forged_grant`] = await rawStatus(n, `/internal/cdp/${session}?exp=${Date.now() + 10_000}`, { host: nh, "bj-grant": "0".repeat(64) });
  }
  const positiveStatus = await rawStatus(edge, path, { host, ...bearer(T.full) });
  const ws = new WebSocket(`${edge.replace("http", "ws")}${path}`, { headers: bearer(T.full) } as any);
  const product = await new Promise<string>((resolve) => {
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    ws.onmessage = (m) => resolve(JSON.parse(String(m.data)).result?.product ?? "error");
    ws.onerror = () => resolve("ws_error");
    setTimeout(() => resolve("timeout"), 10_000);
  });
  ws.close();
  // version negotiation
  const v = async (version: string, op: string, args: object) => {
    const t0 = performance.now();
    const r = await fetch(`${edge}/v1/ops/${op}`, { method: "POST", body: JSON.stringify(args), headers: { ...bearer(T.full), ...(version ? { "bj-version": version } : {}) } });
    const body = (await r.json()) as any;
    return { status: r.status, code: body.error?.code ?? "OK", ms: Math.round(performance.now() - t0) };
  };
  const versions = {
    major_up_2_0: await v("2.0", "snapshot", { session }),
    major_down_0_9: await v("0.9", "snapshot", { session }),
    minor_ahead_1_2: await v("1.2", "snapshot", { session }),
    missing_header: await v("", "snapshot", { session }),
    n1_sends_1_1_field: await v("1.0", "handoff", { session, to: "human", reason: "x" }),
    unknown_field: await v("1.1", "snapshot", { session, frames: 1 }),
  };
  // live watch: a blocked watch must deliver an event produced by a later request (streams through control in the fleet)
  const h11 = { ...bearer(T.full), "bj-version": "1.1" };
  const snapNow = (await (await fetch(`${edge}/v1/ops/snapshot`, { method: "POST", body: JSON.stringify({ session }), headers: h11 })).json()) as any;
  const before = (await (await fetch(`${edge}/v1/ops/watch`, { method: "POST", body: JSON.stringify({ session, after: 0, limit: 1000, wait_ms: 0 }), headers: h11 })).text()).trim().split("\n").length;
  const tw = performance.now();
  const pending = fetch(`${edge}/v1/ops/watch`, { method: "POST", body: JSON.stringify({ session, after: before, limit: 1, wait_ms: 5000 }), headers: h11 }).then((r) => r.text());
  await Bun.sleep(200);
  await fetch(`${edge}/v1/ops/act`, { method: "POST", body: JSON.stringify({ session, ref: snapNow.elements[0].ref, action: "click" }), headers: h11 });
  const live = await pending;
  const liveWatch = { ok: live.includes('"act"'), ms: Math.round(performance.now() - tw) };
  const journal = await (await fetch(`${edge}/v1/ops/watch`, { method: "POST", body: JSON.stringify({ session, after: 0, limit: 100, wait_ms: 0 }), headers: { ...bearer(T.full), "bj-version": "1.1" } })).text();
  await fetch(`${edge}/v1/ops/close`, { method: "POST", body: JSON.stringify({ session }), headers: { ...bearer(T.full), "bj-version": "1.1" } });
  const upgradeSuccesses = Object.values(denied).filter((s) => s === 101).length;
  const silent = Object.values(versions).filter((x) => x.status < 300).length + (journal.includes('"handoff"') ? 1 : 0);
  const deniedCount = Object.keys(denied).length + Object.keys(versions).filter((k) => AUTH_CODES.has((versions as any)[k].code)).length;
  return { denied, positive: { status: positiveStatus, product }, liveWatch, versions, upgradeSuccesses, silentVersionMismatches: silent, auditableDenials: deniedCount, versionCodes: versions };
}

// ---------- tiers ----------
type Cell = { alt: string; tier: string; client: string; norm?: ReturnType<typeof normalize>; oracles?: ReturnType<typeof oracles>; error?: string; ms?: number };

function goShim(root: string, alt: string): string {
  const dir = mkdtempSync(join(TMP, `go-${alt}-`));
  mkdirSync(join(dir, "bj"));
  cpSync(alt === "a" ? join(root, "a/gen/bj/client.go") : join(root, "b/bj/client.go"), join(dir, "bj/client.go"));
  cpSync(join(root, "shared/rt.go"), join(dir, "bj/rt.go"));
  cpSync(join(root, "drivers/shim.go"), join(dir, "main.go"));
  writeFileSync(join(dir, "go.mod"), "module p06\n\ngo 1.22\n");
  const r = spawnSync("go", ["build", "-o", "shim", "."], { cwd: dir, env: { ...process.env, GOFLAGS: "-mod=mod" }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`go build failed: ${r.stderr.slice(0, 500)}`);
  return join(dir, "shim");
}

const clientPaths = (root: string, alt: string) =>
  alt === "a"
    ? { ts: join(root, "a/gen/client.ts"), ts10: join(root, "a/gen/v1_0/client.ts"), py: join(root, "a/gen/client.py"), py10: join(root, "a/gen/v1_0/client.py") }
    : { ts: join(root, "b/client.ts"), ts10: join(root, "b/v1_0/client.ts"), py: join(root, "b/client.py"), py10: join(root, "b/v1_0/client.py") };

async function runTier(root: string, alt: string, tier: string, goBin: string, label: string) {
  const audit = join(TMP, `audit-${label}-${alt}-${tier}.jsonl`);
  writeFileSync(audit, "");
  const servers: ChildProcess[] = [];
  const server = async (role: string, extra: string[] = []) => {
    const p = start("bun", [join(root, "shared/server.ts"), alt, role, KEYS, audit, ...extra]);
    servers.push(p);
    return ready(p);
  };
  let edges: string[];
  let nodes: string[] = [];
  if (tier === "t3") {
    const dir = join(TMP, `dir-${label}-${alt}`);
    nodes = await Promise.all([server("node", ["", "", SECRET]), server("node", ["", "", SECRET])]);
    edges = await Promise.all([server("control", [dir, nodes.join(","), SECRET]), server("control", [dir, nodes.join(","), SECRET])]);
  } else edges = [await server("all")];
  const p = clientPaths(root, alt);
  const inprocEnv = { BJ_KEYS: KEYS, BJ_AUDIT: audit };
  const contractPath = join(root, alt, "contract.ts");
  const e = (i: number) => edges[i % edges.length]!;
  const clients: [string, () => Promise<Adapter>, { upload: boolean; version: string }][] = [
    ["ts", async () => shim("bun", [join(root, "drivers/shim.ts"), p.ts, tier === "t0" ? `inproc:${contractPath}` : e(0)], inprocEnv), { upload: true, version: "1.1" }],
    ["ts_n-1", async () => shim("bun", [join(root, "drivers/shim.ts"), p.ts10, tier === "t0" ? `inproc:${contractPath}` : e(1)], inprocEnv), { upload: true, version: "1.0" }],
    ["python", async () => shim("python3", ["-I", join(root, "drivers/shim.py"), p.py, join(root, "shared/rt.py"), e(1)]), { upload: true, version: "1.1" }],
    ["python_n-1", async () => shim("python3", ["-I", join(root, "drivers/shim.py"), p.py10, join(root, "shared/rt.py"), e(0)]), { upload: true, version: "1.0" }],
    ["go", async () => shim(goBin, [e(0)]), { upload: true, version: "1.1" }],
    ["cli", async () => cli(root, alt, edges), { upload: true, version: "1.1" }],
    ["mcp", () => mcp(root, alt, { BJ_URL: e(1) }), { upload: false, version: "1.1" }],
  ];
  const cells: Cell[] = [];
  let mcpTools: string[] = [];
  for (const [client, make, o] of clients) {
    const cell: Cell = { alt, tier, client };
    const t0 = performance.now();
    let a: Adapter | undefined;
    try {
      a = await make();
      if (a.tools) mcpTools = a.tools;
      const raw = await scenario(a, { ...o, sid: `${label}-${alt}-${tier}-${client}` });
      cell.norm = normalize(raw);
      cell.oracles = oracles(raw, o);
    } catch (err) {
      cell.error = String(err).slice(0, 400);
    }
    await a?.stop();
    cell.ms = Math.round(performance.now() - t0);
    cells.push(cell);
  }
  const edge = await edgeChecks(e(0), nodes).catch((err) => ({ error: String(err) }));
  let crossReplica: boolean | null = null;
  if (tier === "t3") {
    const h = { authorization: `Bearer ${T.full}`, "bj-version": "1.1" };
    const { session } = (await (await fetch(`${edges[0]}/v1/ops/create`, { method: "POST", body: JSON.stringify({ url: `${FIXTURE}/page?sid=x` }), headers: h })).json()) as any;
    const s0 = await (await fetch(`${edges[0]}/v1/ops/snapshot`, { method: "POST", body: JSON.stringify({ session }), headers: h })).json();
    const s1 = await (await fetch(`${edges[1]}/v1/ops/snapshot`, { method: "POST", body: JSON.stringify({ session }), headers: h })).json();
    await fetch(`${edges[1]}/v1/ops/close`, { method: "POST", body: JSON.stringify({ session }), headers: h });
    crossReplica = JSON.stringify(s0) === JSON.stringify(s1) && !!(s0 as any).elements;
  }
  const placement = tier === "t3" ? readdirSync(join(TMP, `dir-${label}-${alt}`)).map((f) => JSON.parse(readFileSync(join(TMP, `dir-${label}-${alt}`, f), "utf8")).node).reduce((m: Record<string, number>, n: number) => ((m[n] = (m[n] ?? 0) + 1), m), {}) : null;
  await Promise.all(servers.map(stop));
  const auditLines = readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const auditedDenials = auditLines.filter((l) => l.decision === "deny" && AUTH_CODES.has(l.code)).length;
  const clientDenials = cells.flatMap((c) => c.oracles?.denial_codes ?? []).filter((c) => AUTH_CODES.has(c)).length;
  const expectedDenials = clientDenials + (edge && !("error" in edge) ? edge.auditableDenials : 0);
  return { cells, edge, crossReplica, mcpTools, audit: { expectedDenials, auditedDenials }, placement };
}

async function runAll(root: string, alts: string[], tiers: string[], label: string) {
  const out: Record<string, any> = {};
  for (const alt of alts) {
    let goBin: string;
    try {
      goBin = goShim(root, alt);
    } catch (err) {
      out[alt] = { buildError: String(err).slice(0, 500) };
      continue;
    }
    out[alt] = {};
    for (const tier of tiers) {
      out[alt][tier] = await runTier(root, alt, tier, goBin, label).catch((err) => ({ error: String(err).slice(0, 500), cells: [] }));
      const cells = out[alt][tier].cells as Cell[];
      console.error(`[${label}] ${alt}/${tier}: ${cells.map((c) => `${c.client}:${c.error ? "ERR" : "ok"}(${c.ms}ms)`).join(" ")}`);
    }
  }
  return out;
}

// ---------- verdict ----------
// Canonical JSON (sorted keys): Go maps marshal keys sorted, which is not a semantic difference.
const canon = (x: unknown): string =>
  Array.isArray(x) ? `[${x.map(canon).join(",")}]` : x && typeof x === "object" ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canon((x as any)[k])}`).join(",")}}` : JSON.stringify(x);
function judge(run: Record<string, any>, ref: { main: any; mcp: any } | null) {
  const allCells: Cell[] = Object.values(run).flatMap((alt: any) => Object.values(alt).flatMap((t: any) => t.cells ?? []));
  const main = allCells.find((c) => c.client === "ts" && c.norm);
  const mcpRef = allCells.find((c) => c.client === "mcp" && c.norm);
  const refMain = ref?.main ?? main?.norm;
  const refMcp = ref?.mcp ?? mcpRef?.norm;
  const ops = ["snapshot", "upload", "handoff", "watch"] as const;
  const per: Record<string, any> = {};
  for (const [alt, tiers] of Object.entries(run)) {
    const cells: Cell[] = Object.values(tiers as any).flatMap((t: any) => t?.cells ?? []);
    const mismatches: string[] = [];
    for (const [tier, t] of Object.entries(tiers as any) as [string, any][]) if (t.error) mismatches.push(`${tier}: TIER ERROR ${t.error.slice(0, 200)}`);
    if ((tiers as any).buildError) mismatches.push(`BUILD ERROR ${(tiers as any).buildError.slice(0, 200)}`);
    for (const c of cells) {
      const want = c.client === "mcp" ? refMcp : refMain;
      if (!c.norm) {
        mismatches.push(`${c.tier}/${c.client}: ERROR ${c.error}`);
        continue;
      }
      for (const op of ops) {
        if (c.client === "mcp" && op === "upload") continue;
        if (canon(c.norm[op]) !== canon(want?.[op])) mismatches.push(`${c.tier}/${c.client}: ${op} differs`);
      }
      for (const k of ["flow", "denied"] as const) if (canon(c.norm[k]) !== canon(want?.[k])) mismatches.push(`${c.tier}/${c.client}: ${k} differs`);
      const o = c.oracles!;
      for (const k of ["flow_ok", "upload_ok", "no_extra_effects", "read_positive_control", "reason_roundtrip", "cli_exit_nonzero", "retryable_flags"] as const)
        if (!o[k]) mismatches.push(`${c.tier}/${c.client}: oracle ${k} failed`);
    }
    const tierVals = (Object.values(tiers as any) as any[]).filter((t) => t && typeof t === "object");
    const edges = tierVals.map((t) => t.edge).filter(Boolean);
    per[alt] = {
      cells: cells.length,
      identicalCells: cells.length - new Set(mismatches.map((m) => m.split(":")[0])).size,
      mismatches,
      unauthorizedSuccesses: cells.reduce((s, c) => s + (c.oracles?.unauthorized_successes ?? 0), 0),
      denialAudit: tierVals.map((t) => t.audit).filter(Boolean),
      anonymousUpgrades: edges.reduce((s, e) => s + (e.upgradeSuccesses ?? 99), 0),
      positiveUpgrade: edges.map((e) => e.positive),
      liveWatch: edges.map((e) => e.liveWatch),
      placement: tierVals.map((t) => t.placement).filter(Boolean),
      silentVersionMismatches: edges.reduce((s, e) => s + (e.silentVersionMismatches ?? 99), 0),
      mcpTools: tierVals.map((t) => t.mcpTools),
      crossReplica: tierVals.map((t) => t.crossReplica).filter((x) => x !== null),
    };
  }
  return { per, ref: { main: refMain, mcp: refMcp } };
}

// ---------- mutations ----------
type Edit = { file: string; find: string; replace: string };
type Mutation = { id: string; what: string; alt: "a" | "b"; edits: Edit[]; regen?: boolean };
const appendMethod = `  cookies(args: { session: string }): Promise<unknown> {\n    return (this.t as any).kind === "local" ? this.t("snapshot", args, false) : Promise.reject(new Error("cookies is local-only"));\n  }\n}`;
const localBranch = (body: string) =>
  `upload(args: ${body}): Promise<${body.replace("Input", "Output")}> {\n    if (this.t.kind !== "local") return Promise.reject(Object.assign(new Error("upload is not supported remotely"), { code: "unsupported_remote" }));`;
const MUTATIONS: Mutation[] = [
  { id: "M1", what: "remove the upload handler", alt: "a", edits: [{ file: "a/handlers.ts", find: /  upload: .*\n/.source, replace: "" }] },
  { id: "M1", what: "remove the upload handler", alt: "b", edits: [{ file: "b/ops.ts", find: /  upload: op\([\s\S]*?\n  \),\n/.source, replace: "" }] },
  { id: "M2a", what: "TS-only feature reachable only in-process", alt: "a", edits: [{ file: "a/gen/client.ts", find: /\n}\n$/.source, replace: `\n${appendMethod}\n` }] },
  { id: "M2a", what: "TS-only feature reachable only in-process", alt: "b", edits: [{ file: "b/client.ts", find: /\n}\n$/.source, replace: `\n${appendMethod}\n` }] },
  { id: "M2b", what: "existing op made local-only in the TS client", alt: "a", edits: [{ file: "a/gen/client.ts", find: /upload\(args: T\.UploadInput\): Promise<T\.UploadOutput> \{/.source, replace: localBranch("T.UploadInput") }] },
  { id: "M2b", what: "existing op made local-only in the TS client", alt: "b", edits: [{ file: "b/client.ts", find: /upload\(args: Input<"upload">\): Promise<Output<"upload">> \{/.source, replace: `upload(args: Input<"upload">): Promise<Output<"upload">> {\n    if (this.t.kind !== "local") return Promise.reject(Object.assign(new Error("upload is not supported remotely"), { code: "unsupported_remote" }));` }] },
  { id: "M3", what: "server weakens upload to session:read", alt: "a", edits: [{ file: "a/catalog.ts", find: /upload: \{ since: "1\.0", rights: \["session:write"\]/.source, replace: 'upload: { since: "1.0", rights: ["session:read"]' }], regen: true },
  { id: "M3", what: "server weakens upload to session:read", alt: "b", edits: [{ file: "b/ops.ts", find: /\{ since: "1\.0", rights: \["session:write"\], mcp: false/.source, replace: '{ since: "1.0", rights: ["session:read"], mcp: false' }] },
  { id: "M4", what: "rename watch.after to cursor without a version bump", alt: "a", edits: [{ file: "a/catalog.ts", find: /after: \{ type: "integer" \}/.source, replace: 'cursor: { type: "integer" }' }, { file: "a/handlers.ts", find: /args\.after/.source, replace: "args.cursor" }], regen: true },
  { id: "M4", what: "rename watch.after to cursor without a version bump", alt: "b", edits: [{ file: "b/ops.ts", find: /after: \{ type: "integer" \}/.source, replace: 'cursor: { type: "integer" }' }, { file: "b/ops.ts", find: /args\.after/.source, replace: "args.cursor" }] },
  { id: "M5", what: "Python client sends filename instead of name", alt: "a", edits: [{ file: "a/gen/client.py", find: /"name": name/.source, replace: '"filename": name' }] },
  { id: "M5", what: "Python client sends filename instead of name", alt: "b", edits: [{ file: "b/client.py", find: /"name": name/.source, replace: '"filename": name' }] },
  { id: "M6", what: "upload exposed over MCP without being declared", alt: "a", edits: [{ file: "a/gen/mcp.json", find: /^\[\n/.source, replace: '[\n  { "name": "upload", "stream": false, "inputSchema": { "type": "object" } },\n' }] },
  { id: "M6", what: "upload exposed over MCP without being declared", alt: "b", edits: [{ file: "b/mcp.ts", find: /export const TOOLS = \[\n/.source, replace: 'export const TOOLS = [\n  { name: "upload", stream: false, inputSchema: obj({ session: s, ref: s, name: s, data_b64: s }) },\n' }] },
];

function copyRoot(): string {
  const dir = mkdtempSync(join(TMP, "mut-"));
  for (const f of readdirSync(HERE)) if (!["node_modules", "results"].includes(f)) cpSync(join(HERE, f), join(dir, f), { recursive: true });
  symlinkSync(join(HERE, "../../node_modules"), join(dir, "node_modules"));
  return dir;
}

function staticGate(root: string, alt: string) {
  const run = (cmd: string[]) => {
    const t0 = performance.now();
    const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: root, env: ENV, encoding: "utf8" });
    return { ok: r.status === 0, ms: Math.round(performance.now() - t0), out: (r.stdout + r.stderr).trim().split("\n").slice(0, 4).join(" | ").slice(0, 400) };
  };
  const tsc = run([join(HERE, "../../node_modules/.bin/tsc"), "-p", "tsconfig.json"]);
  const check = alt === "a" ? run(["bun", "a/gen.ts", "--check"]) : run(["bun", "b/check.ts"]);
  return { tsc, check, caught: !tsc.ok || !check.ok };
}

async function runMutations(ref: { main: any; mcp: any }) {
  const results = [];
  for (const m of MUTATIONS) {
    const root = copyRoot();
    let applied = true;
    for (const e of m.edits) {
      const p = join(root, e.file);
      const before = readFileSync(p, "utf8");
      const re = new RegExp(e.find, "m");
      if (!re.test(before)) applied = false;
      writeFileSync(p, before.replace(re, e.replace));
    }
    if (m.regen) spawnSync("bun", ["a/gen.ts"], { cwd: root, env: ENV });
    const st = staticGate(root, m.alt);
    const t0 = performance.now();
    const run = await runAll(root, [m.alt], ["t0", "t1"], `${m.id}${m.alt}`);
    const j = judge(run, ref).per[m.alt] ?? { mismatches: ["no cells"], unauthorizedSuccesses: 0 };
    const mcpLeak = (j.mcpTools ?? []).some((t: string[] | undefined) => t?.includes("upload"));
    const runtimeCaught = j.mismatches.length > 0 || j.unauthorizedSuccesses > 0 || mcpLeak || !!(run[m.alt] as any)?.buildError;
    results.push({
      id: m.id,
      alt: m.alt,
      what: m.what,
      applied,
      static: st,
      runtime: { caught: runtimeCaught, mismatches: j.mismatches?.slice(0, 6), unauthorizedSuccesses: j.unauthorizedSuccesses, mcpLeak, ms: Math.round(performance.now() - t0) },
    });
    console.error(`[mutation] ${m.id}/${m.alt} applied=${applied} static=${st.caught} runtime=${runtimeCaught}`);
  }
  return results;
}

// ---------- cost of adding one op (title) through every surface ----------
const ins = (file: string, anchor: string, text: string, after = true): Edit => ({ file, find: anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), replace: after ? `${anchor}${text}` : `${text}${anchor}` });
const ADD_OP: Record<"a" | "b", Edit[]> = {
  a: [
    ins("a/catalog.ts", "    close: {", '    title: { since: "1.1", rights: ["session:read"], mcp: true, input: { session: { type: "string" } }, output: { title: "string" } },\n', false),
    ins("a/handlers.ts", "  close:", "  title: async ({ engine, session }) => ({ title: (await engine.snapshot(session)).title }),\n", false),
  ],
  b: [
    ins("b/ops.ts", "  close: op(", '  title: op({ since: "1.1", rights: ["session:read"], mcp: true, input: { session } }, async ({ engine, session }) => ({ title: (await engine.snapshot(session)).title })),\n', false),
    ins("b/client.ts", '  close: ["session"],\n', '  title: ["session"],\n'),
    ins("b/client.ts", '  close(args: Input<"close">): Promise<Output<"close">> {\n    return this.t("close", args, false);\n  }\n', '  title(args: Input<"title">): Promise<Output<"title">> {\n    return this.t("title", args, false);\n  }\n'),
    ins("b/client.py", '    "close": ["session"],\n', '    "title": ["session"],\n'),
    ins("b/client.py", '        return self.rt.call("close", {"session": session})\n', '\n    def title(self, *, session):\n        return self.rt.call("title", {"session": session})\n'),
    ins("b/bj/client.go", '\t"close":    {"session"},\n', '\t"title":    {"session"},\n'),
    ins("b/bj/client.go", "type CloseInput struct {", "type TitleInput struct {\n\tSession string `json:\"session\"`\n}\n", false),
    ins("b/bj/client.go", "func (c *Client) Watch(", "func (c *Client) Title(in TitleInput) (map[string]any, error)       { return c.one(\"title\", in) }\n", false),
    ins("b/cli.ts", '  close: { flags: { session: "string" } },\n', '  title: { flags: { session: "string" } },\n'),
    ins("b/mcp.ts", '  { name: "close", stream: false, inputSchema: obj({ session: s }) },\n', '  { name: "title", stream: false, inputSchema: obj({ session: s }) },\n'),
  ],
};
const SHIM_TITLE = ins("drivers/shim.go", '\tcase "close":', '\tcase "title":\n\t\tvar in bj.TitleInput\n\t\tdec(&in)\n\t\treturn c.Title(in)\n', false);

async function addOpExperiment() {
  const results: Record<string, any> = {};
  for (const alt of ["a", "b"] as const) {
    const root = copyRoot();
    let applied = true;
    for (const e of [...ADD_OP[alt], SHIM_TITLE]) {
      const p = join(root, e.file);
      const before = readFileSync(p, "utf8");
      if (!new RegExp(e.find, "m").test(before)) applied = false;
      writeFileSync(p, before.replace(new RegExp(e.find, "m"), e.replace));
    }
    if (alt === "a") spawnSync("bun", ["a/gen.ts"], { cwd: root, env: ENV });
    const handFiles = [...new Set(ADD_OP[alt].map((e) => e.file))];
    const handLines = handFiles.reduce((s, f) => s + sloc(join(root, f)) - sloc(join(HERE, f)), 0);
    const genLines = alt === "a" ? sloc(join(root, "a/gen")) - sloc(join(HERE, "a/gen")) : 0;
    const st = staticGate(root, alt);
    const audit = join(TMP, `audit-addop-${alt}.jsonl`);
    writeFileSync(audit, "");
    const sp = start("bun", [join(root, "shared/server.ts"), alt, "all", KEYS, audit]);
    const url = await ready(sp);
    const p = clientPaths(root, alt);
    const adapters: [string, Adapter][] = [
      ["ts", shim("bun", [join(root, "drivers/shim.ts"), p.ts, url])],
      ["python", shim("python3", ["-I", join(root, "drivers/shim.py"), p.py, join(root, "shared/rt.py"), url])],
      ["go", shim(goShim(root, alt), [url])],
      ["cli", cli(root, alt, [url])],
      ["mcp", await mcp(root, alt, { BJ_URL: url })],
    ];
    const { session } = (await adapters[0]![1].call(T.full, "create", { url: `${FIXTURE}/page?sid=addop-${alt}` })).ok;
    const calls: Record<string, unknown> = {};
    for (const [name, a] of adapters) {
      const r = await a.call(T.full, "title", { session });
      calls[name] = r.ok?.title ?? r.err;
      await a.stop();
    }
    await stop(sp);
    results[alt] = { applied, filesTouched: handFiles.length, handwrittenLinesAdded: handLines, generatedLinesAdded: genLines, staticGatePasses: !st.caught, static: st, calls };
  }
  return results;
}

// ---------- size ----------
function sloc(path: string): number {
  if (!existsSync(path)) return 0;
  if (statSync(path).isDirectory()) return readdirSync(path).reduce((s, f) => s + sloc(join(path, f)), 0);
  if (!/\.(ts|py|go|json)$/.test(path)) return 0;
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() && !/^\s*(\/\/|#)/.test(l)).length;
}
function sizes() {
  const f = (...ps: string[]) => Object.fromEntries(ps.map((p) => [p, sloc(join(HERE, p))]));
  const shared = f("shared/engine.ts", "shared/server.ts", "shared/rt.ts", "shared/rt.py", "shared/rt.go", "shared/mcp.ts");
  const aHand = f("a/catalog.ts", "a/gen.ts", "a/handlers.ts", "a/contract.ts", "a/cli.ts", "a/mcp.ts");
  const aFrozen = f("a/catalog.v1.0.json");
  const aGen = f("a/gen");
  const bHand = f("b/ops.ts", "b/contract.ts", "b/client.ts", "b/client.py", "b/bj/client.go", "b/cli.ts", "b/mcp.ts", "b/check.ts", "b/v1_0/client.ts", "b/v1_0/client.py");
  const bFrozen = f("b/descriptors.v1.0.json");
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  return { shared, sharedTotal: sum(shared), a: { handwritten: aHand, handwrittenTotal: sum(aHand), generatedTotal: sum(aGen), frozenTotal: sum(aFrozen) }, b: { handwritten: bHand, handwrittenTotal: sum(bHand), frozenTotal: sum(bFrozen) } };
}

// ---------- main ----------
const out: Record<string, any> = { date: new Date().toISOString(), host: `${process.platform}-${process.arch}`, bun: Bun.version, loadStart: loadavg().map((x) => +x.toFixed(2)) };
try {
  out.keysMode = (statSync(KEYS).mode & 0o777).toString(8);
  const alts = opt("--alts", "a,b").split(",");
  const tiers = opt("--tiers", "t0,t1,t3").split(",");
  const t0 = performance.now();
  out.main = await runAll(HERE, alts, tiers, "main");
  out.mainMs = Math.round(performance.now() - t0);
  out.verdict = judge(out.main, null);
  if (argv.includes("--mutations")) out.mutations = await runMutations(out.verdict.ref);
  if (argv.includes("--add-op")) out.addOp = await addOpExperiment();
  out.sizes = sizes();
} finally {
  out.loadEnd = loadavg().map((x) => +x.toFixed(2));
  await Promise.all([...procs].map(stop));
  const leftover = spawnSync("pgrep", ["-f", "p06-chrome-"], { encoding: "utf8" }).stdout.trim();
  out.leftoverChromePids = leftover ? leftover.split("\n").length : 0;
  if (leftover) spawnSync("pkill", ["-9", "-f", "p06-chrome-"]);
  const file = opt("--out", join(HERE, "results/run.json"));
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  rmSync(TMP, { recursive: true, force: true });
  console.error(`wrote ${file}`);
}
