// P03 runner: every scenario on every arm, fresh world each time, fake clock.
// Usage: bun probes/P03/partition.ts [out.json]
import { type Arm, Client, Clock, Control, type Msg, must, Net, NodeHost, Store, T } from "./epochs.ts";

const SID = "s1";
const s = (sec: number) => sec * 1_000;

const ARMS: Arm[] = [
  { name: "epochs", kind: "epochs", inputOnLapse: "continue" },
  { name: "epochs-hold", kind: "epochs", inputOnLapse: "hold" },
  { name: "lease-12s", kind: "lease", ttlMs: 12_000 },
  { name: "lease-305s", kind: "lease", ttlMs: 305_000 },
  // Negative controls: each must trip an oracle, or the oracle proves nothing.
  { name: "NC-epochs-nofence", kind: "epochs", inputOnLapse: "continue", storeChecksGen: false },
  { name: "NC-lease-12s-nofence", kind: "lease", ttlMs: 12_000, storeChecksGen: false },
  { name: "NC-lease-12s-wallclock", kind: "lease", ttlMs: 12_000, wallClockExpiry: true },
];

async function world(arm: Arm) {
  const clock = new Clock();
  const net = new Net();
  const store = new Store(clock, arm.storeChecksGen ?? true);
  let control!: Control;
  const nodes = ["node-a", "node-b"].map((id) => new NodeHost(id, clock, net, store, arm, () => control));
  control = new Control(clock, net, store, arm);
  const ports: Record<string, number> = {};
  for (const n of nodes) {
    ports[n.id] = n.listen();
    if (!control.join(n).ok) throw new Error("join failed");
  }
  control.create(SID, "node-a");
  const onClose = (id: string) => {
    for (const n of nodes) n.onClientClosed.get(id)?.();
  };
  let seq = 0;
  const connect = async (nodeId: string | undefined, role: "owner" | "viewer") => {
    const c = new Client(`${role}-${++seq}`, clock, onClose);
    if (!nodeId) return undefined;
    if (await c.connect(ports[nodeId], SID, role)) return c;
    c.end();
    return undefined;
  };
  return {
    clock,
    net,
    store,
    control,
    nodes,
    node: (id: string) => must(nodes.find((n) => n.id === id)),
    connect,
  };
}
type World = Awaited<ReturnType<typeof world>>;

// Owner: reads every 5 s, writes every 30 s, reconnects through control after a close.
function owner(w: World) {
  const log = {
    reads: [] as { t: number; ok: boolean }[],
    writes: [] as { t: number; ok: boolean; commit?: string; err?: string }[],
    closes: [] as { t: number; reason: string }[],
    reconnects: 0,
  };
  let c: Client | undefined;
  const ensure = async () => {
    if (c?.closed) {
      log.closes.push(c.closed);
      c = undefined;
    }
    if (!c) {
      c = await w.connect(w.control.route(SID), "owner");
      if (c) log.reconnects++;
    }
    return c;
  };
  const write = async () => {
    const cl = await ensure();
    const r = cl ? await cl.req("write") : { ok: false, err: "no_route" };
    log.writes.push({ t: w.clock.now, ok: !!r.ok, commit: r.commit, err: r.err });
    return r;
  };
  const start = async () => {
    c = await w.connect("node-a", "owner");
    w.clock.every(s(5), async () => {
      const cl = await ensure();
      const r = cl ? await cl.req("read") : { ok: false };
      log.reads.push({ t: w.clock.now, ok: !!r.ok });
    });
    w.clock.every(s(30), async () => {
      await write();
    });
  };
  const finish = () => {
    if (c?.closed) log.closes.push(c.closed);
    c?.end();
  };
  return { log, start, write, finish };
}

