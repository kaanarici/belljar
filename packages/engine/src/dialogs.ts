// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { ignored, settlesWithin } from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";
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
  readonly #tabs = new WeakMap<Contracts.JavaScriptDialogEvent, string>();

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly targets: Targets,
  ) {}

  answeredOn(sessionId: string): Contracts.JavaScriptDialogEvent[] {
    return this.answered.toArray().filter((event) => this.#tabs.get(event) === sessionId);
  }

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
    const openedAtMs = Date.now();
    const dialog = { type, message, url: redactUrl(url), defaultPrompt };
    const { accept, promptText = defaultPrompt ?? "" } = await this.#decide(dialog);
    const params = { accept, promptText: accept && type === "prompt" ? promptText : undefined };
    const handledAction = accept ? "accepted" : "dismissed";
    const event = { ...dialog, handledAction, openedAtMs, timestampMs: Date.now() } as const;
    // The page goes on as soon as it has the answer. What its handler does then has to bear a later time.
    while (Date.now() === event.timestampMs) await new Promise((resolve) => setImmediate(resolve));
    await this.cdp.send("Page.handleJavaScriptDialog", params, sessionId);
    this.#tabs.set(event, sessionId);
    this.answered.push(event);
  }
}
