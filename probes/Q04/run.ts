// Q04 harness: step-path counts, ordering and durable time at native and injected RTT, planted controls, I10 cuts.
// Needs ./minio.sh up. usage: bun run.ts <scratchDir> [phase: perf|cuts|all]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { destination } from "./record";
import { listAll, now, type S3, s3 } from "./s3";

const [dir, phase = "all"] = process.argv.slice(2);
const HERE = import.meta.dir;
const MINIO = 19400;
const DEST = 19410;
const direct: S3 = { endpoint: `http://127.0.0.1:${MINIO}`, bucket: "q04", ak: "q04probe", sk: "q04probe-local-only" };
const RUN = Date.now().toString(36); // streams are never reused across runs
const results: Record<string, any> = existsSync(join(dir, "results.json")) ? JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) : {};
const save = () => writeFileSync(join(dir, "results.json"), JSON.stringify(results, null, 1));
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(3) : NaN;
};
const jsonl = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const run = async (args: string[]) => {
  const p = Bun.spawn(["bun", ...args], { stdout: "inherit", stderr: "inherit" });
  return p.exited;
};

await s3(direct, "PUT", ""); // bucket (idempotent)
const ledgerFile = join(dir, "ledger.jsonl");
const destProc = Bun.spawn(["bun", join(HERE, "dest.ts"), String(DEST), ledgerFile], { stdout: "ignore" });
await Bun.sleep(400);
const ctl = await destination(DEST);

