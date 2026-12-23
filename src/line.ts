// SPDX-License-Identifier: Apache-2.0
// The room's own line to Chrome.
export type Params = Record<string, unknown>;

export class Line {
  readonly #socket: WebSocket;
  readonly #waiting = new Map<
    number,
    { resolve: (result: Params) => void; reject: (error: Error) => void }
  >();
  #last = 0;

  private constructor(
    socket: WebSocket,
    onEvent: (method: string, params: Params, sessionId?: string) => void,
  ) {
    this.#socket = socket;
    socket.onmessage = ({ data }) => {
      const { id, method, params, result, error, sessionId } = JSON.parse(String(data));
      if (!id) return onEvent(method, params, sessionId);
      const waiting = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (error) waiting?.reject(new Error(error.message));
      else waiting?.resolve(result);
    };
    socket.onclose = () => {
      for (const { reject } of this.#waiting.values()) reject(new Error("Chrome is gone"));
    };
  }

  static async open(
    address: string,
    onEvent: (method: string, params: Params, sessionId?: string) => void,
  ): Promise<Line> {
    const socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    return new Line(socket, onEvent);
  }

  send<T = Params>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    this.#last += 1;
    const id = this.#last;
    return new Promise<T>((resolve, reject) => {
      if (this.#socket.readyState !== WebSocket.OPEN) return reject(new Error("Chrome is gone"));
      this.#waiting.set(id, { resolve: resolve as (result: Params) => void, reject });
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
}
