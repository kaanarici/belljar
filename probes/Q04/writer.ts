// Step-path owner process. Runs one scenario against the store (through the proxy) and the destination.
// usage: bun writer.ts '<json config>'
import { appendFileSync } from "node:fs";
import { create, destination, digest, encode, type Rec, slot } from "./record";
import { listAll, now, type S3, s3 } from "./s3";

type Cut = "before_prepare_ack" | "before_send" | "after_effect" | "before_confirm_ack" | "before_combined_send" | "before_combined_ack" | "after_combined_ack";
type Cfg = {
  mode: "standalone" | "adjacent" | "old4" | "none" | "recover";
  n: number;
  runs?: number;
  stream: string;
  store: S3;
  destPort: number;
  log: string;
  fault?: "early_dispatch" | "early_receipt" | "hidden_get" | "no_prepare";
  cut?: Cut;
  cutStep?: number;
  retries?: { key: string; arg: string }[];
  epoch?: number;
  writer?: string;
};
const cfg: Cfg = JSON.parse(process.argv[2]);
const W = cfg.writer ?? `w${process.pid}`;
const events: object[] = [];
const log = (o: object) => events.push({ t: now(), ...o });
const flush = () => {
  if (events.length) appendFileSync(cfg.log, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  events.length = 0;
};
const die = (where: string) => {
  log({ ev: "cut", where });
  flush();
  process.kill(process.pid, "SIGKILL");
};

let tip = 0;
let tipDigest = "genesis";
const epoch = cfg.epoch ?? 1;
const inc = 1;
const dest = await destination(cfg.destPort);

async function append(kind: Rec["kind"], body: Partial<Rec>, opts: { cutBeforeAck?: boolean } = {}) {
  const seq = tip + 1;
  const bytes = encode({ seq, pred: tipDigest, epoch, inc, writer: W, kind, ...body }, { note: kind, at: Date.now() });
  const key = slot(cfg.stream, seq);
  if (opts.cutBeforeAck) {
    void create(cfg.store, key, bytes);
    // cut anywhere from before the request leaves the process to after the store may have committed
    const r = Math.random();
    if (r > 1 / 3) await Bun.sleep(r < 2 / 3 ? 0 : Math.random() * 4);
    die(`${kind}_before_ack`);
  }
  const pHidden = cfg.fault === "hidden_get" && tip > 0 ? s3(cfg.store, "GET", slot(cfg.stream, tip)) : undefined;
  const put = await create(cfg.store, key, bytes);
  await pHidden;
  if (put.ok) {
    tip = seq;
    tipDigest = put.digest;
  }
  log({ ev: "put", kind, seq, ok: put.ok, status: put.status, lookup: put.lookup, t0: put.t0, t1: put.t1 });
  return put;
}
const prep = (key: string, arg: string) => ({ key, arg: digest(arg), delegation: { owner: W, inc } });

async function standalone(key: string, arg: string) {
  if (cfg.fault === "no_prepare") {
    const e = await dest.send(key, arg, W);
    if (cfg.cut === "after_effect") die("after_effect");
    const c = await append("confirm", { confirm: { key, outcome: e.outcome } });
    log({ ev: "receipt", key, ok: c.ok });
    return;
  }
  const t0 = now();
  let eff: Promise<Awaited<ReturnType<typeof dest.send>>> | undefined;
  const pPut = append("prepare", { prepare: prep(key, arg) }, { cutBeforeAck: cfg.cut === "before_prepare_ack" });
  if (cfg.fault === "early_dispatch") eff = dest.send(key, arg, W);
  const p = await pPut;
  if (!p.ok) {
    log({ ev: "held", key, why: `prepare_${p.status}`, lookup: p.lookup });
    return;
  }
  if (cfg.cut === "before_send") die("before_send");
  const e = await (eff ?? dest.send(key, arg, W));
  if (cfg.cut === "after_effect") die("after_effect");
  const confBody = { confirm: { key, outcome: e.outcome } };
  let c: Awaited<ReturnType<typeof append>>;
  if (cfg.fault === "early_receipt") {
    const pc = append("confirm", confBody);
    log({ ev: "receipt", key });
    c = await pc;
  } else {
    c = await append("confirm", confBody, { cutBeforeAck: cfg.cut === "before_confirm_ack" });
    if (!c.ok) {
      log({ ev: "held", key, why: `confirm_${c.status}`, lookup: c.lookup });
      return;
    }
    log({ ev: "receipt", key });
  }
  log({ ev: "step", mode: "standalone", key, t0, tEnd: now(), added: p.t1 - p.t0 + (c.t1 - c.t0), puts: 2 });
}

async function adjacent(keys: string[]) {
  let prev: { key: string; outcome: string } | undefined;
  let lastAdded = 0;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const arg = `arg-${key}`;
    const t0 = now();
    const cutHere = cfg.cutStep === i;
    if (cutHere && cfg.cut === "before_combined_send") die("before_combined_send");
    const pPut = prev
      ? append("confirm_prepare", { confirm: prev, prepare: prep(key, arg) }, { cutBeforeAck: cutHere && cfg.cut === "before_combined_ack" })
      : append("prepare", { prepare: prep(key, arg) });
    let eff: ReturnType<typeof dest.send> | undefined;
    if (cfg.fault === "early_dispatch") eff = dest.send(key, arg, W);
    const p = await pPut;
    if (!p.ok) {
      log({ ev: "held", key, why: `prepare_${p.status}`, lookup: p.lookup });
      return;
    }
    if (prev) log({ ev: "receipt", key: prev.key });
    if (cutHere && cfg.cut === "after_combined_ack") die("after_combined_ack");
    const e = await (eff ?? dest.send(key, arg, W));
    if (i > 0) log({ ev: "step", mode: "adjacent", key: keys[i - 1], added: lastAdded, puts: 1 });
    lastAdded = p.t1 - p.t0;
    prev = { key, outcome: e.outcome };
    void t0;
  }
  // drain: flush the final confirmation now, never wait for a future caller
  const d = await append("confirm", { confirm: prev! });
  if (!d.ok) return log({ ev: "held", key: prev!.key, why: `drain_${d.status}` });
  log({ ev: "receipt", key: prev!.key });
  log({ ev: "step", mode: "adjacent", key: prev!.key, added: lastAdded + (d.t1 - d.t0), puts: 2, drain: d.t1 - d.t0 });
}

