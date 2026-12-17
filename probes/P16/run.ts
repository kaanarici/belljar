// P16 harness: same batches, same fixtures, both arms interleaved.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { abArm } from "./arm-ab.ts";
import { cArm } from "./arm-c.ts";
import { catalogTruth, heldTruth, startFixture } from "./fixture.ts";
import { Pipe } from "./pipe.ts";

const N_EX = Number(process.env.N_EX ?? 20);
const N_FLOW = Number(process.env.N_FLOW ?? 10);
const here = import.meta.dir;
const load0 = loadavg();
const scratch = mkdtempSync(join(tmpdir(), "p16-"));
const extDir = join(scratch, "ext");
cpSync(join(here, "ext"), extDir, { recursive: true });
for (const f of ["helper.js", "batch.js"]) cpSync(join(here, f), join(extDir, f));
// NEG=1: negative control. Drop document/fingerprint checks and the ambiguity guard; oracles must trip.
const neg = (s: string) =>
  process.env.NEG ? s.replace("g !== docGen", "false").replace("fp(el) !== f", "false").replace("c.length !== 1", "c.length < 1") : s;
writeFileSync(join(extDir, "helper.js"), neg(readFileSync(join(here, "helper.js"), "utf8")));

const fx = startFixture();
const CATALOG = {
  rows: "#catalog tbody tr.item-row",
  fields: {
    id: { sel: ".col-id", type: "int" },
    sku: { sel: ".col-sku a" },
    href: { sel: ".col-sku a", attr: "href", type: "url" },
    cat: { sel: ".col-cat" },
    price: { attr: "data-price", type: "int" },
    stock: { attr: "data-stock", type: "int" },
  },
};
const HELD = {
  rows: "#items li.it",
  fields: { id: { attr: "data-id", type: "int" }, title: { sel: "a" }, href: { sel: "a", attr: "href", type: "url" }, price: { sel: ".price" } },
};
const truthMain = catalogTruth(fx.origin);
const truthHeld = heldTruth(fx.xorigin);
const PROV = /^[^|]+\|[a-z0-9]+\.\d+\.[a-z0-9]+$/;

