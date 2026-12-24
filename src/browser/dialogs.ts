// SPDX-License-Identifier: Apache-2.0
// An alert or a question stops its page, and everyone who comes to it, until somebody answers. If nobody is there the
// room does, as Playwright does for a program that has not asked for dialogs.
import type { DevTools } from "./devtools.ts";

export class Dialogs {
  /** By page: whether yes is the answer. */
  readonly #open = new Map<string, boolean>();

  constructor(
    private readonly devtools: DevTools,
    private readonly isSomebodyThere: () => boolean,
  ) {
    devtools.listen((method, { type }, sessionId) => {
      if (method === "Page.javascriptDialogClosed") this.#open.delete(sessionId);
      if (method !== "Page.javascriptDialogOpening") return;
      // "Leave this page?" would otherwise stay.
      this.#open.set(sessionId, type === "beforeunload");
      this.answerIfAlone();
    });
  }

  /** Also for when somebody leaves, who may have left one open. */
  answerIfAlone(): void {
    if (this.isSomebodyThere()) return;
    for (const [sessionId, accept] of this.#open)
      this.devtools.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
  }
}
