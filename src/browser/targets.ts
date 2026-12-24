// SPDX-License-Identifier: Apache-2.0
// Attaches the room to every page, frame and worker before anything runs in it, so that it hears of what they do.
// WebSockets are known only this way: they do not pass the request gate. The proxy holds them to the room's sites.
import type { Secrets } from "../policy/secrets.ts";
import type { RequestLog } from "../storage/request-log.ts";
import type { DevTools, Params } from "./devtools.ts";

/** What Chrome keeps of answers for a while, so that the log can have the text of those to writes. */
const KEEP = { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 0 };

interface TargetsOptions {
  readonly devtools: DevTools;
  readonly secrets: Secrets;
  readonly log: RequestLog;
  /** The address of the room's own browser: an extension that drives it does not leave the room by that. */
  readonly ownAddress: () => string;
  readonly onPage: (sessionId: string) => void;
}

export class Targets {
  /** The room's session with each page, by the page's target. */
  readonly pages = new Map<string, string>();

  constructor(private readonly options: TargetsOptions) {
    options.devtools.listen((method, params, sessionId) => {
      if (method === "Target.attachedToTarget") void this.#onAttached(params, !sessionId);
      const url = String(params.url);
      if (method === "Network.webSocketCreated" && url !== options.ownAddress()) this.#log("SOCKET", url);
      if (method === "Network.webTransportCreated") this.#log("TRANSPORT", url);
    });
  }

  #log(method: string, url: string): void {
    const { log, secrets } = this.options;
    log.sent({ method, url: secrets.redact(url) });
  }

  /** Of the browser, or of a target: a page has frames and workers of its own. */
  attachToAll(sessionId?: string): Promise<unknown> {
    const how = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    return this.options.devtools.send("Target.setAutoAttach", how, sessionId);
  }

  async #onAttached(params: Params, isByBrowser: boolean): Promise<void> {
    const { devtools, onPage } = this.options;
    const sessionId = String(params.sessionId);
    const { type, targetId } = params.targetInfo as { type: string; targetId: string };
    if (type === "page") this.pages.set(targetId, sessionId);
    // The browser told of a service worker already, and each of its pages does so again.
    const isKnown = type === "service_worker" && !isByBrowser;
    // All at once: a service worker or a popup answers nothing before it runs. Some kinds of target do not know all.
    await Promise.allSettled([
      ...(isKnown
        ? []
        : [
            devtools.send("Network.enable", KEEP, sessionId),
            devtools.send("Page.enable", {}, sessionId),
            this.attachToAll(sessionId),
          ]),
      devtools.send("Runtime.runIfWaitingForDebugger", {}, sessionId),
    ]);
    if (type === "page") onPage(sessionId);
  }
}
