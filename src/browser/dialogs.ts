// SPDX-License-Identifier: Apache-2.0
// A dialog blocks its page, and every program that uses the page, until it is answered. If nobody is connected, the
// room answers it, as Playwright does for a program that does not handle dialogs.
import type { DevTools } from "./devtools.ts";

export class Dialogs {
  /** The open dialogs by session, with whether the room would accept or dismiss each. */
  readonly #open = new Map<string, boolean>();

  constructor(
    private readonly devtools: DevTools,
    private readonly isSomebodyThere: () => boolean,
  ) {
    devtools.listen((method, { type }, sessionId) => {
      if (method === "Page.javascriptDialogClosed") this.#open.delete(sessionId);
      if (method !== "Page.javascriptDialogOpening") return;
      // Accept "Leave this page?", because dismissing it would keep the page open.
      this.#open.set(sessionId, type === "beforeunload");
      this.answerIfAlone();
    });
  }

  /** Also called when a client disconnects, which may have left a dialog open. */
  answerIfAlone(): void {
    if (this.isSomebodyThere()) return;
    for (const [sessionId, accept] of this.#open)
      this.devtools.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
  }
}
