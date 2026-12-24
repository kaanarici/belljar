// SPDX-License-Identifier: Apache-2.0
// An alert or a question of a page stops the page, and with it everyone who comes to the browser, until somebody
// answers. If nobody is there the room does, as Playwright does for a program that has not asked for them.
import type { Line, Params } from "./line.ts";

export class Dialogs {
  /** By page: whether yes is the answer. */
  readonly #open = new Map<string, boolean>();

  constructor(
    private readonly line: Line,
    private readonly isSomeoneThere: () => boolean,
  ) {}

  onEvent(method: string, { type }: Params, sessionId = ""): void {
    if (method === "Page.javascriptDialogClosed") this.#open.delete(sessionId);
    if (method !== "Page.javascriptDialogOpening") return;
    // To "Leave this page?", which would otherwise stay.
    this.#open.set(sessionId, type === "beforeunload");
    this.answer();
  }
  /** Also when somebody leaves, who may have left one open. */
  answer(): void {
    if (this.isSomeoneThere()) return;
    for (const [sessionId, accept] of this.#open)
      this.line.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
  }
}
