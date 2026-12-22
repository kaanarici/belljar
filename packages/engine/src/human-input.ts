// SPDX-License-Identifier: Apache-2.0
// What a person does in a live view, sent to the page as their writes.
import { type HandoffInputEvent, inTurn } from "@belljar/contracts";
import type { GuardedControlBridge } from "./control.ts";
import { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";

type Step = readonly [method: string, params: Record<string, unknown>];
type Ask = <T extends Record<string, unknown>>(...step: Step) => Promise<T>;

const mouse = (params: Record<string, unknown>): Step => ["Input.dispatchMouseEvent", params];
const insert = (text: string): Step => ["Input.insertText", { text }];
const BUTTONS = { left: 1, right: 2, middle: 4 } as const;

async function stepsOf(
  event: HandoffInputEvent,
  { size }: GuardedControlBridge["screencast"],
  ask: Ask,
): Promise<Step[]> {
  switch (event.type) {
    case "click": {
      const { x, y, button = "left", clickCount = 1 } = event;
      const at = { x, y, button, clickCount };
      return [
        mouse({ type: "mouseMoved", x, y, buttons: 0 }),
        mouse({ type: "mousePressed", ...at, buttons: BUTTONS[button] }),
        mouse({ type: "mouseReleased", ...at, buttons: 0 }),
      ];
    }
    case "move":
      return [mouse({ type: "mouseMoved", x: event.x, y: event.y, buttons: 0 })];
    case "scroll": {
      const { x = Math.round(size.width / 2), y = Math.round(size.height / 2), deltaX = 0, deltaY } = event;
      return [mouse({ type: "mouseWheel", x, y, deltaX, deltaY })];
    }
    case "type":
      return [insert(event.text)];
    case "key": {
      const { key, code, keyCode, shift, text, unmodifiedText, insertTextOnly } = resolveKeyDescriptor(
        event.key,
      );
      if (insertTextOnly && text) return [insert(text)];
      const pressed = {
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers: shift ? CDP_MODIFIER_SHIFT : 0,
      };
      const typed = text ? { type: "keyDown", text, unmodifiedText: unmodifiedText ?? text } : undefined;
      return [
        ["Input.dispatchKeyEvent", { type: "rawKeyDown", ...pressed, ...typed }],
        ["Input.dispatchKeyEvent", { type: "keyUp", ...pressed }],
      ];
    }
    case "navigate": {
      if (event.action === "reload") return [["Page.reload", {}]];
      const { currentIndex, entries } = await ask<{ currentIndex: number; entries: { id: number }[] }>(
        "Page.getNavigationHistory",
        {},
      );
      const entry = entries[currentIndex + (event.action === "back" ? -1 : 1)];
      return entry ? [["Page.navigateToHistoryEntry", { entryId: entry.id }]] : [];
    }
  }
}

/** One gesture at a time. It stops where someone else takes control. */
export function sendHumanInput(
  handle: GuardedControlBridge,
  event: HandoffInputEvent,
  person: { readonly id: string; readonly turn?: number },
): Promise<{ turn: number }> {
  // The tab they were looking at.
  const target = { scope: "session", sessionId: handle.sessionId } as const;
  const ask: Ask = (method, params) => handle.dispatchGuardedCdp(method, params, target);
  return inTurn(handle, async () => {
    handle.assertControlMutation("liveInput");
    using ticket = handle.writers.enter({ kind: "human", id: person.id }, person.turn);
    await ticket.run(async () => {
      for (const step of await stepsOf(event, handle.screencast, ask)) {
        ticket.wrote();
        await ask(...step);
      }
    });
    return { turn: ticket.turn };
  });
}
