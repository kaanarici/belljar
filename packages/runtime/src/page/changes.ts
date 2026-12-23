// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Which nodes have changed since an input, in whose turn, and whether that lasts.
import { attr, isConnected, textOf } from "@belljar/engine/page";
import { habits } from "./habits.ts";

/** What one node was like before it changed, and how it changed. */
interface Change {
  readonly firstAt: number;
  lastAt: number;
  distinctTicks: number;
  fromInputTurn: boolean;
  touchedChildList: boolean;
  /** Undefined when nobody can tell any more. */
  beforeText?: string;
  beforeChildCount: number;
  readonly addedNodes: Set<Node>;
  readonly removedNodes: Set<Node>;
  readonly attrOld: Map<string, string | null>;
  readonly charOld: Map<Node, string | null>;
}
export interface ChangeLog {
  readonly mutTrack: Map<Node, Change>;
  totalMutations: number;
  /** Without what the page does by itself. */
  causalMutations: number;
  changedAt: number;
}

const TICK_MS = 8;

/** `fromTurn`: it came right with the input, and not some time after. */
function note(
  log: ChangeLog,
  { type, target, attributeName, oldValue, addedNodes, removedNodes }: MutationRecord,
  fromTurn: boolean,
  now: number,
) {
  const node = target.nodeType === 3 ? target.parentNode : target;
  if (!node || habits().ambientMut.has(node)) return;
  log.causalMutations += 1;
  log.changedAt = now;
  let change = log.mutTrack.get(node);
  if (change) {
    if (now - change.lastAt >= TICK_MS) change.distinctTicks += 1;
    change.lastAt = now;
    if (fromTurn) change.fromInputTurn = true;
  } else {
    change = {
      firstAt: now,
      lastAt: now,
      distinctTicks: 1,
      fromInputTurn: fromTurn,
      touchedChildList: false,
      beforeChildCount: 0,
      addedNodes: new Set(),
      removedNodes: new Set(),
      attrOld: new Map(),
      charOld: new Map(),
    };
    log.mutTrack.set(node, change);
  }
  const { attrOld, charOld } = change;
  if (type === "attributes" && attributeName && !attrOld.has(attributeName)) {
    attrOld.set(attributeName, oldValue);
  } else if (type === "characterData" && !charOld.has(target)) {
    charOld.set(target, oldValue);
  } else if (type === "childList") {
    if (!change.touchedChildList) {
      change.touchedChildList = true;
      const { length } = node.childNodes;
      change.beforeChildCount = Math.max(0, length - addedNodes.length + removedNodes.length);
      if (length === addedNodes.length)
        change.beforeText = [...removedNodes].map((one) => one.textContent || "").join("");
    }
    for (const one of addedNodes) if (!change.removedNodes.delete(one)) change.addedNodes.add(one);
    for (const one of removedNodes) if (!change.addedNodes.delete(one)) change.removedNodes.add(one);
  }
}

export function takeDown(log: ChangeLog, records: readonly MutationRecord[], fromTurn: boolean): void {
  const now = performance.now();
  log.totalMutations += records.length;
  for (const record of records) note(log, record, fromTurn, now);
}

/** Whether a change of the input's own is still there. A node that goes on changing does so by itself. */
export function hasLastingChange({ mutTrack }: ChangeLog): boolean {
  if (!mutTrack.size) return false;
  const { ambientMut } = habits();
  for (const [node, change] of mutTrack) {
    const { distinctTicks, lastAt, firstAt, addedNodes, removedNodes } = change;
    if (ambientMut.has(node) || !change.fromInputTurn) continue;
    if (distinctTicks >= 3 && lastAt - firstAt >= 30) {
      ambientMut.set(node, (ambientMut.get(node) || 0) + distinctTicks);
      continue;
    }
    if (!isConnected(node)) return true;
    for (const [name, old] of change.attrOld) if (attr(node, name) !== old) return true;
    for (const [text, old] of change.charOld) if (isConnected(text) && text.nodeValue !== old) return true;
    if (!change.touchedChildList) continue;
    if (node.childNodes.length !== change.beforeChildCount) return true;
    if (change.beforeText !== undefined) {
      if (textOf(node) !== change.beforeText) return true;
      continue;
    }
    for (const one of addedNodes) if (isConnected(one)) return true;
    for (const one of removedNodes) if (!isConnected(one)) return true;
  }
  return false;
}
