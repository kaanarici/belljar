// SPDX-License-Identifier: Apache-2.0
// What the hand sends when something comes in between.
import { expect, test } from "bun:test";
import { readChord } from "@belljar/engine";
import { Hand, type Pace, paceOf } from "../src/executor/hand.ts";

interface Sent {
  readonly method: string;
  readonly type?: string;
  readonly x?: number;
  readonly y?: number;
  readonly key?: string;
  readonly modifiers?: number;
}
function hand({
  pace = null,
  failAt = Number.POSITIVE_INFINITY,
}: {
  pace?: Pace | null;
  failAt?: number;
} = {}) {
  const sent: Sent[] = [];
  const check = () => {
    if (sent.length >= failAt) throw new Error("somebody else took over");
  };
  const send = async (method: string, params: object) => void sent.push({ method, ...params });
  return { sent, hand: new Hand(send, { at: { x: 10, y: 10 } }, pace, check) };
}
const to = async () => ({ x: 210, y: 110 });
const drag = { onCarried: () => () => {}, isHeld: false, to };

test("a drag that is cut short is put back, and nothing stays in the hand", async () => {
  const { hand: cut, sent } = hand({ failAt: 6 });
  await expect(cut.drag(drag)).rejects.toThrow("somebody else took over");
  expect(sent.slice(-3)).toMatchObject([
    { type: "mouseMoved", x: 10, y: 10 },
    { type: "mouseReleased", x: 10, y: 10 },
    { method: "Input.setInterceptDrags", enabled: false },
  ]);
});

test("what the browser carries is called off then, not dropped", async () => {
  const { hand: cut, sent } = hand({ failAt: 8 });
  const onCarried = (listener: (cargo: { data: object }) => void) => {
    queueMicrotask(() => listener({ data: { items: [] } }));
    return () => {};
  };
  await expect(cut.drag({ ...drag, onCarried })).rejects.toThrow("somebody else took over");
  const types = sent.map(({ type }) => type);
  expect(types).toContain("dragCancel");
  expect(types).not.toContain("drop");
});

test("it ends where it was to, also at a person's pace", async () => {
  for (const pace of [null, paceOf({ speed: 4, seed: 7 })]) {
    const { hand: whole, sent } = hand({ pace });
    await whole.drag(drag);
    const moves = sent.filter(({ type }) => type === "mouseMoved");
    expect(moves.length).toBeGreaterThan(7);
    const { type, x = 0, y = 0 } = sent.at(-2) ?? {};
    expect(type).toBe("mouseReleased");
    expect(Math.hypot(x - 210, y - 110)).toBeLessThan(pace ? 2 : 0.1);
  }
});

test("keys that are held come up again when the click fails", async () => {
  const { hand: holding, sent } = hand();
  const failed = holding.holding(["Shift", "Alt"], async () => {
    throw new Error("no");
  });
  await expect(failed).rejects.toThrow("no");
  expect(sent.map(({ type, key, modifiers }) => [type, key, modifiers])).toEqual([
    ["rawKeyDown", "Shift", 8],
    ["rawKeyDown", "Alt", 9],
    ["keyUp", "Alt", 8],
    ["keyUp", "Shift", 0],
  ]);
});

test("keys held together, as people write them", () => {
  const read = (chord: string) => {
    const { held = [], key } = readChord(chord) ?? {};
    return key === undefined ? undefined : [...held.map(({ name }) => name), key].join(" ");
  };
  expect(
    ["Control+a", "Control+A", "Shift+a", "Shift+1", "Shift+Tab", "Control++", "+", "é"].map(read),
  ).toEqual([...["Control a", "Control a", "Shift A", "Shift !", "Shift Tab", "Control +", "+", "é"]]);
  expect(read("ControlOrMeta+a")).toBe(process.platform === "darwin" ? "Meta a" : "Control a");
  expect(["Ctrl+a", "a+b", "Entr", "Control+"].map(read)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
