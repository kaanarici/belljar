// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { AUTOMATION, type Writer, WriterGate } from "../src/writer-gate.ts";

const first: Writer = { kind: "human", id: "first" };
const second: Writer = { kind: "human", id: "second" };
const driver: Writer = { kind: "driver", id: "driver" };
const busy = expect.objectContaining({ reason: "controller_busy" });

function write(gate: WriterGate, writer: Writer) {
  using ticket = gate.enter(writer);
  ticket.wrote();
}
function underReview() {
  const gate = new WriterGate();
  gate.pause();
  gate.requireReview();
  return gate;
}

test("a review ends only when the person returns control or the session says it reviewed", () => {
  const gate = underReview();
  expect(() => gate.takeBack()).toThrow(busy);
  expect(() => gate.cancelPause()).toThrow(busy);
  expect(() => gate.enter(AUTOMATION)).toThrow(busy);
  expect(gate.returnControl(first.id)).toEqual({ writer: "human", writes: 0, outcome: "returned" });
  expect(gate.paused).toBe(true);
  gate.takeBack();
  write(gate, AUTOMATION);

  const forced = underReview();
  forced.takeBack({ reviewed: true });
  write(forced, AUTOMATION);
});

test("an approval covers one review, not the next", () => {
  const gate = underReview();
  gate.returnControl(first.id);
  gate.takeBack();
  gate.pause();
  gate.requireReview();
  expect(() => gate.takeBack()).toThrow(busy);
});

test("the next reviewer continues where one who left stopped, and their writes stay counted", () => {
  const gate = underReview();
  const leave = gate.addChannel(first.id, () => {});
  write(gate, first);
  // Two people never drive at once.
  expect(() => gate.enter(second)).toThrow(busy);
  leave();
  gate.release(first.id);
  expect(() => gate.enter(driver)).toThrow(busy);
  write(gate, second);
  expect(() => gate.enter(first)).toThrow(busy);
  expect(gate.returnControl(second.id)).toEqual({ writer: "human", writes: 2, outcome: "returned" });
  expect(gate.takeBack().interval).toEqual({ writer: "human", writes: 2, outcome: "returned" });
});

test("a second reviewer may approve what the first left without touching the page", () => {
  const gate = underReview();
  write(gate, first);
  gate.release(first.id);
  expect(gate.returnControl(second.id)).toMatchObject({ writes: 1, outcome: "returned" });
  gate.takeBack();
  write(gate, AUTOMATION);
});

test("a reviewer whose connection dropped after typing can still return control", () => {
  const gate = underReview();
  const drop = gate.addChannel(first.id, () => {});
  write(gate, first);
  drop();
  gate.release(first.id);
  expect(gate.returnControl(first.id)).toEqual({ writer: "human", writes: 1, outcome: "returned" });
  gate.takeBack();
  write(gate, AUTOMATION);
});

test("outside a review nothing changed: a held interval is not another person's to take, and stop outranks a return", () => {
  const plain = new WriterGate();
  write(plain, first);
  plain.release(first.id);
  expect(() => plain.enter(second)).toThrow(busy);
  expect(() => plain.returnControl(second.id)).toThrow(busy);
  expect(() => plain.takeBack()).toThrow(busy);

  const stopped = underReview();
  stopped.stop();
  expect(() => stopped.returnControl(first.id)).toThrow(busy);
  expect(() => stopped.takeBack()).toThrow(busy);
});

test("a no outranks a return, and nobody writes or approves until the next review", () => {
  const gate = underReview();
  write(gate, first);
  gate.returnControl(first.id);
  gate.declineReview();
  for (const attempt of [
    () => gate.takeBack(),
    () => gate.cancelPause(),
    () => gate.enter(second),
    () => gate.enter(driver),
    () => gate.returnControl(second.id),
  ])
    expect(attempt).toThrow(busy);

  gate.requireReview();
  write(gate, second);
  expect(gate.returnControl(second.id)).toEqual({ writer: "human", writes: 2, outcome: "returned" });
  gate.takeBack();
  write(gate, AUTOMATION);
});

test("a no stops input already in flight, and a later review does not revive it", () => {
  const gate = underReview();
  let closed = 0;
  gate.addChannel(first.id, () => closed++);
  using ticket = gate.enter(first);
  ticket.wrote();
  expect(ticket.live()).toBe(true);
  gate.declineReview();
  expect(ticket.live()).toBe(false);
  expect(closed).toBe(1);
  gate.requireReview();
  expect(ticket.live()).toBe(false);
  expect(() => gate.enter(first)).toThrow(busy);
});

for (const writer of [AUTOMATION, driver]) {
  test(`a no stops a ${writer.kind} that went ahead on the person's return, mid-write, and a new review reopens`, () => {
    const gate = underReview();
    gate.returnControl(first.id);
    gate.takeBack();
    const ticket = gate.enter(writer);
    ticket.wrote();
    gate.declineReview();
    expect(ticket.live()).toBe(false);
    ticket[Symbol.dispose]();
    for (const attempt of [() => gate.takeBack(), () => gate.enter(AUTOMATION), () => gate.enter(driver)])
      expect(attempt).toThrow(busy);

    gate.pause();
    gate.requireReview();
    expect(ticket.live()).toBe(false);
    write(gate, second);
    gate.returnControl(second.id);
    gate.takeBack();
    write(gate, AUTOMATION);
  });
}
