// SPDX-License-Identifier: Apache-2.0
// Messages over WebSockets do not pass the door. Chrome tells of each one it sends, in every page, frame and worker,
// so they are written down too, just after they left instead of before.
import { READ_ONLY } from "./door.ts";
import type { Line, Params } from "./line.ts";
import type { RoomRecord } from "./record.ts";
import type { StandIns } from "./secrets.ts";

/** What Chrome keeps of answers for a while, so that the record can have their text. */
const KEPT = { maxTotalBufferSize: 4_000_000, maxResourceBufferSize: 1_000_000, maxPostDataSize: 0 };
/** A WebSocket as one that cannot connect, which sites are ready for. */
const NO_SOCKETS = `for (const name of ["WebSocket", "WebSocketStream"]) if (name in self) delete self[name];
self.WebSocket = class WebSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0; bufferedAmount = 0; binaryType = "blob"; protocol = ""; extensions = "";
  onopen = null; onmessage = null; onerror = null; onclose = null;
  constructor(url) {
    super();
    this.url = String(url);
    setTimeout(() => {
      this.readyState = 3;
      for (const event of [new Event("error"), new CloseEvent("close", { code: 1006 })]) {
        this.dispatchEvent(event);
        this["on" + event.type]?.(event);
      }
    });
  }
  send() { throw new DOMException("Still in CONNECTING state", "InvalidStateError"); }
  close() {}
};`;

export interface SocketsOptions {
  readonly line: Line;
  readonly secrets: StandIns;
  readonly record: RoomRecord;
  /** What is sent over a socket cannot be told from a write: a room that only reads has none. */
  readonly isReadOnly: boolean;
  /** Ends every connection there is. */
  readonly cut: () => void;
  readonly onSent: () => void;
  readonly onPage: (sessionId: string) => void;
}

export class Sockets {
  readonly #open = new Map<string, string>();

  constructor(private readonly options: SocketsOptions) {}

  /** Nothing runs in a new page before it is watched. */
  watch(sessionId?: string): Promise<unknown> {
    return this.options.line.send(
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId,
    );
  }

  onEvent(method: string, params: Params, sessionId = ""): void {
    const id = `${sessionId}:${params.requestId ?? params.transportId}`;
    switch (method) {
      case "Target.attachedToTarget":
        return void this.#attached(String(params.sessionId), params.targetInfo as { type: string });
      case "Network.webSocketCreated":
        return void this.#created(id, String(params.url));
      case "Network.webSocketClosed":
        return void this.#open.delete(id);
      case "Network.webTransportCreated":
        return void this.#sent("TRANSPORT", String(params.url), "(what goes through it is not seen)");
      case "Network.webSocketFrameSent": {
        const { payloadData = "" } = (params.response ?? {}) as { payloadData?: string };
        this.#sent("SOCKET", this.#open.get(id) ?? "", payloadData);
      }
    }
  }
  #created(id: string, url: string): void {
    const { isReadOnly, record, secrets, cut } = this.options;
    if (!isReadOnly) {
      this.#open.set(id, url);
      return void this.#sent("SOCKET", url, "(opened)");
    }
    // Made by a trick, as pages have none. It takes a moment to connect, and does not get it.
    cut();
    record.held("SOCKET", secrets.hide(url), READ_ONLY);
  }
  #sent(method: string, url: string, body: string): void {
    const { record, secrets, onSent } = this.options;
    record.left(method, secrets.hide(url), secrets.hide(body));
    onSent();
  }

  async #attached(sessionId: string, { type }: { type: string }): Promise<void> {
    const { line, isReadOnly, onPage } = this.options;
    const send = (method: string, params: Params) => line.send(method, params, sessionId);
    // Some kinds of target have no network, no children or no pages.
    await Promise.allSettled([
      send("Network.enable", KEPT),
      this.watch(sessionId),
      ...(isReadOnly
        ? [
            send("Page.addScriptToEvaluateOnNewDocument", { source: NO_SOCKETS, runImmediately: true }),
            type.includes("worker") ? send("Runtime.evaluate", { expression: NO_SOCKETS }) : undefined,
          ]
        : []),
    ]);
    await send("Runtime.runIfWaitingForDebugger", {}).catch(() => {});
    if (type === "page") onPage(sessionId);
  }
}