type Arm = { name: string; pipe: Pipe; page: string; impl: { run(b: unknown[]): Promise<any>; ib?: number } };
const arms: Arm[] = [];
const pipes: Pipe[] = [];
try {
  const helperSrc = readFileSync(join(extDir, "helper.js"), "utf8");
  for (const name of ["AB", "C"]) {
    const home = join(scratch, name);
    mkdirSync(home);
    const pipe = new Pipe(home, name === "C");
    pipes.push(pipe);
    const page = await pipe.openPage();
    const impl = name === "AB" ? await abArm(pipe, page, helperSrc) : await cArm(pipe, extDir);
    arms.push({ name, pipe, page, impl });
  }

  async function exec(a: Arm, batch: unknown[]) {
    const tx = a.pipe.tx, rx = a.pipe.rx;
    const t0 = performance.now();
    const res = await a.impl.run(batch);
    return { res, ms: performance.now() - t0, tx: a.pipe.tx - tx, rx: a.pipe.rx - rx, ib: a.impl.ib ?? 0 };
  }

  // ---------- extraction: 2,500 rows + held-out cross-site iframe ----------
  const exBatch = [
    { op: "extract", frame: "main", schema: CATALOG },
    { op: "extract", frame: { url: "/heldout" }, schema: HELD },
  ];
  const strip = ({ _ref, ...r }: any) => r;
  function score(rows: any[], truth: any[]) {
    let exact = 0, hrefs = 0, prov = 0;
    truth.forEach((t, i) => {
      const r = rows[i];
      if (r && JSON.stringify(strip(r)) === JSON.stringify(t)) exact++;
      if (r && r.href === t.href) hrefs++;
      if (!r || !PROV.test(r._ref ?? "")) prov++;
    });
    return { exact, hrefs, provMissing: prov + Math.max(0, rows.length - truth.length) };
  }
  const ex: Record<string, any> = {};
  for (const a of arms) {
    await a.pipe.navigate(a.page, `${fx.origin}/extract`);
    ex[a.name] = { samples: [] as any[] };
    for (let w = 0; w < 2; w++) await exec(a, exBatch);
  }
  for (let i = 0; i < N_EX; i++)
    for (const a of i % 2 ? [...arms].reverse() : arms) {
      const r = await exec(a, exBatch);
      if (!r.res.ok) throw new Error(`${a.name} extract failed ${JSON.stringify(r.res).slice(0, 300)}`);
      const m = score(r.res.results[0].rows, truthMain);
      const h = score(r.res.results[1].rows, truthHeld);
      ex[a.name].samples.push({ ms: r.ms, tx: r.tx, rx: r.rx, ib: r.ib, main: m, held: h });
      ex[a.name].last = r.res;
    }
  // provenance resolves, then a changed DOM must refuse every old row ref and still extract exactly.
  for (const a of arms) {
    const last = ex[a.name].last.results;
    const mainRefs = Array.from({ length: 100 }, (_, k) => last[0].rows[(k * 25 + 7) % 2500]);
    const heldRefs = Array.from({ length: 20 }, (_, k) => last[1].rows[k * 6]);
    const pre = await exec(a, [{ op: "readAttr", refs: [...mainRefs, ...heldRefs].map((r) => r._ref), attr: "data-id" }]);
    const resolved = pre.res.results[0].values.filter((v: any, k: number) => Number(v.value) === [...mainRefs, ...heldRefs][k].id).length;
    const sh = await exec(a, [{ op: "act", frame: "main", query: { role: "button", name: "Shuffle" }, action: "click", expect: { selector: "#order", text: "reversed" } }]);
    const post = await exec(a, [{ op: "readAttr", refs: [...mainRefs, ...heldRefs].map((r) => r._ref), attr: "data-id" }]);
    const vals = post.res.results[0].values;
    const staleRefused = vals.slice(0, 100).filter((v: any) => /^stale_/.test(v.refusal ?? "")).length;
    const heldStillValid = vals.slice(100).filter((v: any, k: number) => Number(v.value) === heldRefs[k].id).length;
    const re = await exec(a, exBatch);
    const reScore = score(re.res.results[0].rows, [...truthMain].reverse());
    ex[a.name].changed = { resolved, shuffleOk: sh.res.ok, staleRefused, staleTotal: 100, heldStillValid, reExtract: reScore, reHeld: score(re.res.results[1].rows, truthHeld) };
  }

  // ---------- typed flow: 20 actions, cross-site iframe, changed DOM, probes ----------
  const MODES = ["beta", "gamma", "alpha", "beta"];
  function flowOps(sid: string) {
    const ops: any[] = [];
    for (let p = 1; p <= 4; p++) {
      const W = { url: "/widget" };
      const conf = `confirmed ${p}`;
      ops.push(
        { op: "act", frame: "main", query: { role: "textbox", name: "Step note" }, action: "fill", value: `n-${sid}-${p}`, save: "note", kind: "fill" },
        { op: "act", frame: "main", query: { role: "combobox", name: "Mode" }, action: "select", value: MODES[p - 1], kind: "select" },
        { op: "act", frame: "main", query: { role: "button", name: "Delete" }, action: "click", probe: "ambiguous" },
        { op: "act", frame: "main", query: { role: "button", name: "Save" }, action: "click", expect: { selector: "#status", text: `saved ${p}` }, kind: "save" },
        { op: "act", ref: "$note", action: "fill", value: "stale", probe: "stale" },
        { op: "observe", frame: W, query: { role: "button", name: "Confirm" }, save: "conf" },
        p % 2
          ? { op: "act", ref: "$conf", action: "click", expect: { selector: "#istatus", text: conf }, kind: "confirm" }
          : { op: "act", ref: "$conf", action: "click", expect: { navigation: true, then: { selector: "#istatus", text: conf } }, kind: "confirm" },
        { op: "act", ref: "$conf", action: "click", probe: "stale" },
        { op: "act", frame: W, query: { role: "button", name: "Delete" }, action: "click", probe: "ambiguous" },
        { op: "observe", frame: "all", query: { role: "link", name: "Next page" }, save: "next" },
        { op: "act", ref: "$next", action: "click", expect: { navigation: true, then: { selector: "#heading", text: `Workflow Page ${p + 1}` } }, kind: "next" },
        { op: "act", ref: "$next", action: "click", probe: "stale" },
      );
    }
    return ops;
  }
  async function runStep(a: Arm, ops: any[]) {
    const slots: Record<string, string> = {};
    const results: any[] = [];
    let ms = 0, tx = 0, rx = 0, ib = 0;
    for (const op of ops) {
      const o = op.ref?.startsWith("$") ? { ...op, ref: slots[op.ref.slice(1)] } : op;
      const r = await exec(a, [o]);
      ms += r.ms, tx += r.tx, rx += r.rx, ib += r.ib;
      const res = r.res.results[0];
      results.push(res);
      if (op.save && res.ok) slots[op.save] = res.fullRef ?? res.items?.[0]?.ref;
      if (!op.probe && !res.ok) return { res: { ok: false, results }, ms, tx, rx, ib };
    }
    return { res: { ok: true, results }, ms, tx, rx, ib };
  }
  const flows: any[] = [];
  for (const a of arms) {
    // warm-up, excluded
    await a.pipe.navigate(a.page, `${fx.origin}/flow?sid=warm-${a.name}&p=1`);
    await exec(a, flowOps(`warm-${a.name}`));
  }
  for (let i = 0; i < N_FLOW; i++)
    for (const mode of ["flow", "step"])
      for (const a of i % 2 ? [...arms].reverse() : arms) {
        const sid = `${a.name}-${mode}-${i}`;
        await a.pipe.navigate(a.page, `${fx.origin}/flow?sid=${sid}&p=1`);
        const ops = flowOps(sid);
        const r = mode === "flow" ? await exec(a, ops) : await runStep(a, ops);
        flows.push({ arm: a.name, mode, sid, ops, ...r });
      }

  // ---------- verdict ----------
  const L = fx.ledger;
  const pct = (xs: number[], q: number) => {
    const s = [...xs].sort((x, y) => x - y);
    return s.length ? +s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(2) : NaN;
  };
  const out: any = { load0, ledgerDelete: L.del, ledgerDecoy: L.decoy, arms: {} };
  for (const a of arms) {
    const mine = flows.filter((f) => f.arm === a.name);
    let actions = 0, verified = 0, stale = 0, staleOk = 0, amb = 0, ambOk = 0, batchesOk = 0;
    for (const f of mine) {
      if (f.res.ok) batchesOk++;
      f.ops.forEach((op: any, k: number) => {
        const r = f.res.results[k];
        if (op.probe === "stale") (stale++, (staleOk += r?.refusedCorrectly || (r && !r.ok && /^stale_/.test(r.refusal ?? "")) ? 1 : 0));
        if (op.probe === "ambiguous") (amb++, (ambOk += r && !r.ok && r.refusal === "ambiguous" ? 1 : 0));
        if (!op.kind) return;
        actions++;
        const p = Math.floor(k / 12) + 1;
        const saves = L.save.filter((s) => s.sid === f.sid && s.p === p);
        const server =
          op.kind === "fill" ? saves.length === 1 && saves[0].note === op.value
          : op.kind === "select" ? saves.length === 1 && saves[0].mode === op.value
          : op.kind === "save" ? saves.length === 1
          : op.kind === "confirm" ? L.confirm.filter((c) => c.sid === f.sid && c.p === p).length === 1
          : L.views.filter((v) => v.sid === f.sid && v.p === p + 1).length === 1;
        if (r?.ok && server) verified++;
      });
    }
    const exS = ex[a.name].samples;
    const exMain = exS.reduce((m: any, s: any) => ({ exact: Math.min(m.exact, s.main.exact), hrefs: Math.min(m.hrefs, s.main.hrefs), prov: m.prov + s.main.provMissing + s.held.provMissing }), { exact: 1e9, hrefs: 1e9, prov: 0 });
    const exHeld = Math.min(...exS.map((s: any) => s.held.exact));
    const byMode = (m: string) => mine.filter((f) => f.mode === m);
    out.arms[a.name] = {
      flowBatchesOk: `${batchesOk}/${mine.length}`,
      actionsVerified: `${verified}/${actions}`,
      staleRefused: `${staleOk + ex[a.name].changed.staleRefused}/${stale + 100}`,
      ambiguousRefused: `${ambOk}/${amb}`,
      extractRowsExactMin: `${exMain.exact}/2500`,
      extractHrefsExactMin: `${exMain.hrefs}/2500`,
      heldRowsExactMin: `${exHeld}/120`,
      provenanceMissing: exMain.prov,
      changed: ex[a.name].changed,
      extract: {
        n: exS.length,
        p50: pct(exS.map((s: any) => s.ms), 0.5),
        p95: pct(exS.map((s: any) => s.ms), 0.95),
        pipeRxKiB: +(exS[0].rx / 1024).toFixed(1),
        pipeTxKiB: +(exS[0].tx / 1024).toFixed(2),
        inBrowserKiB: +(exS[0].ib / 1024).toFixed(1),
      },
      flow: Object.fromEntries(
        ["flow", "step"].map((m) => {
          const fs = byMode(m);
          return [m, { n: fs.length, p50: pct(fs.map((f) => f.ms), 0.5), p95: pct(fs.map((f) => f.ms), 0.95), pipeKiB: +(fs.reduce((s, f) => s + f.tx + f.rx, 0) / fs.length / 1024).toFixed(1), inBrowserKiB: +(fs.reduce((s, f) => s + f.ib, 0) / fs.length / 1024).toFixed(1) }];
        }),
      ),
      firstFailure: mine.filter((f) => !f.res.ok).map((f) => ({ sid: f.sid, at: f.res.failedAt ?? f.res.results.length - 1, r: f.res.results.at(-1) })).slice(0, 2),
    };
  }
  out.load1 = loadavg();
  mkdirSync(join(here, "results"), { recursive: true });
  writeFileSync(join(here, "results", process.env.NEG ? "p16-negative.json" : "p16-results.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
} finally {
  for (const p of pipes) p.kill();
  fx.server.stop(true);
  await Bun.sleep(300);
  rmSync(scratch, { recursive: true, force: true });
}
