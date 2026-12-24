// SPDX-License-Identifier: Apache-2.0
// Messages over WebSockets do not pass the door. Chrome tells of each one it sends, in every page, frame and worker,
// so they are written down too, just after they left instead of before.
import type { Line, Params } from "./line.ts";
import type { RoomRecord } from "./record.ts";
import type { StandIns } from "./secrets.ts";

export class Sockets {
  readonly #open = new Map<string, string>();

  constructor(
    private readonly line: Line,
    private readonly secrets: StandIns,
    private readonly record: RoomRecord,
    private readonly onSent: () => void,
    private readonly onPage: (sessionId: string) => void,
  ) {}

  /** Nothing runs in a new page before it is watched. */
  watch(sessionId?: string): Promise<unknown> {
    return this.line.send(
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
        return void this.#open.set(id, String(params.url));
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
  #sent(method: string, url: string, body: string): void {
    this.record.left(method, this.secrets.hide(url), this.secrets.hide(body));
    this.onSent();
  }

  async #attached(sessionId: string, { type }: { type: string }): Promise<void> {
    const small = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 };
    // Some kinds of target have no network or no children.
    await Promise.allSettled([this.line.send("Network.enable", small, sessionId), this.watch(sessionId)]);
    await this.line.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    if (type === "page") this.onPage(sessionId);
  }
}
