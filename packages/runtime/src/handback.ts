// SPDX-License-Identifier: Apache-2.0
// Automation's side of the lease writer gate: claiming a turn, and finding where a driver or person left off.
import { ActionRefusalError, type TabInfo } from "@belljar/contracts";
import { AUTOMATION, type WriterGate, type WriterTicket } from "@belljar/engine/internal";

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
  let before: Promise<Set<string>> | undefined;
  writers.onChange(() => {
    if (!writers.paused || before) return;
    before = listTabs()
      .then((tabs) => new Set(tabs.map((t) => t.targetId)))
      .catch(() => new Set<string>());
  });
  return async (tabs: readonly TabInfo[]): Promise<TabInfo | undefined> => {
    const seen = await before;
    before = undefined;
    return seen ? tabs.filter((t) => !seen.has(t.targetId)).at(-1) : undefined;
  };
}
