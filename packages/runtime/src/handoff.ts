// SPDX-License-Identifier: Apache-2.0
// Giving a session to a person and taking it back.
import type * as Contracts from "@belljar/contracts";
import { ActionRefusalError, PAUSED, REFUSAL_WORDS, type TabInfo, UNREVIEWED } from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { AUTOMATION } from "@belljar/engine/internal";
import { detectHandoff } from "./handoff-detection.ts";
import { exportState, importState } from "./page-state.ts";

export class HandoffController {
  readonly #events: Contracts.HandoffEvent[] = [];

  constructor(private readonly control: QuietBrowserControl) {}

  /** `paused_for_human` while a pause, a person, a driver or a stop keeps automation from writing. */
  get state(): Contracts.HandoffState {
    return this.control.writers.paused ? "paused_for_human" : "active";
  }
  /** Why it is paused, in words that say what to do about it. */
  get words(): string {
    return this.control.writers.isUnreviewed ? UNREVIEWED : PAUSED;
  }
  events(): Contracts.HandoffEvent[] {
    return [...this.#events];
  }
  detect(): Promise<Contracts.HandoffDetection> {
    return detectHandoff(this.control);
  }
  exportState(): Promise<Contracts.PortableSessionState> {
    return exportState(this.control);
  }
  async importState(state: Contracts.PortableSessionState): Promise<void> {
    using _turn = this.control.writers.enter(AUTOMATION);
    await importState(this.control, state);
  }

  /**
   * `review: true`: someone has been shown the page, so only their return, or a reviewed resume, ends the pause.
   * `review: false`: that review ended without approval; nobody writes until the next one.
   */
  async pause(
    reason: Contracts.HandoffReason = "manual",
    { review }: { review?: boolean } = {},
  ): Promise<{ state: Contracts.HandoffState }> {
    const { writers } = this.control;
    const wasActive = this.state === "active";
    if (review === false) writers.declineReview();
    else writers.pause();
    if (review) writers.requireReview();
    if (wasActive) this.#events.push({ state: "paused_for_human", reason, atMs: Date.now() });
    return { state: this.state };
  }

  /** Takes control back. If someone wrote and did not say they were done, it has to be `reviewed`. */
  async resume(
    updatedState?: Contracts.PortableSessionState,
    options: { reviewed?: boolean } = {},
  ): Promise<Omit<Contracts.HandoffResumeResult, "snapshot">> {
    const { writers } = this.control;
    if (!writers.paused) throw new ActionRefusalError("not_paused", REFUSAL_WORDS.not_paused ?? "not paused");
    const { interval } = writers.takeBack(options);
    if (updatedState)
      try {
        await this.importState(updatedState);
      } catch (error) {
        // The session is as paused as it was before the call.
        writers.pause();
        throw error;
      }
    this.#events.push({ state: "resumed", atMs: Date.now() });
    return { state: "resumed", turn: writers.turn, interval: interval ?? undefined };
  }

  /** Ends a pause nobody used. After a person wrote, the session stays paused until `resume`. */
  async cancel(): Promise<{ state: Contracts.HandoffState }> {
    const { writers } = this.control;
    if (writers.paused) {
      writers.cancelPause();
      if (!writers.paused) this.#events.push({ state: "active", atMs: Date.now() });
    }
    return { state: this.state };
  }
}

/** Notices when automation loses the turn, and what the others changed until it has it back. */
export class Absence {
  /** How often somebody else took over. */
  count = 0;
  #wasPaused = false;
  #hadDriver = false;
  #before?: Promise<TabInfo[]>;

  constructor(control: QuietBrowserControl) {
    const { writers } = control;
    writers.onChange(() => {
      const { paused, interval } = writers;
      this.#hadDriver ||= interval?.writer.kind === "driver";
      if (paused && !this.#wasPaused) this.count += 1;
      this.#wasPaused = paused;
      if (paused) this.#before ??= control.listTabs().catch(() => []);
    });
  }

  /** The newest tab a person opened and left in front of them. A driver picks its tabs itself. */
  async openedTab(tabs: readonly TabInfo[]): Promise<TabInfo | undefined> {
    const before = await this.#before;
    const hadDriver = this.#hadDriver;
    this.#before = undefined;
    this.#hadDriver = false;
    const inFront = (list: readonly TabInfo[]) => list.find(({ active }) => active)?.targetId;
    if (!before || hadDriver || inFront(tabs) !== inFront(before)) return undefined;
    return tabs.findLast(({ targetId }) => !before.some((tab) => tab.targetId === targetId));
  }
}