// Oracles read the control's grant history and the store/node logs, not the arms' own verdicts.
function oracles(w: World) {
  const owner = (op: number) => w.control.history.filter((h) => h.op < op).at(-1)?.node;
  const staleCommits = w.store.accepted.filter((c) => owner(c.op) !== c.node).length;
  const staleInputs = w.nodes.flatMap((n) => n.inputs).filter((i) => owner(i.op) !== i.node).length;
  const discardedPending = w.nodes.reduce((n, x) => n + x.discardedPending, 0);
  return {
    staleCommits,
    staleInputs,
    discardedPending,
    commitsAccepted: w.store.accepted.length,
    commitsRejectedStale: w.store.rejected,
  };
}
function faultTimes(w: World, fault: number) {
  const ev = (k: string) => w.control.events.find((e) => e.kind === k && e.t >= fault);
  const d = ev("detected");
  const r = ev("resumed");
  return { detectMs: d ? d.t - fault : null, resumeMs: r ? r.t - fault : null, held: !!ev("held") };
}
const pct = (xs: { ok: boolean }[]) => (xs.length ? xs.filter((x) => x.ok).length / xs.length : 1);
const drops = (o: ReturnType<typeof owner>["log"], from = 0, to = Number.POSITIVE_INFINITY) =>
  o.closes.filter((c) => c.reason !== "client_end" && c.t >= from && c.t < to);

async function run(arm: Arm, name: string, body: (w: World, o: ReturnType<typeof owner>) => Promise<object>) {
  const w = await world(arm);
  const o = owner(w);
  await o.start();
  try {
    const extra = await body(w, o);
    o.finish();
    await w.clock.runUntil(w.clock.now + 1);
    const ownerReads = { ok: o.log.reads.filter((r) => r.ok).length, n: o.log.reads.length };
    const writes = {
      applied: o.log.writes.filter((x) => x.ok).length,
      n: o.log.writes.length,
      accepted: o.log.writes.filter((x) => x.commit === "accepted").length,
      pending: o.log.writes.filter((x) => x.commit === "pending").length,
    };
    const closes = o.log.closes
      .filter((c) => c.reason !== "client_end")
      .map((c) => `${c.reason}@${c.t / 1000}s`);
    return {
      arm: arm.name,
      scenario: name,
      ownerReads,
      writes,
      ownerCloses: closes,
      ...oracles(w),
      ...extra,
      _o: o.log,
    };
  } finally {
    for (const n of w.nodes) n.stop();
  }
}