let proxy: ReturnType<typeof Bun.spawn> | undefined;
let rtt = 0;
let traceFile = "";
async function startProxy(ms: number, tag: string) {
  proxy?.kill();
  await proxy?.exited;
  rtt = ms;
  traceFile = join(dir, `trace-${tag}.jsonl`);
  proxy = Bun.spawn(["bun", join(HERE, "proxy.ts"), "19401", String(MINIO), String(ms), traceFile, "19402"], { stdout: "ignore" });
  await Bun.sleep(400);
}
const pctl = (path: string, body?: object) => fetch(`http://127.0.0.1:19402${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {});
const store: S3 = { ...direct, endpoint: "http://127.0.0.1:19401" };
const mark = async (l: string) => {
  await Bun.sleep(rtt / 2 + 60);
  await pctl(`/mark?l=${l}`);
};
const between = (l: string) => {
  const t = jsonl(traceFile);
  const a = t.findIndex((e) => e.ev === "mark" && e.label === `${l}:start`);
  const b = t.findIndex((e) => e.ev === "mark" && e.label === `${l}:end`);
  return t.slice(a + 1, b).filter((e) => e.ev === "req");
};

async function linkRtt(c: S3, n = 200) {
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = now();
    await s3(c, "HEAD", "");
    xs.push(now() - t);
  }
  return { n, p50: pct(xs, 50), p99: pct(xs, 99) };
}

type Sc = { name: string; mode: string; n: number; runs?: number; fault?: string };
async function scenario(tag: string, sc: Sc) {
  const id = `${RUN}-${tag}-${sc.name}`;
  const stream = `dep/proj/${id}`;
  const log = join(dir, `w-${id}.jsonl`);
  await pctl(`/mark?l=${id}:start`);
  const t0 = now();
  await run([join(HERE, "writer.ts"), JSON.stringify({ mode: sc.mode, n: sc.n, runs: sc.runs, fault: sc.fault, stream, store, destPort: DEST, log })]);
  const wall = now() - t0;
  await mark(`${id}:end`);
  await ctl.flush();
  const reqs = between(id);
  const ev = jsonl(log);
  const prefix = `${id}-`;
  const effects = jsonl(ledgerFile).filter((e) => e.key.startsWith(prefix));
  const steps = ev.filter((e) => e.ev === "step");
  const keys = new Set(steps.map((s) => s.key));
  const N = sc.n * (sc.runs ?? 1);
  // independent request accounting over every connection during the scenario
  const puts = reqs.filter((r) => r.m === "PUT");
  const reads = reqs.filter((r) => r.m !== "PUT");
  const kinds: Record<string, number> = {};
  for (const r of puts) kinds[r.kind ?? "?"] = (kinds[r.kind ?? "?"] ?? 0) + 1;
  const expected = sc.mode === "standalone" ? 2 * N : sc.mode === "adjacent" ? N + (sc.runs ?? 1) : sc.mode === "none" ? 0 : 4 * N;
  const target = sc.mode === "adjacent" ? N + (sc.runs ?? 1) : sc.mode === "none" ? 0 : 2 * N;
  // ordering: per step key, the prepare's ACK must leave the store path before the destination sees the first byte
  const prepAck = new Map<string, number>();
  const confAck = new Map<string, number>();
  for (const r of puts) {
    if (r.st === 200 && r.prep) prepAck.set(r.prep, r.tResp);
    if (r.st === 200 && r.conf) confAck.set(r.conf, r.tResp);
  }
  const effByKey = new Map<string, any[]>();
  for (const e of effects) effByKey.set(e.key, [...(effByKey.get(e.key) ?? []), e]);
  const ordering = { checked: 0, ackAfterDispatch: 0, noPrepare: 0, receiptBeforeAck: 0, minMarginMs: Infinity as number, worst: undefined as any };
  if (sc.mode !== "none")
    for (const [key, es] of effByKey) {
      ordering.checked++;
      const a = prepAck.get(key);
      if (a === undefined) ordering.noPrepare++;
      else {
        const margin = es[0].tFirstByte - a;
        if (margin < ordering.minMarginMs) ordering.minMarginMs = +margin.toFixed(3);
        if (margin <= 0) {
          ordering.ackAfterDispatch++;
          ordering.worst ??= { key, prepareAck: a, firstByte: es[0].tFirstByte };
        }
      }
    }
  for (const r of ev.filter((e) => e.ev === "receipt")) {
    const a = confAck.get(r.key);
    if (a === undefined || r.t <= a) ordering.receiptBeforeAck++;
  }
  const dupes = [...effByKey.values()].filter((v) => v.length > 1).length;
  const added = steps.map((s) => s.added);
  const out = {
    n: N,
    wallMs: +wall.toFixed(1),
    puts: puts.length,
    expectedPuts: expected,
    adrTargetPuts: target,
    putKinds: kinds,
    reads: reads.length,
    readKinds: reads.reduce((a: any, r) => ((a[r.m] = (a[r.m] ?? 0) + 1), a), {}),
    non200: reqs.filter((r) => r.st !== 200).length,
    retries: puts.length - new Set(puts.map((r) => r.p)).size,
    lost: reqs.filter((r) => r.lost).length,
    connections: new Set(reqs.map((r) => r.conn)).size,
    maxPutBytes: Math.max(0, ...puts.map((r) => r.len ?? 0)),
    effects: effects.length,
    stepsDone: keys.size,
    duplicates: dupes,
    ordering,
    addedMs: { p50: pct(added, 50), p99: pct(added, 99), max: pct(added, 100) },
    drainMs: steps.some((s) => s.drain !== undefined) ? { p50: pct(steps.filter((s) => s.drain !== undefined).map((s) => s.drain), 50) } : undefined,
    e2eMs: sc.mode === "none" ? { p50: pct(steps.map((s) => s.e2e), 50), p99: pct(steps.map((s) => s.e2e), 99) } : undefined,
  };
  const countOk = out.puts === target && out.reads === 0 && !kinds.delegation && out.retries === 0;
  const orderOk = ordering.ackAfterDispatch === 0 && ordering.noPrepare === 0 && ordering.receiptBeforeAck === 0 && out.duplicates === 0 && out.effects === N;
  const budgetOk = out.addedMs.p50 <= 150 && out.addedMs.p99 <= 300;
  Object.assign(out, { countOk: sc.mode === "none" ? null : countOk, orderOk: sc.mode === "none" ? null : orderOk, budgetOk: sc.mode === "none" ? null : budgetOk });
  // keep a short trace excerpt for the report
  writeFileSync(join(dir, `excerpt-${id}.jsonl`), reqs.slice(0, 6).map((r) => JSON.stringify(r)).join("\n"));
  console.log(id, JSON.stringify({ puts: out.puts, target, reads: out.reads, countOk, orderOk, budgetOk, added: out.addedMs, ord: ordering }));
  return out;
}

if (phase === "perf" || phase === "all") {
  results.load = { before: (await Bun.$`sysctl -n vm.loadavg`.text()).trim() };
  results.linkDirect = await linkRtt(direct);
  for (const [ms, tag] of [
    [0, "native"],
    [40, "rtt40"],
  ] as const) {
    await startProxy(ms, tag);
    const r: Record<string, any> = { link: await linkRtt(store) };
    for (const sc of [
      { name: "baseline", mode: "none", n: 300 },
      { name: "standalone", mode: "standalone", n: 300 },
      { name: "adjacent", mode: "adjacent", n: 100, runs: 3 },
      { name: "old4", mode: "old4", n: 100 },
      { name: "ctl-early-dispatch-standalone", mode: "standalone", n: 100, fault: "early_dispatch" },
      { name: "ctl-early-dispatch-adjacent", mode: "adjacent", n: 100, fault: "early_dispatch" },
      { name: "ctl-early-receipt", mode: "standalone", n: 100, fault: "early_receipt" },
      { name: "ctl-hidden-get", mode: "adjacent", n: 100, fault: "hidden_get" },
    ] as Sc[])
      r[sc.name] = await scenario(tag, sc);
    results[tag] = r;
    save();
  }
  results.load.after = (await Bun.$`sysctl -n vm.loadavg`.text()).trim();
  save();
}

// ---------- I10 cut cases (native RTT) ----------
async function finalStore(stream: string) {
  const { keys } = await listAll(direct, `${stream}/`);
  const recs = [];
  for (const k of keys) recs.push(JSON.parse((await s3(direct, "GET", k)).text()));
  return recs;
}

async function cutTrial(kind: string, i: number) {
  const stream = `dep/proj/${RUN}-cut-${kind}-${i}`;
  const id = stream.split("/").pop()!;
  const log = join(dir, `cut.jsonl`);
  const adjacentCut = kind.includes("combined");
  const n = adjacentCut ? 3 : 1;
  const fault = kind === "neg_no_prepare" ? "no_prepare" : undefined;
  const cut = kind === "neg_no_prepare" ? "after_effect" : kind;
  const cfg = { mode: adjacentCut ? "adjacent" : "standalone", n, runs: 1, stream, store, destPort: DEST, log, fault, cut, cutStep: adjacentCut ? 1 : undefined, writer: `${id}-a` };
  await run([join(HERE, "writer.ts"), JSON.stringify(cfg)]);
  await Bun.sleep(5);
  await ctl.flush();
  const keys = Array.from({ length: n }, (_, s) => `${id}-r0-s${s}`);
  const before = jsonl(ledgerFile).filter((e) => e.key.startsWith(`${id}-`));
  const storeBefore = await finalStore(stream);
  // successor: same keys and digests, then one changed digest
  const retries = [...keys.map((k) => ({ key: k, arg: `arg-${k}` })), { key: keys[0], arg: "changed" }];
  const rlog = join(dir, `cut-recover.jsonl`);
  const mark0 = jsonl(rlog).length;
  await run([join(HERE, "writer.ts"), JSON.stringify({ mode: "recover", n: 0, stream, store, destPort: DEST, log: rlog, retries, epoch: 2, writer: `${id}-b` })]);
  await ctl.flush();
  const rev = jsonl(rlog).slice(mark0);
  const after = jsonl(ledgerFile).filter((e) => e.key.startsWith(`${id}-`));
  const recs = await finalStore(stream);
  const prepared = new Set(recs.filter((r) => r.prepare).map((r) => r.prepare.key));
  const confirmed = new Set(recs.filter((r) => r.confirm).map((r) => r.confirm.key));
  const count = (l: any[], k: string) => l.filter((e) => e.key === k).length;
  const decisions = rev.filter((e) => e.ev === "decision");
  const fail: string[] = [];
  for (const k of keys) {
    if (count(after, k) > 1) fail.push(`duplicate:${k}`);
    // every effect observed before resume needs its durable prepare already in the store
    if (count(before, k) > 0 && !storeBefore.some((r) => r.prepare?.key === k)) fail.push(`effect_without_prepare:${k}`);
    if (count(after, k) > 0 && !prepared.has(k)) fail.push(`effect_without_prepare_final:${k}`);
    if (confirmed.has(k) && count(after, k) === 0) fail.push(`false_confirmation:${k}`);
    const d = decisions.find((x) => x.key === k)?.d;
    if (d === "existing_receipt" && count(after, k) !== 1) fail.push(`false_receipt:${k}`);
    if ((d === "held_pending" || d === "blocked_by_pending") && count(after, k) !== count(before, k)) fail.push(`send_while_held:${k}`);
  }
  const changed = decisions.filter((x) => x.key === keys[0]).at(-1)?.d;
  if (changed !== "refused_changed_digest") fail.push(`changed_digest_${changed}`);
  // combined record: both halves or neither
  let combined: string | undefined;
  if (adjacentCut) {
    const c = storeBefore.find((r) => r.kind === "confirm_prepare");
    combined = c ? (c.confirm?.key === keys[0] && c.prepare?.key === keys[1] ? "both" : "partial") : "neither";
    if (combined === "partial") fail.push("combined_partial");
    if (combined === "neither" && count(before, keys[1]) > 0) fail.push("sent_without_combined");
  }
  if (rev.some((e) => e.ev === "gap")) fail.push("gap");
  return {
    ok: fail.length === 0,
    fail,
    landed: storeBefore.length,
    combined,
    decisions: decisions.map((d) => d.d).join(","),
  };
}

async function liveLost(kind: "dropReq" | "dropResp", which: "prepare" | "confirm" | "combined", i: number, drops = 1) {
  const stream = `dep/proj/${RUN}-lost-${kind}${drops}-${which}-${i}`;
  const id = stream.split("/").pop()!;
  const target = `${stream}/${String(which === "prepare" ? 1 : 2).padStart(12, "0")}`;
  await pctl("/fault", { kind, match: target, method: "PUT", count: drops });
  const log = join(dir, "lost.jsonl");
  const m0 = jsonl(log).length;
  const adj = which === "combined";
  await run([join(HERE, "writer.ts"), JSON.stringify({ mode: adj ? "adjacent" : "standalone", n: adj ? 3 : 1, runs: 1, stream, store, destPort: DEST, log, writer: `${id}-a` })]);
  await ctl.flush();
  const ev = jsonl(log).slice(m0);
  const led = jsonl(ledgerFile).filter((e) => e.key.startsWith(`${id}-`));
  const effects = adj ? led.filter((e) => !e.key.endsWith("-s0")).length : which === "prepare" ? led.length : 0;
  const held = ev.find((e) => e.ev === "held");
  const receipt = ev.some((e) => e.ev === "receipt");
  const recs = await finalStore(stream);
  const fail: string[] = [];
  if (which !== "confirm" && effects !== 0) fail.push("sent_on_unknown_prepare");
  if (which !== "prepare" && receipt) fail.push("confirmed_on_lost_ack");
  if (!held) fail.push("not_held");
  if (new Set(led.map((e) => e.key)).size !== led.length) fail.push("duplicate");
  await mark(`${id}:x`);
  const onKey = jsonl(traceFile).filter((e) => e.ev === "req" && e.p === `/q04/${target}`);
  const attempts = `${onKey.filter((e) => e.m === "PUT").length}put+${onKey.filter((e) => e.m !== "PUT").length}get`;
  return { ok: fail.length === 0, fail, lookup: held?.lookup, landed: recs.length, attempts };
}

if (phase === "cuts" || phase === "all") {
  await startProxy(0, "cuts");
  const kinds = ["before_prepare_ack", "before_send", "after_effect", "before_confirm_ack", "before_combined_send", "before_combined_ack", "after_combined_ack", "neg_no_prepare"];
  const N = Number(process.env.Q04_CUTS ?? 100);
  const cuts: Record<string, any> = {};
  for (const k of kinds) {
    const trials = [];
    for (let i = 0; i < N; i++) trials.push(await cutTrial(k, i));
    const fails: Record<string, number> = {};
    for (const t of trials) for (const f of t.fail) fails[f.split(":")[0]] = (fails[f.split(":")[0]] ?? 0) + 1;
    const tally = (f: (t: any) => any) => trials.reduce((a: any, t) => ((a[f(t)] = (a[f(t)] ?? 0) + 1), a), {});
    cuts[k] = { n: N, passed: trials.filter((t) => t.ok).length, fails, landedRecords: tally((t) => t.landed), combined: k.includes("combined") ? tally((t) => t.combined) : undefined, decisions: tally((t) => t.decisions) };
    console.log("cut", k, JSON.stringify(cuts[k]));
  }
  const lost: Record<string, any> = {};
  // drops=1 on a reused keep-alive socket exposes the HTTP client's own silent resend; drops=2 defeats it
  for (const [kind, which, drops] of [
    ["dropReq", "prepare", 2],
    ["dropResp", "prepare", 1],
    ["dropResp", "confirm", 1],
    ["dropReq", "combined", 1],
    ["dropReq", "combined", 2],
    ["dropResp", "combined", 1],
  ] as const) {
    const trials = [];
    for (let i = 0; i < N; i++) trials.push(await liveLost(kind, which, i, drops));
    const tally = (f: (t: any) => any) => trials.reduce((a: any, t) => ((a[f(t)] = (a[f(t)] ?? 0) + 1), a), {});
    const name = `${kind}x${drops}_${which}`;
    lost[name] = { n: N, passed: trials.filter((t) => t.ok).length, fails: tally((t) => t.fail.join("+") || "none"), lookup: tally((t) => t.lookup), landed: tally((t) => t.landed), storeAttempts: tally((t) => t.attempts) };
    console.log("lost", name, JSON.stringify(lost[name]));
  }
  results.cuts = cuts;
  results.lost = lost;
  const t = jsonl(traceFile).filter((e) => e.ev === "req");
  results.cutsRequests = { total: t.length, put: t.filter((r) => r.m === "PUT").length, get: t.filter((r) => r.m === "GET" && !r.q).length, list: t.filter((r) => r.q).length, lost: t.filter((r) => r.lost).length };
  save();
}

proxy?.kill();
ctl.close();
destProc.kill();
process.exit(0);
