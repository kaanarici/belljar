// SPDX-License-Identifier: Apache-2.0
// Attaches the room to every page, frame and worker before any script runs in it, so that the room receives its events.
// WebSockets are only seen here, as they bypass the request gate. The egress proxy limits them to the room's sites.
import type { Secrets } from "../policy/secrets.ts";
import type { RequestLog } from "../storage/request-log.ts";
import type { DevTools, Params } from "./devtools.ts";

/** How much of the responses Chrome keeps for a while, so that the text of responses to writes can be logged. */
const KEEP = { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 0 };

interface TargetsOptions {
  readonly devtools: DevTools;
  readonly secrets: Secrets;
  readonly log: RequestLog;
  /** The address of the room's own browser. An extension's connection to it stays in the room and is not logged. */
  readonly ownAddress: () => string;
  readonly onPage: (sessionId: string) => void;
}

export class Targets {
  /** The room's session with each page, by target ID. */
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

  /** Attaches to the targets of the browser, or to those of another target: a page has its own frames and workers. */
  attachToAll(sessionId?: string): Promise<unknown> {
    const how = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    return this.options.devtools.send("Target.setAutoAttach", how, sessionId);
  }

  async #onAttached(params: Params, isByBrowser: boolean): Promise<void> {
    const { devtools, onPage } = this.options;
    const sessionId = String(params.sessionId);
    const { type, targetId } = params.targetInfo as { type: string; targetId: string };
    if (type === "page") this.pages.set(targetId, sessionId);
    // The browser has reported this service worker already, and each of its pages reports it again.
    const isKnown = type === "service_worker" && !isByBrowser;
    // Send all at once: a service worker or a popup answers only after it runs. Some targets reject some commands.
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
