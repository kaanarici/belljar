// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { settlesWithin } from "@belljar/contracts";
import { ignored, type QuietCdpClient } from "./cdp.ts";
import { Ring, redactUrl } from "./egress.ts";
import type { Targets } from "./targets.ts";

const KEPT = 100;
const HANDLER_TIMEOUT_MS = 5_000;

interface Opening {
  readonly type: Contracts.JavaScriptDialogType;
  readonly message: string;
  readonly url: string;
  readonly defaultPrompt?: string;
}

/** Answers every `alert`, `confirm` and `prompt` of the lease's pages, so that none of them stops an agent. */
export class Dialogs {
  policy: Contracts.JavaScriptDialogPolicy = "dismiss";
  /** The last ones. */
  readonly answered = new Ring<Contracts.JavaScriptDialogEvent>(KEPT);

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly targets: Targets,
  ) {}

  follow(): () => void {
    return this.cdp.on("Page.javascriptDialogOpening", (params, sessionId) => {
      if (sessionId && this.targets.get(sessionId))
        this.#answer(params as unknown as Opening, sessionId).catch(ignored("dialogs: already answered"));
    });
  }

  async #decide(dialog: Contracts.JavaScriptDialogInfo): Promise<Contracts.JavaScriptDialogDecision> {
    const { policy } = this;
    if (typeof policy === "function") {
      const asked = Promise.resolve({ ...dialog })
        .then(policy)
        .catch(ignored("dialogs: handler"));
      const decision = (await settlesWithin(asked, HANDLER_TIMEOUT_MS)) ? await asked : undefined;
      if (typeof decision?.accept === "boolean") return decision;
    }
    // To dismiss a `beforeunload` would call off the navigation the agent asked for.
    return { accept: policy === "accept" || dialog.type === "beforeunload" };
  }

  async #answer({ type, message, url, defaultPrompt }: Opening, sessionId: string): Promise<void> {
    const dialog = { type, message, url: redactUrl(url), defaultPrompt };
    const { accept, promptText = defaultPrompt ?? "" } = await this.#decide(dialog);
    const params = { accept, promptText: accept && type === "prompt" ? promptText : undefined };
    await this.cdp.send("Page.handleJavaScriptDialog", params, sessionId);
    const handledAction = accept ? "accepted" : "dismissed";
    this.answered.push({ ...dialog, handledAction, timestampMs: Date.now() });
  }
}