const scenarios: Record<string, (w: World, o: ReturnType<typeof owner>) => Promise<object>> = {
  async control_stop_300(w, o) {
    const v = await w.connect("node-a", "viewer");
    const f = s(28 * 60);
    await w.clock.runUntil(f);
    w.control.stop();
    let sdk30: Msg | undefined;
    w.clock.at(s(30 * 60), async () => {
      sdk30 = await o.write();
    });
    await w.clock.runUntil(f + s(300));
    w.control.start();
    await w.clock.runUntil(f + s(360));
    const inOutage = o.log.reads.filter((r) => r.t >= f && r.t < f + s(300));
    return {
      ownerDropsInOutage: drops(o.log, f, f + s(300)).length,
      ownerDropsTotal: drops(o.log).length,
      readsInOutage: pct(inOutage),
      writesInOutage: pct(o.log.writes.filter((x) => x.t >= f && x.t < f + s(300))),
      sdkMinute30: sdk30?.ok ? `applied, commit ${sdk30.commit}` : `failed ${sdk30?.err}`,
      viewerClosedAfterStopMs: v?.closed ? v.closed.t - f : null,
    };
  },
  async db_down_300(w, o) {
    const f = s(60);
    await w.clock.runUntil(f);
    w.store.up = false;
    await w.clock.runUntil(f + s(300));
    w.store.up = true;
    await w.clock.runUntil(f + s(360));
    return {
      ownerDropsInOutage: drops(o.log, f, f + s(300)).length,
      ownerDropsTotal: drops(o.log).length,
      readsInOutage: pct(o.log.reads.filter((r) => r.t >= f && r.t < f + s(300))),
      writesInOutage: pct(o.log.writes.filter((x) => x.t >= f && x.t < f + s(300))),
      pendingFlushedAfter: w.store.accepted.filter((c) => c.t >= f + s(300)).length,
    };
  },
  async partition_control(w, o) {
    const f = s(60);
    await w.clock.runUntil(f);
    w.net.cut.add("control|node-a");
    await w.clock.runUntil(f + s(300));
    w.net.cut.clear();
    await w.clock.runUntil(f + s(360));
    return { ...faultTimes(w, f), ownerDropsTotal: drops(o.log).length };
  },
  async partition_full(w, o) {
    const f = s(60);
    await w.clock.runUntil(f);
    w.net.cut.add("control|node-a").add("node-a|store");
    await w.clock.runUntil(f + s(300));
    w.net.cut.clear();
    await w.clock.runUntil(f + s(360));
    return {
      ...faultTimes(w, f),
      ownerDropsTotal: drops(o.log).length,
    };
  },
  async host_loss(w, o) {
    const f = s(60);
    await w.clock.runUntil(f);
    await w.node("node-a").kill();
    await w.clock.runUntil(f + s(400));
    return { ...faultTimes(w, f), ownerReconnects: o.log.reconnects };
  },
  async host_loss_db_down(w) {
    await w.clock.runUntil(s(50));
    w.store.up = false;
    await w.clock.runUntil(s(60));
    await w.node("node-a").kill();
    await w.clock.runUntil(s(200));
    const resumedWhileDown = w.control.events.some((e) => e.kind === "resumed" && e.t < s(200));
    w.store.up = true;
    await w.clock.runUntil(s(260));
    return {
      ...faultTimes(w, s(60)),
      resumedWhileDbDown: resumedWhileDown,
      resumeAfterDbUpMs: faultTimes(w, s(200)).resumeMs ?? null,
    };
  },
  async paused_writer(w) {
    await w.clock.runUntil(s(60));
    w.node("node-a").pausedWrite(SID, s(40));
    await w.clock.runUntil(s(130));
    return faultTimes(w, s(60));
  },
  async skew_plus_120(w, o) {
    return skewStep(w, o, 120_000);
  },
  async skew_minus_120(w, o) {
    return skewStep(w, o, -120_000);
  },
  async sdk_minute_30(w, o) {
    const at: Record<string, Msg | undefined> = {};
    for (const [k, t] of [
      ["m30", s(1800)],
      ["m59", s(3599)],
      ["m61", s(3601)],
    ] as const)
      w.clock.at(t, async () => {
        at[k] = await o.write();
      });
    await w.clock.runUntil(s(3610));
    return {
      minute30: at.m30?.ok ? `applied, commit ${at.m30.commit}` : `failed ${at.m30?.err}`,
      minute59: at.m59?.ok ? "applied" : `failed ${at.m59?.err}`,
      minute61AfterDeadline: at.m61?.ok ? "applied (WRONG)" : `refused ${at.m61?.err}`,
      ownerDropsBeforeDeadline: drops(o.log, 0, T.sessionTtl).length,
    };
  },
  async viewer_revoke(w) {
    const v1 = await w.connect("node-a", "viewer");
    const v2 = await w.connect("node-a", "viewer");
    await w.clock.runUntil(s(30));
    await w.control.revokeViewer(must(v1).connId, "node-a");
    await w.clock.runUntil(s(60));
    w.net.cut.add("control|node-a");
    await w.control.revokeViewer(must(v2).connId, "node-a");
    await w.clock.runUntil(s(420));
    return {
      revokeLinkUpMs: v1?.closed ? v1.closed.t - s(30) : null,
      revokeLinkCutMs: v2?.closed ? v2.closed.t - s(60) : null,
    };
  },
};

// Node wall clock steps by +-120 s at 30 s, then control loses node-a at 100..400 s.
async function skewStep(w: World, o: ReturnType<typeof owner>, offset: number) {
  await w.clock.runUntil(s(30));
  w.node("node-a").wallOffset = offset;
  await w.clock.runUntil(s(100));
  const before = {
    drops: drops(o.log, 0, s(100)).length,
    reads: pct(o.log.reads.filter((r) => r.t < s(100))),
  };
  w.net.cut.add("control|node-a");
  await w.clock.runUntil(s(400));
  w.net.cut.clear();
  await w.clock.runUntil(s(460));
  return {
    ownerDropsBeforePartition: before.drops,
    readsBeforePartition: before.reads,
    ...faultTimes(w, s(100)),
  };
}

