// I10/I12/I13 record_race harness: ≥8 writer processes, ≥10,000 slots, ≥10 min, lost requests/responses,
// stale epochs, SIGKILL restarts and paginated recovery; then a seeded unconditional writer that must be detected.
// usage: bun racerun.ts <scratchDir> <slots> <periodMs> [negSlots]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { destination, digest } from "./record";
import { listAll, now, type S3, s3 } from "./s3";

const [dir, slotsArg = "10200", periodArg = "59", negArg = "400"] = process.argv.slice(2);
const HERE = import.meta.dir;
const RUN = Date.now().toString(36);
const direct: S3 = { endpoint: "http://127.0.0.1:19400", bucket: "q04", ak: "q04probe", sk: "q04probe-local-only" };
const store: S3 = { ...direct, endpoint: "http://127.0.0.1:19403" };
const DEST = 19411;
const jsonl = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const ledger = join(dir, "race-ledger.jsonl");
const trace = join(dir, "race-trace.jsonl");
const destProc = Bun.spawn(["bun", join(HERE, "dest.ts"), String(DEST), ledger], { stdout: "ignore" });
const proxy = Bun.spawn(["bun", join(HERE, "proxy.ts"), "19403", "19400", "0", trace, "19404"], { stdout: "ignore" });
await Bun.sleep(500);
const ctl = await destination(DEST);
await s3(direct, "PUT", "");

