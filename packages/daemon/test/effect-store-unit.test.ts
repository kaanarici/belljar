// SPDX-License-Identifier: Apache-2.0
// Store-only checks. Keyed acts through the real executor live in effect-gate.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf, EffectStore, RECORD_SCHEMA } from "../src/effect-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fresh() {
  const root = mkdtempSync(join(tmpdir(), "bj-effects-"));
  dirs.push(root);
  return { root, store: new EffectStore({ root }) };
}

const ctx = { writer: "w", inc: 1 };
const prepare = (key: string) => () => ({
  kind: "prepare" as const,
  prepare: { key, arg: "a", delegation: { owner: "w", inc: 1 } },
});

describe("effect store", () => {
  test("every distinct (principal, run) tuple gets its own stream; the tuple is stored beside it", async () => {
    const { root, store } = fresh();
    const long = "x".repeat(96);
    const tuples = [
      ["team:a", "r"],
      ["team_a", "r"],
      ["p", "order:1"],
      ["p", "order_1"],
      ["p", `${long}a`],
      ["p", `${long}b`],
      ["p", "run 1/@é"],
    ] as const;
    for (const [project, run] of tuples) await store.stream(project, run).append(ctx, prepare("k"), {});
    const streams = readdirSync(join(root, "streams"));
    expect(streams.length).toBe(tuples.length);
    const stored = streams.map((d) =>
      JSON.parse(readFileSync(join(root, "streams", d, "stream.json"), "utf8")),
    );
    expect(stored.map((t) => [t.project, t.stream]).sort()).toEqual(tuples.map((t) => [...t]).sort());
  });

  test("a stream directory holding another tuple fails closed", async () => {
    const { root, store } = fresh();
    const s = store.stream("p", "r");
    await s.append(ctx, prepare("k"), {});
    writeFileSync(
      join(s.dir, "stream.json"),
      JSON.stringify({ deployment: "local", project: "q", stream: "r" }),
    );
    expect(() => new EffectStore({ root }).stream("p", "r").refresh()).toThrow(/belongs to/);
  });

  test("a broken chain stops recovery fail-closed", async () => {
    const { root, store } = fresh();
    const s = store.stream("p", "r");
    await s.append(ctx, prepare("k1"), {});
    writeFileSync(join(s.dir, "000000000003"), "{}");
    expect(() => new EffectStore({ root }).stream("p", "r").refresh()).toThrow(/stream_corrupt/);
    writeFileSync(join(s.dir, "000000000002"), "{}");
    expect(() => new EffectStore({ root }).stream("p", "r").refresh()).toThrow(/breaks the chain/);
  });

  test("rejected record in #apply does not advance #seq/#digest fail-open on subsequent refresh or append", async () => {
    const { root, store } = fresh();
    const s = store.stream("p", "r");
    await s.append(ctx, prepare("k1"), {});
    const slot1Bytes = readFileSync(join(s.dir, "000000000001"));
    const pred = digestOf(slot1Bytes);

    // Craft a chain-valid, AES-GCM-valid slot 2 whose state transition is invalid (confirm for nonexistent key).
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", store.key(), iv);
    cipher.setAAD(Buffer.from(`2|${pred}|1`));
    const sealed = Buffer.concat([
      iv,
      cipher.update(JSON.stringify({ receipt: {} })),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const corruptSlot2 = Buffer.from(
      JSON.stringify({
        schema: RECORD_SCHEMA,
        seq: 2,
        pred,
        epoch: 1,
        inc: 1,
        writer: "w",
        kind: "confirm",
        confirm: { key: "missing-key", outcome: "ok" },
        payload: sealed.toString("base64"),
      }),
    );
    writeFileSync(join(s.dir, "000000000002"), corruptSlot2);

    const reader = new EffectStore({ root }).stream("p", "r");
    expect(() => reader.refresh()).toThrow(/has no pending step/);
    // Tip must remain at 1 (not fail-open mutated to 2).
    expect(reader.tip).toBe(1);
    // Repeated refresh and append on the same stream instance must remain fail-closed.
    expect(() => reader.refresh()).toThrow(/has no pending step/);
    await expect(reader.append(ctx, prepare("k2"), {})).rejects.toThrow(/has no pending step/);
    expect(reader.tip).toBe(1);
  });

  test("tampered sequence, tampered digest, unknown kind, and non-contiguous gap stay fail-closed across retries", async () => {
    const { root, store } = fresh();
    const s = store.stream("p", "r");
    await s.append(ctx, prepare("k1"), {});
    const slot1Bytes = readFileSync(join(s.dir, "000000000001"));
    const pred = digestOf(slot1Bytes);

    // 1. Unknown record kind referencing an existing pending key must fail closed instead of settling.
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", store.key(), iv);
    cipher.setAAD(Buffer.from(`2|${pred}|1`));
    const sealed = Buffer.concat([
      iv,
      cipher.update(JSON.stringify({ proof: "forged" })),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    writeFileSync(
      join(s.dir, "000000000002"),
      JSON.stringify({
        schema: RECORD_SCHEMA,
        seq: 2,
        pred,
        epoch: 1,
        inc: 1,
        writer: "w",
        kind: "bogus_kind",
        ref: { key: "k1" },
        payload: sealed.toString("base64"),
      }),
    );
    const unknownKindReader = new EffectStore({ root }).stream("p", "r");
    expect(() => unknownKindReader.refresh()).toThrow(/stream_corrupt|unknown record kind/);
    expect(unknownKindReader.tip).toBe(1);
    expect(() => unknownKindReader.refresh()).toThrow(/stream_corrupt|unknown record kind/);

    // 2. Tampered seq number is rejected fail-closed and never advances tip.
    writeFileSync(
      join(s.dir, "000000000002"),
      JSON.stringify({
        schema: RECORD_SCHEMA,
        seq: 99,
        pred,
        epoch: 1,
        inc: 1,
        writer: "w",
        kind: "confirm",
        confirm: { key: "k1", outcome: "ok" },
        payload: sealed.toString("base64"),
      }),
    );
    const tamperedSeqReader = new EffectStore({ root }).stream("p", "r");
    expect(() => tamperedSeqReader.refresh()).toThrow(/breaks the chain/);
    expect(tamperedSeqReader.tip).toBe(1);
    expect(() => tamperedSeqReader.refresh()).toThrow(/breaks the chain/);

    // 3. Tampered predecessor digest is rejected fail-closed and never advances tip.
    writeFileSync(
      join(s.dir, "000000000002"),
      JSON.stringify({
        schema: RECORD_SCHEMA,
        seq: 2,
        pred: "0".repeat(64),
        epoch: 1,
        inc: 1,
        writer: "w",
        kind: "confirm",
        confirm: { key: "k1", outcome: "ok" },
        payload: sealed.toString("base64"),
      }),
    );
    const tamperedPredReader = new EffectStore({ root }).stream("p", "r");
    expect(() => tamperedPredReader.refresh()).toThrow(/breaks the chain/);
    expect(tamperedPredReader.tip).toBe(1);
    expect(() => tamperedPredReader.refresh()).toThrow(/breaks the chain/);

    // 4. Non-contiguous gap (slot 1 + slot 3 without slot 2) must stay fail-closed on repeated refresh.
    const { root: gapRoot, store: gapStore } = fresh();
    const gs = gapStore.stream("p", "gap");
    await gs.append(ctx, prepare("k1"), {});
    writeFileSync(join(gs.dir, "000000000003"), "{}");
    const gapReader = new EffectStore({ root: gapRoot }).stream("p", "gap");
    expect(() => gapReader.refresh()).toThrow(/contiguous tip/);
    expect(() => gapReader.refresh()).toThrow(/contiguous tip/);
  });
});