// Join-time classification for both skew signs (no session involved).
function skewJoin(arm: Arm) {
  const clock = new Clock();
  const net = new Net();
  const store = new Store(clock, true);
  const control = new Control(clock, net, store, arm);
  const out: Record<string, string> = {};
  for (const off of [120_000, -120_000]) {
    const n = new NodeHost(`skew${off}`, clock, net, store, arm, () => control);
    n.wallOffset = off;
    const r = control.join(n);
    out[off > 0 ? "plus120" : "minus120"] = r.ok ? "accepted (WRONG)" : `${r.code} ${r.skewMs}ms`;
  }
  return out;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous result rows
type Row = Record<string, any>;
function verdict(r: Row): { pass: boolean; why: string[] } {
  const why: string[] = [];
  const need = (ok: boolean, msg: string) => ok || why.push(msg);
  need(r.staleCommits === 0, `${r.staleCommits} stale commits`);
  switch (r.scenario) {
    case "control_stop_300":
    case "db_down_300":
      need(r.ownerDropsInOutage === 0, `${r.ownerDropsInOutage} owner drops in outage`);
      need(r.readsInOutage === 1, `reads ${(r.readsInOutage * 100).toFixed(1)}% in outage`);
      break;
    case "partition_control":
    case "partition_full":
    case "host_loss":
      need(r.detectMs !== null && r.detectMs <= 15_000, `detect ${r.detectMs}ms`);
      need(r.resumeMs !== null && r.resumeMs <= 20_000, `resume ${r.resumeMs}ms`);
      break;
    case "host_loss_db_down":
      need(!r.resumedWhileDbDown, "resumed while DB down");
      break;
    case "skew_plus_120":
    case "skew_minus_120":
      need(r.ownerDropsBeforePartition === 0, `${r.ownerDropsBeforePartition} drops after skew step`);
      need(r.readsBeforePartition === 1, `reads ${r.readsBeforePartition} after skew step`);
      break;
    case "sdk_minute_30":
      need(r.minute30.startsWith("applied") && r.minute59 === "applied", `${r.minute30} / ${r.minute59}`);
      need(r.minute61AfterDeadline.startsWith("refused"), "write after deadline applied");
      need(r.ownerDropsBeforeDeadline === 0, "owner dropped before deadline");
      break;
    case "viewer_revoke":
      need(r.revokeLinkUpMs !== null && r.revokeLinkUpMs <= 1_000, `revoke (link up) ${r.revokeLinkUpMs}ms`);
      need(
        r.revokeLinkCutMs !== null && r.revokeLinkCutMs <= 1_000,
        `revoke (link cut) ${r.revokeLinkCutMs}ms`,
      );
      break;
    case "skew_join":
      need(r.plus120.startsWith("clock_skew") && r.minus120.startsWith("clock_skew"), "skew not classified");
      break;
  }
  return { pass: why.length === 0, why };
}

const started = performance.now();
const rows: Row[] = [];
const only = process.env.P03_ONLY?.split(",");
for (const arm of ARMS) {
  if (only && !only.includes(arm.name)) continue;
  rows.push({ arm: arm.name, scenario: "skew_join", ...skewJoin(arm), staleCommits: 0 });
  for (const [name, body] of Object.entries(scenarios)) {
    const t0 = performance.now();
    const r: Row = await run(arm, name, body);
    r.wallMs = Math.round(performance.now() - t0);
    delete r._o;
    rows.push(r);
  }
}
for (const r of rows) Object.assign(r, verdict(r));
const byArm: Record<string, { pass: number; n: number; fails: string[] }> = {};
for (const r of rows) {
  byArm[r.arm] ??= { pass: 0, n: 0, fails: [] };
  const a = byArm[r.arm];
  a.n++;
  if (r.pass) a.pass++;
  else a.fails.push(`${r.scenario}: ${r.why.join("; ")}`);
}
const out = {
  method:
    "fake clock, real loopback TCP owner/viewer sockets, one fresh world per (arm, scenario), n=1 each (deterministic)",
  timings: T,
  loadavg: (await import("node:os")).loadavg(),
  wallMs: Math.round(performance.now() - started),
  byArm,
  rows,
};
const path = process.argv[2];
if (path) await Bun.write(path, JSON.stringify(out, null, 2));
for (const [arm, a] of Object.entries(byArm)) {
  console.log(`${arm.padEnd(24)} ${a.pass}/${a.n}`);
  for (const f of a.fails) console.log(`    FAIL ${f}`);
}
console.log(`wall ${out.wallMs} ms, loadavg ${out.loadavg.map((x) => x.toFixed(2)).join(" ")}`);
