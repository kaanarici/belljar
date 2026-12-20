// record_race writer: races every slot of one stream with If-None-Match: *, on a shared schedule.
// usage: bun race.ts '<json config>'
import { appendFileSync } from "node:fs";
import { destination, digest, encode, type Rec, slot } from "./record";
import { listAll, now, type S3, s3 } from "./s3";

const c: { id: string; store: S3; destPort: number; stream: string; slots: number; periodMs: number; t0: number; log: string; conditional: boolean; staleRate: number; epoch: number; resume: boolean } = JSON.parse(process.argv[2]);
const out = (o: object) => appendFileSync(c.log, `${JSON.stringify({ w: c.id, t: now(), ...o })}\n`);
const dest = await destination(c.destPort);
let tip = 0;
let tipDigest = "genesis";
let rnd = [...c.id].reduce((a, ch) => a * 31 + ch.charCodeAt(0), c.epoch) & 0x7fffffff;
const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff), rnd / 0x7fffffff);

if (c.resume) {
  // restart: rebuild the verified tip from a complete paginated LIST, no SQL, no memory
  const { keys, pages } = await listAll(c.store, `${c.stream}/`, 1000);
  for (const [i, k] of keys.entries()) {
    const g = await s3(c.store, "GET", k);
    const r = JSON.parse(g.text()) as Rec;
    if (r.seq !== i + 1 || r.pred !== tipDigest) {
      out({ ev: "gap", k: r.seq });
      break;
    }
    tip = r.seq;
    tipDigest = digest(g.data);
  }
  out({ ev: "resumed", tip, pages, epoch: c.epoch });
}

const put = (k: number, bytes: Uint8Array, conditional: boolean) => s3(c.store, "PUT", slot(c.stream, k), { body: bytes, headers: conditional ? { "if-none-match": "*" } : {} });
const read = async (k: number) => {
  const g = await s3(c.store, "GET", slot(c.stream, k));
  return g.status === 200 ? g.data : undefined;
};

for (let k = tip + 1; k <= c.slots; k++) {
  const due = c.t0 + k * c.periodMs;
  const wait = due - now();
  if (wait > 0) await Bun.sleep(wait);
  // a stale writer re-attempting an old, already-published slot with an old epoch must always lose
  if (k > 6 && rand() < c.staleRate) {
    const old = k - 5;
    const bytes = encode({ seq: old, pred: "stale", epoch: c.epoch - 1, inc: 1, writer: c.id, kind: "prepare", prepare: { key: `race-${old}`, arg: "stale", delegation: { owner: c.id, inc: 1 } } }, { stale: true });
    const r = await put(old, bytes, c.conditional).catch(() => ({ status: "error" as const }));
    out({ ev: "stale", k: old, status: r.status });
  }
  const bytes = encode({ seq: k, pred: tipDigest, epoch: c.epoch, inc: 1, writer: c.id, kind: "prepare", prepare: { key: `race-${k}`, arg: digest(`${c.id}-${k}`), delegation: { owner: c.id, inc: 1 } } }, { k });
  const d = digest(bytes);
  let outcome: "ack" | "lost" | "held_own" | "error" = "error";
  for (let attempt = 0; attempt < 4 && outcome === "error"; attempt++) {
    let status: number | "error";
    try {
      status = (await put(k, bytes, c.conditional)).status;
    } catch {
      status = "error";
    }
    if (status === 200) outcome = "ack";
    else {
      // 412 or ambiguous: look the slot up; never ACK or dispatch on an ambiguous reply
      const w = await read(k).catch(() => undefined);
      if (w === undefined) {
        out({ ev: "retry", k, status, attempt });
        continue; // nothing stored: resend the identical conditional create
      }
      outcome = digest(w) === d ? "held_own" : "lost";
      if (outcome === "lost") {
        tipDigest = digest(w);
        tip = k;
      }
      if (status !== 412) out({ ev: "ambiguous", k, status, lookup: outcome });
    }
  }
  if (outcome === "error") {
    out({ ev: "stuck", k });
    break;
  }
  if (outcome === "ack" || outcome === "held_own") {
    tip = k;
    tipDigest = d;
  }
  if (outcome === "ack") {
    out({ ev: "ack", k, d }); // durable ack log before dispatch
    await dest.send(`race-${k}`, d, c.id);
  } else if (outcome === "held_own") out({ ev: "held_own", k, d });
}
await dest.flush();
out({ ev: "done", tip });
process.exit(0);
