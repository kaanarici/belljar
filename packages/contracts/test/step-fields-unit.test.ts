// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { wrongStep } from "../src/index.ts";

const why = (step: object) => wrongStep(step)?.detail;
const at = { x: 1, y: 2 };

test("steps with the mouse say what is wrong with them, by field", () => {
  for (const right of [
    { op: "click", target: at, button: "right", count: 3, modifiers: ["Shift", "ControlOrMeta"] },
    { op: "drag", target: "#a", to: { role: "list", name: "Done" } },
    { op: "drag", target: at, to: at },
    { op: "select", target: "#s", value: [] },
    { op: "type", text: "to what has the focus" },
    { op: "scroll", target: at, deltaX: 10 },
    { op: "reload" },
  ])
    expect([right, why(right)]).toEqual([right, undefined]);

  expect(why({ op: "drag", target: "#a" })).toBe('drag needs "to"');
  expect(why({ op: "drag", target: "#a", to: { x: 1 } })).toBe('drag: "to" needs "x" and "y" as numbers');
  expect(why({ op: "click", target: "#a", button: "rigth" })).toBe(
    'click: "button" is one of "left", "right", "middle"',
  );
  expect(why({ op: "click", target: "#a", count: 4 })).toBe('click: "count" is 1, 2 or 3');
  expect(why({ op: "click", target: "#a", modifiers: ["Cmd"] })).toBe(
    'click: "modifiers" is a list of "Alt", "Control", "ControlOrMeta", "Meta", "Shift"',
  );
  expect(why({ op: "select", target: "#a", value: [1] })).toBe(
    'select: "value" must be a string or a list of strings',
  );
  expect(why({ op: "fill", target: "#a", value: ["x"] })).toBe(
    '"value" of fill must be a string, not a object',
  );
  expect(why({ op: "type", secret: "pw" })).toBe('type: a secret needs a "target"');
  expect(why({ op: "fill", target: at, value: "x" })).toBe(
    'fill: it takes no point; click there first, then type without a "target"',
  );
});
