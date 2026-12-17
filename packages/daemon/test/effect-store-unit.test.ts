// SPDX-License-Identifier: Apache-2.0
// Store-only checks. Keyed acts through the real executor live in effect-gate.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EffectStore } from "../src/effect-store.ts";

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
});
