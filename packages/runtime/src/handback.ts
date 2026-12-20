// SPDX-License-Identifier: Apache-2.0
// Automation's side of the lease writer gate: claiming a turn, and finding where a driver or person left off.
import { debuglog } from "node:util";
import { ActionRefusalError, type BrowserControl, type TabInfo } from "@belljar/contracts";
import { AUTOMATION, type WriterGate, type WriterTicket } from "@belljar/engine/internal";
import { RESET_PAGE_AMBIENT_EXPRESSION } from "./executor/action-dom-observers.ts";

type TurnRefusal = ActionRefusalError & { reason: "controller_busy" | "stale_turn" };

/** One automation turn for an act or batch; a gate refusal is returned so it can become a typed receipt. */
export function claimAutomation(
  writers: WriterGate,
  expectedTurn: number | undefined,
): { ticket: WriterTicket } | { refusal: TurnRefusal } {
  try {
    return { ticket: writers.enter(AUTOMATION, expectedTurn) };
  } catch (error) {
    const refused = error instanceof ActionRefusalError ? error : undefined;
    if (refused?.reason === "controller_busy" || refused?.reason === "stale_turn") {
      return { refusal: refused as TurnRefusal };
    }
    throw error;
  }
}

/**
 * Remembers the tabs that existed when automation lost the turn. The returned function, given the current
 * tabs at a return, yields the newest tab opened since (a popup or new page the person or driver left in front).
 */
export function trackOpenedTabs(writers: WriterGate, listTabs: () => Promise<TabInfo[]>) {
  let before: Promise<{ ids: Set<string>; activeId?: string }> | undefined;
  let sawDriver = false;
  writers.onChange(() => {
    if (writers.interval?.writer.kind === "driver") sawDriver = true;
    if (!writers.paused || before) return;
    before = listTabs()
      .then((tabs) => ({
        ids: new Set(tabs.map((t) => t.targetId)),
        activeId: tabs.find((t) => t.active)?.targetId,
      }))
      .catch(() => ({ ids: new Set<string>() }));
  });
  return async (tabs: readonly TabInfo[]): Promise<TabInfo | undefined> => {
    const snap = await before;
    const wasDriver = sawDriver;
    before = undefined;
    sawDriver = false;
    if (!snap) return undefined;
    const currentActive = tabs.find((t) => t.active)?.targetId;
    if (wasDriver || (currentActive && currentActive !== snap.activeId)) return undefined;
    return tabs.filter((t) => !snap.ids.has(t.targetId)).at(-1);
  };
}

/**
 * Clears in-page ambient DOM/resource/nav trackers once per tab after a driver or person held control,
 * so the external writer's own effects are not misclassified as background polling after handback.
 */
export function trackExternalWriterAmbientReset(
  writers: WriterGate,
  getSessionId: () => string | undefined,
  control: BrowserControl,
): () => Promise<void> {
  let wasPaused = writers.paused;
  let externalWriterGen = wasPaused ? 1 : 0;
  const syncedGen = new Map<string, number>();
  writers.onChange(() => {
    if (writers.paused && !wasPaused) externalWriterGen += 1;
    wasPaused = writers.paused;
  });
  return async () => {
    if (externalWriterGen === 0) return;
    const sid = getSessionId() ?? "";
    if (syncedGen.get(sid) === externalWriterGen) return;
    try {
      await control.evaluateIsolated(RESET_PAGE_AMBIENT_EXPRESSION);
    } catch (error) {
      debuglog("belljar")(`handback: ambient reset skipped (${String(error)})`);
    }
    syncedGen.set(sid, externalWriterGen);
  };
}
