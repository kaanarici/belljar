// SPDX-License-Identifier: Apache-2.0
import type { HandoffInputEvent } from "@belljar/contracts";
import type { GuardedControlBridge } from "./control.ts";
import { CDP_MODIFIER_SHIFT, resolveKeyDescriptor } from "./keyboard.ts";

export interface HumanInputDispatchOptions {
  /** Runs before every CDP command; `false` stops the gesture there (e.g. token revoked, handoff resumed). */
  beforeEachStep?: () => boolean | Promise<boolean>;
  /** Viewport used to centre a `scroll` without coordinates (default 1280x720). */
  viewportSize?: () => { width: number; height: number };
}

export interface HumanInputDispatchResult {
  /** False only when `beforeEachStep` vetoed a step; the remaining CDP commands were not sent. */
  dispatched: boolean;
}

type Step = readonly [method: string, params: Record<string, unknown>];

const MOUSE = "Input.dispatchMouseEvent";
const KEY = "Input.dispatchKeyEvent";
const BUTTONS = { left: 1, right: 2, middle: 4 } as const;
const gestureQueues = new WeakMap<object, Promise<void>>();

function serializeGesture<T>(bridge: object, fn: () => Promise<T>): Promise<T> {
  const prev = gestureQueues.get(bridge);
  const done = Promise.withResolvers<void>();
  const tail = done.promise;
  gestureQueues.set(bridge, tail);
  const run = (): Promise<T> => {
    const cleanup = () => {
      if (gestureQueues.get(bridge) === tail) gestureQueues.delete(bridge);
      done.resolve();
    };
    try {
      return fn().finally(cleanup);
    } catch (error) {
      cleanup();
      return Promise.reject(error);
    }
  };
  return prev ? prev.then(run) : run();
}

/** Forwards one human input event to the bridge's active tab, one gated CDP command at a time. */
export function dispatchHumanInput(
  bridge: Pick<GuardedControlBridge, "sessionId" | "dispatchGuardedCdp">,
  event: HandoffInputEvent,
  options: HumanInputDispatchOptions = {},
): Promise<HumanInputDispatchResult> {
  // One gesture targets the tab that was active when it arrived.
  const target = { scope: "session" as const, sessionId: bridge.sessionId };
  return serializeGesture(bridge, async () => {
    const allowed = async () => !options.beforeEachStep || (await options.beforeEachStep());
    const run = async (...steps: Step[]): Promise<HumanInputDispatchResult> => {
      for (const [method, params] of steps) {
        if (!(await allowed())) return { dispatched: false };
        await bridge.dispatchGuardedCdp(method, params, target);
      }
      return { dispatched: true };
    };

    switch (event.type) {
      case "click": {
        const { x, y } = event;
        const button = event.button ?? "left";
        const clickCount = event.clickCount ?? 1;
        return run(
          [MOUSE, { type: "mouseMoved", x, y, buttons: 0 }],
          [MOUSE, { type: "mousePressed", x, y, button, buttons: BUTTONS[button], clickCount }],
          [MOUSE, { type: "mouseReleased", x, y, button, buttons: 0, clickCount }],
        );
      }
      case "move":
        return run([MOUSE, { type: "mouseMoved", x: event.x, y: event.y, buttons: 0 }]);
      case "scroll": {
        const { width, height } = options.viewportSize?.() ?? { width: 1280, height: 720 };
        return run([
          MOUSE,
          {
            type: "mouseWheel",
            x: event.x ?? Math.round(width / 2),
            y: event.y ?? Math.round(height / 2),
            deltaX: event.deltaX ?? 0,
            deltaY: event.deltaY,
          },
        ]);
      }
      case "type":
        return run(["Input.insertText", { text: event.text }]);
      case "key": {
        const desc = resolveKeyDescriptor(event.key);
        if (desc.insertTextOnly && desc.text) return run(["Input.insertText", { text: desc.text }]);
        const key = { key: desc.key, code: desc.code, windowsVirtualKeyCode: desc.keyCode };
        const modifiers = desc.shift ? CDP_MODIFIER_SHIFT : 0;
        const text = desc.text ? { text: desc.text, unmodifiedText: desc.unmodifiedText ?? desc.text } : {};
        return run(
          [KEY, { type: desc.text ? "keyDown" : "rawKeyDown", ...key, modifiers, ...text }],
          [KEY, { type: "keyUp", ...key, modifiers }],
        );
      }
      case "navigate": {
        if (event.action === "reload") return run(["Page.reload", {}]);
        if (!(await allowed())) return { dispatched: false };
        const history = await bridge.dispatchGuardedCdp<{
          currentIndex?: number;
          entries?: Array<{ id?: number }>;
        }>("Page.getNavigationHistory", {}, target);
        const idx = typeof history.currentIndex === "number" ? history.currentIndex : -1;
        const entries = Array.isArray(history.entries) ? history.entries : [];
        const entry = entries[event.action === "back" ? idx - 1 : idx + 1];
        // No history entry in that direction: nothing to send, the input is a no-op.
        if (typeof entry?.id !== "number") return { dispatched: true };
        return run(["Page.navigateToHistoryEntry", { entryId: entry.id }]);
      }
    }
  });
}