async function race(name: string, slots: number, period: number, writers: number, opts: { unconditional?: number; restartEveryMs?: number; dropRate?: number; staleRate?: number }) {
  const stream = `dep/proj/${RUN}-${name}`;
  const log = join(dir, `race-${name}.jsonl`);
  await fetch("http://127.0.0.1:19404/rate", { method: "POST", body: JSON.stringify({ dropReq: opts.dropRate ?? 0, dropResp: opts.dropRate ?? 0, seed: 7 }) });
  const t0 = now() + 1000;
  const epochs = new Map<string, number>();
  const spawn = (id: string, resume: boolean) =>
    Bun.spawn(["bun", join(HERE, "race.ts"), JSON.stringify({ id, store, destPort: DEST, stream, slots, periodMs: period, t0, log, conditional: !(opts.unconditional !== undefined && id === `w${opts.unconditional}`), staleRate: opts.staleRate ?? 0, epoch: epochs.get(id) ?? 1, resume })], { stdout: "inherit", stderr: "inherit" });
  const procs = new Map<string, ReturnType<typeof Bun.spawn>>();
  for (let i = 0; i < writers; i++) procs.set(`w${i}`, spawn(`w${i}`, false));
  let restarts = 0;
  const started = now();
  const timer = opts.restartEveryMs
    ? setInterval(() => {
        const id = `w${Math.floor(Math.random() * writers)}`;
        procs.get(id)?.kill("SIGKILL");
        epochs.set(id, (epochs.get(id) ?? 1) + 1);
        restarts++;
        procs.set(id, spawn(id, true));
      }, opts.restartEveryMs)
    : undefined;
  // wait until every current writer process has exited
  for (;;) {
    const ps = [...procs.values()];
    await Promise.all(ps.map((p) => p.exited));
    if (ps.every((p, i) => p === [...procs.values()][i])) break;
  }
  if (timer) clearInterval(timer);
  const wallS = (now() - started) / 1000;
  await fetch("http://127.0.0.1:19404/clear", { method: "POST" });
  await ctl.flush();

  // ---- verification after recovery: complete paginated LIST (two page sizes), GET every record, ledger ----
  const l1 = await listAll(direct, `${stream}/`, 1000);
  const l2 = await listAll(direct, `${stream}/`, 333);
  const stored = new Map<number, { d: string; writer: string; pred: string; epoch: number }>();
  let chainBreaks = 0;
  let pred = "genesis";
  for (const k of l1.keys) {
    const g = await s3(direct, "GET", k);
    const r = JSON.parse(g.text());
    const d = digest(g.data);
    if (r.pred !== pred) chainBreaks++;
    pred = d;
    stored.set(r.seq, { d, writer: r.writer, pred: r.pred, epoch: r.epoch });
  }
  const ev = jsonl(log);
  const acks = new Map<number, { w: string; d: string }[]>();
  for (const e of ev.filter((e) => e.ev === "ack")) acks.set(e.k, [...(acks.get(e.k) ?? []), { w: e.w, d: e.d }]);
  const effects = jsonl(ledger).filter((e) => e.key.startsWith("race-") && e.tFirstByte > started - 2000);
  const effByK = new Map<number, any[]>();
  for (const e of effects) {
    const k = Number(e.key.slice(5));
    effByK.set(k, [...(effByK.get(k) ?? []), e]);
  }
  let doubleAck = 0;
  let ackMismatch = 0;
  let effectMismatch = 0;
  let dupEffects = 0;
  let ackedNoEffect = 0;
  for (const [k, a] of acks) {
    if (a.length > 1) doubleAck++;
    for (const x of a) if (stored.get(k)?.d !== x.d) ackMismatch++;
    if (!effByK.has(k)) ackedNoEffect++;
  }
  for (const [k, es] of effByK) {
    if (es.length > 1) dupEffects++;
    for (const e of es) if (e.digest !== digest(stored.get(k)?.d ?? "") || !acks.get(k)?.some((a) => a.w === e.from)) effectMismatch++;
  }
  const contiguous = [...Array(slots)].every((_, i) => stored.has(i + 1));
  const tr = jsonl(trace).filter((e) => e.ev === "req" && e.p?.includes(`${RUN}-${name}/`));
  const putsBySlotWriter = new Map<string, number>();
  for (const r of tr.filter((r) => r.m === "PUT")) putsBySlotWriter.set(`${r.p}|${r.w}`, (putsBySlotWriter.get(`${r.p}|${r.w}`) ?? 0) + 1);
  const res = {
    writers,
    slots,
    wallS: +wallS.toFixed(1),
    restarts,
    storedSlots: stored.size,
    contiguous,
    listPages: { p1000: l1.pages, p333: l2.pages, sameKeys: l1.keys.join() === l2.keys.join() },
    chainBreaks,
    ackedSlots: acks.size,
    doubleAck,
    ackDigestMismatch: ackMismatch,
    effects: effects.length,
    duplicateEffects: dupEffects,
    effectMismatch,
    ackedWithoutEffect: ackedNoEffect,
    unackedStoredSlots: [...stored.keys()].filter((k) => !acks.has(k)).length,
    heldOwn: ev.filter((e) => e.ev === "held_own").length,
    ambiguous: ev.filter((e) => e.ev === "ambiguous").length,
    retries: ev.filter((e) => e.ev === "retry").length,
    stuck: ev.filter((e) => e.ev === "stuck").length,
    resumes: ev.filter((e) => e.ev === "resumed").length,
    gapsOnResume: ev.filter((e) => e.ev === "gap").length,
    staleAttempts: ev.filter((e) => e.ev === "stale").length,
    staleAccepted: ev.filter((e) => e.ev === "stale" && e.status === 200).length,
    trace: {
      put: tr.filter((r) => r.m === "PUT").length,
      put200: tr.filter((r) => r.m === "PUT" && r.st === 200).length,
      put412: tr.filter((r) => r.m === "PUT" && r.st === 412).length,
      get: tr.filter((r) => r.m === "GET").length,
      lostReq: tr.filter((r) => r.lost === "req").length,
      lostResp: tr.filter((r) => r.lost === "resp").length,
      samePutResent: [...putsBySlotWriter.values()].filter((n) => n > 1).length,
    },
  };
  const ok = res.contiguous && res.chainBreaks === 0 && res.doubleAck === 0 && res.ackDigestMismatch === 0 && res.duplicateEffects === 0 && res.effectMismatch === 0 && res.staleAccepted === 0 && res.listPages.sameKeys && res.gapsOnResume === 0;
  console.log(name, ok ? "PASS" : "FAIL", JSON.stringify(res));
  return { ok, ...res };
}

const results: Record<string, any> = {};
results.race = await race("race", Number(slotsArg), Number(periodArg), 8, { restartEveryMs: Number(process.env.Q04_RESTART_MS ?? 20_000), dropRate: 0.003, staleRate: 0.01 });
writeFileSync(join(dir, "race-results.json"), JSON.stringify(results, null, 1));
results.negUnconditional = await race("neg-unconditional", Number(negArg), 40, 8, { unconditional: 3 });
writeFileSync(join(dir, "race-results.json"), JSON.stringify(results, null, 1));
proxy.kill();
destProc.kill();
ctl.close();
process.exit(0);
