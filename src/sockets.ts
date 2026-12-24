// SPDX-License-Identifier: Apache-2.0
// Messages over WebSockets do not pass the door. Chrome tells of each one it sends, in every page, frame and worker,
// so they are written down too, just after they left instead of before.
import type { Line, Params } from "./line.ts";
import type { RoomRecord } from "./record.ts";
import type { StandIns } from "./secrets.ts";
import { placeOf } from "./sites.ts";

/** What Chrome keeps of answers for a while, so that the record can have their text. */
const KEPT = { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 0 };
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

/** Within this a page tells of a socket that the wall has seen, or before. */
const TOLD_MS = 1_000;

interface SocketsOptions {
  readonly line: Line;
  readonly secrets: StandIns;
  readonly record: RoomRecord;
  readonly isReadOnly: boolean;
  readonly onSent: () => void;
  readonly onPage: (sessionId: string) => void;
}

interface Target {
  readonly type: string;
  readonly targetId: string;
}

export class Sockets {
  readonly #open = new Map<string, string>();
  /** How many sockets there are to a place that no page has told of. */
  readonly #untold = new Map<string, number>();
  /** The room's line to each page. */
  readonly lines = new Map<string, string>();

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
        return void this.#attached(
          String(params.sessionId),
          params.targetInfo as unknown as Target,
          !sessionId,
        );
      case "Network.webSocketCreated":
        this.#open.set(id, String(params.url));
        this.#count(new URL(String(params.url)), -1);
        // In a room that only reads it does not get past the wall, which says so.
        return void (this.options.isReadOnly || this.#sent("SOCKET", String(params.url), "(opened)"));
      case "Network.webSocketClosed":
        return void this.#open.delete(id);
      case "Network.webTransportCreated":
        return void this.#sent("TRANSPORT", String(params.url), "(what goes through it is not seen)");
      case "Network.webSocketFrameSent": {
        const { payloadData = "" } = (params.response ?? {}) as { payloadData?: string };
        this.#sent(
          "SOCKET",
          this.#open.get(id) ?? "(not known: its frame was faster than the room)",
          payloadData,
        );
      }
    }
  }
  #count(url: URL, by: 1 | -1): void {
    this.#untold.set(placeOf(url), (this.#untold.get(placeOf(url)) ?? 0) + by);
  }
  /** The wall saw one. Chrome shows some frames before it tells of them, and then nobody told what they opened first. */
  onSeen(url: URL): void {
    this.#count(url, 1);
    setTimeout(() => {
      if ((this.#untold.get(placeOf(url)) ?? 0) <= 0) return;
      this.#count(url, -1);
      this.#sent("SOCKET", url.href, "(opened)");
    }, TOLD_MS);
  }
  #sent(method: string, url: string, body: string): void {
    const { record, secrets, onSent } = this.options;
    record.left(method, secrets.hide(url), secrets.hide(body));
    onSent();
  }

  async #attached(sessionId: string, { type, targetId }: Target, isByBrowser: boolean): Promise<void> {
    if (type === "page") this.lines.set(targetId, sessionId);
    const { line, isReadOnly, onPage } = this.options;
    const send = (method: string, params: Params) => line.send(method, params, sessionId);
    // The browser told of it already, and each of its pages does so again.
    if (type === "service_worker" && !isByBrowser)
      return void (await send("Runtime.runIfWaitingForDebugger", {}).catch(() => {}));
    // In this order, and without waiting for one before the next: a service worker or a popup answers none before it runs.
    const orders = [
      send("Network.enable", KEPT),
      this.watch(sessionId),
      ...(isReadOnly
        ? [
            send("Page.addScriptToEvaluateOnNewDocument", { source: NO_SOCKETS, runImmediately: true }),
            type.includes("worker") ? send("Runtime.evaluate", { expression: NO_SOCKETS }) : undefined,
          ]
        : []),
      send("Runtime.runIfWaitingForDebugger", {}),
    ];
    // Some kinds of target have no network, no children or no pages.
    await Promise.allSettled(orders);
    if (type === "page") onPage(sessionId);
  }
}
