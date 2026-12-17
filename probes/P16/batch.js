// Batch interpreter shared verbatim by both arms. A/B runs it in the host
// process over the CDP pipe; C runs it inside the extension service worker.
// Transport t: frames() -> [{key,url,main}], call(key, ops) -> results,
// armNav(key) -> Promise resolved once that frame finished loading a new document.
const SEP = "|";

function pickFrames(frames, sel) {
  if (sel === "all") return frames;
  const hit = sel === "main" ? frames.filter((f) => f.main) : frames.filter((f) => f.url.includes(sel.url));
  if (hit.length !== 1) throw new Error(`frame_select:${JSON.stringify(sel)}:${hit.length}`);
  return hit;
}

export async function runBatch(batch, t) {
  const slots = {};
  const results = [];
  for (const op of batch) {
    const t0 = performance.now();
    const r = await runOp(op, t, slots);
    r.ms = performance.now() - t0;
    if (op.probe) {
      const want = op.probe === "stale" ? /^stale_/ : /^ambiguous$/;
      r.probe = op.probe;
      r.refusedCorrectly = !r.ok && want.test(r.refusal || "");
    }
    results.push(r);
    if (!op.probe && !r.ok) return { ok: false, failedAt: results.length - 1, results };
  }
  return { ok: true, results };
}

async function runOp(op, t, slots) {
  const frames = await t.frames();
  if (op.op === "observe") {
    const fs = pickFrames(frames, op.frame);
    const per = await Promise.all(fs.map((f) => t.call(f.key, [{ op: "observe", query: op.query }])));
    const items = per.flatMap((res, i) => res[0].map((c) => ({ ...c, ref: fs[i].key + SEP + c.ref, frameUrl: fs[i].url })));
    if (op.save) {
      if (items.length !== 1) return { ok: false, refusal: items.length ? "ambiguous" : "not_found", items };
      slots[op.save] = items[0].ref;
    }
    return { ok: true, items };
  }
  if (op.op === "act") {
    let key;
    const fop = { op: "act", action: op.action, value: op.value, expect: op.expect };
    if (op.ref) {
      const full = op.ref.startsWith("$") ? slots[op.ref.slice(1)] : op.ref;
      const i = full.indexOf(SEP);
      key = full.slice(0, i);
      fop.ref = full.slice(i + 1);
      if (!frames.some((f) => f.key === key)) return { ok: false, refusal: "stale_frame" };
    } else {
      key = pickFrames(frames, op.frame)[0].key;
      fop.query = op.query;
    }
    const nav = op.expect?.navigation ? t.armNav(key) : null;
    const [r] = await t.call(key, [fop]);
    if (!r.ok) return r;
    r.fullRef = key + SEP + r.ref;
    if (op.save) slots[op.save] = r.fullRef;
    if (!nav) return r;
    await nav;
    if (!op.expect.then) return { ok: true, verified: true };
    const [c] = await t.call(key, [{ op: "check", expect: op.expect.then }]);
    return { ok: c.ok, verified: c.ok, ...(c.ok ? {} : { refusal: "postcondition_failed" }) };
  }
  if (op.op === "extract") {
    const f = pickFrames(frames, op.frame)[0];
    const [r] = await t.call(f.key, [{ op: "extract", schema: op.schema }]);
    for (const row of r.rows) row._ref = f.key + SEP + row._ref;
    return { ok: true, url: r.url, rows: r.rows };
  }
  if (op.op === "readAttr") {
    const byKey = new Map();
    op.refs.forEach((full, i) => {
      const k = full.slice(0, full.indexOf(SEP));
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(i);
    });
    const values = new Array(op.refs.length);
    await Promise.all(
      [...byKey].map(async ([k, idxs]) => {
        if (!frames.some((f) => f.key === k)) return idxs.forEach((i) => (values[i] = { refusal: "stale_frame" }));
        const refs = idxs.map((i) => op.refs[i].slice(k.length + 1));
        const [vs] = await t.call(k, [{ op: "readAttr", refs, attr: op.attr }]);
        idxs.forEach((i, j) => (values[i] = vs[j]));
      }),
    );
    return { ok: true, values };
  }
  return { ok: false, refusal: "bad_op" };
}
