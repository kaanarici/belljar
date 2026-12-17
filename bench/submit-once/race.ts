// SPDX-License-Identifier: Apache-2.0
// Local record_race: N writer processes append to one stream through the real store (flock + no-replace publish
// + F_FULLFSYNC). A seeded writer that overwrites instead of publishing exclusively must be detected.
// usage: bun race.ts main <root> <writers> <perWriter> [--unconditional-writer]   (spawns itself as `writer`)
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EffectStore, type StreamRecord } from "../../packages/daemon/src/effect-store.ts";

const [mode, root = "", a = "8", b = "1250", flag] = process.argv.slice(2);
const dir = new EffectStore({ root }).stream("race", "run-race").dir;

if (mode === "writer") {
  const [id, n, unconditional] = [a, Number(b), flag === "1"];
  const stream = new EffectStore({ root }).stream("race", "run-race");
  for (let i = 0; i < n; i++) {
    const key = `${id}-${i}`;
    if (unconditional) {
      // Seeded fault: read the tip and overwrite the next slot without the lock or an exclusive create.
      const tip = readdirSync(dir).filter((f) => /^\d{12}$/.test(f)).length;
      const seq = tip + 1;
      writeFileSync(
        join(dir, String(seq).padStart(12, "0")),
        JSON.stringify({ seq, kind: "prepare", prepare: { key } }),
      );
      appendFileSync(join(root, `acks-${id}`), `${seq} ${key}\n`);
      continue;
    }
    const view = await stream.append(
      { writer: id, inc: 1 },
      () => ({ kind: "prepare", prepare: { key, arg: key, delegation: { owner: id, inc: 1 } } }),
      { i },
    );
    appendFileSync(join(root, `acks-${id}`), `${view.preparedSeq} ${key}\n`);
  }
  process.exit(0);
}

const writers = Number(a);
const per = Number(b);
await new EffectStore({ root }).stream("race", "run-race").withLock(() => undefined);
const t0 = Date.now();
const procs = Array.from({ length: writers }, (_, w) =>
  Bun.spawn(
    [
      "bun",
      import.meta.path,
      "writer",
      root,
      `w${w}`,
      String(per),
      flag === "--unconditional-writer" && w === 3 ? "1" : "0",
    ],
    { stdout: "ignore", stderr: "ignore" },
  ),
);
const exits = await Promise.all(procs.map((p) => p.exited));
const acks = new Map<number, string[]>();
for (let w = 0; w < writers; w++) {
  const path = join(root, `acks-w${w}`);
  for (const line of (existsSync(path) ? readFileSync(path, "utf8") : "").split("\n").filter(Boolean)) {
    const [seq, key] = line.split(" ") as [string, string];
    acks.set(Number(seq), [...(acks.get(Number(seq)) ?? []), key]);
  }
}
const files = readdirSync(dir)
  .filter((f) => /^\d{12}$/.test(f))
  .sort();
const contiguous = files.every((f, i) => Number(f) === i + 1);
let ackMismatch = 0;
for (const [seq, keys] of acks) {
  const rec = JSON.parse(readFileSync(join(dir, String(seq).padStart(12, "0")), "utf8")) as StreamRecord;
  for (const k of keys) if (rec.prepare?.key !== k) ackMismatch += 1;
}
let chain = "ok";
try {
  new EffectStore({ root }).stream("race", "run-race").refresh();
} catch (error) {
  chain = (error as Error).message.slice(0, 120);
}
console.log(
  JSON.stringify({
    writers,
    perWriter: per,
    seeded: flag === "--unconditional-writer",
    slots: files.length,
    contiguous,
    acked: [...acks.values()].reduce((s, k) => s + k.length, 0),
    doubleAck: [...acks.values()].filter((k) => k.length > 1).length,
    ackMismatch,
    chain,
    writersFailedClosed: exits.filter((c) => c !== 0).length,
    wallMs: Date.now() - t0,
  }),
);