// Pre-F8 control: standalone delegation write, prepare, outcome and a second receipt write per step.
async function old4(key: string, arg: string) {
  const a = await append("delegation", { ref: { key } });
  const p = await append("prepare", { prepare: prep(key, arg) });
  if (!a.ok || !p.ok) return log({ ev: "held", key });
  const e = await dest.send(key, arg, W);
  const c = await append("confirm", { confirm: { key, outcome: e.outcome } });
  const r = await append("receipt", { ref: { key } });
  log({ ev: "receipt", key });
  log({ ev: "step", mode: "old4", key, added: a.t1 - a.t0 + (p.t1 - p.t0) + (c.t1 - c.t0) + (r.t1 - r.t0), puts: 4 });
}

// Successor: rebuild from LIST + verified GETs, then decide each caller retry without SQL.
async function recover() {
  const { keys } = await listAll(cfg.store, `${cfg.stream}/`);
  const st = new Map<string, { arg: string; prepared: boolean; confirmed: boolean }>();
  let pred = "genesis";
  for (const [i, k] of keys.entries()) {
    const g = await s3(cfg.store, "GET", k);
    const r = JSON.parse(g.text()) as Rec;
    if (r.seq !== i + 1 || r.pred !== pred || r.schema !== "belljar.record/1") {
      log({ ev: "gap", at: k });
      break;
    }
    pred = digest(g.data);
    tip = r.seq;
    tipDigest = pred;
    if (r.prepare) st.set(r.prepare.key, { arg: r.prepare.arg, prepared: true, confirmed: false });
    if (r.confirm) {
      const s = st.get(r.confirm.key) ?? { arg: "", prepared: false, confirmed: false };
      s.confirmed = true;
      st.set(r.confirm.key, s);
    }
  }
  log({ ev: "recovered", records: tip, keys: [...st.entries()] });
  // the successor inherits uncertainty: while any step is pending, the stream takes no new prepare
  const pending = () => [...st.values()].some((s) => s.prepared && !s.confirmed);
  for (const { key, arg } of cfg.retries ?? []) {
    const s = st.get(key);
    if (s?.prepared && s.arg !== digest(arg)) log({ ev: "decision", key, d: "refused_changed_digest" });
    else if (s?.confirmed) log({ ev: "decision", key, d: "existing_receipt" });
    else if (s?.prepared) log({ ev: "decision", key, d: "held_pending" });
    else if (pending()) log({ ev: "decision", key, d: "blocked_by_pending" });
    else {
      log({ ev: "decision", key, d: "fresh_prepare" });
      await standalone(key, arg);
      st.set(key, { arg: digest(arg), prepared: true, confirmed: events.some((e: any) => e.ev === "receipt" && e.key === key) });
    }
  }
}

const keys = (r: number) => Array.from({ length: cfg.n }, (_, i) => `${cfg.stream.split("/").pop()}-r${r}-s${i}`);
if (cfg.mode === "recover") await recover();
else if (cfg.mode === "adjacent") for (let r = 0; r < (cfg.runs ?? 1); r++) await adjacent(keys(r));
else
  for (const k of keys(0)) {
    if (cfg.mode === "standalone") await standalone(k, `arg-${k}`);
    else if (cfg.mode === "old4") await old4(k, `arg-${k}`);
    else {
      const t0 = now();
      await dest.send(k, `arg-${k}`, W);
      log({ ev: "step", mode: "none", key: k, added: 0, e2e: now() - t0 });
    }
  }
await dest.flush();
dest.close();
flush();
process.exit(0);
