// SPDX-License-Identifier: Apache-2.0
// The room's own connection to Chrome: the DevTools protocol over a pipe, with a zero byte after each message. Without
// this connection Chrome no longer holds requests back, so when it ends, the room has to end too.
import type { Readable, Writable } from "node:stream";

export type Params = Record<string, unknown>;
/** What a part of the room does on each event that it needs, by the name of the event. */
export type Handlers = Readonly<Record<string, (params: Params, sessionId: string) => void>>;
export interface Pipe {
  readonly to: Writable;
  readonly from: Readable;
}
interface Waiting {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

/** Allows a request with an upload of some 200 MB. More would not fit into the memory of a small server. */
const MAX_MESSAGE = 512 * 1024 * 1024;
const LARGE = 1024 * 1024;

/** Chrome reports the body of a request as text and as bytes. For large ones, dropping the text halves the memory. */
function withoutText(message: Buffer): Buffer {
  if (message.length < LARGE || !message.subarray(0, 40).includes("Fetch.requestPaused")) return message;
  // A page cannot fake these markers, because quotes in its own text are escaped.
  const [before, after] = ['"postData":"', '","hasPostData":'];
  const from = message.indexOf(before);
  const to = message.indexOf(after, from);
  if (from < 0 || to < 0) return message;
  return Buffer.concat([message.subarray(0, from + before.length), message.subarray(to)]);
}

const EVENT = Buffer.from('{"method":"');
/** The name of the event in a message, without parsing the rest; undefined for the response to a command. */
function eventIn(message: Buffer): string | undefined {
  if (!message.subarray(0, EVENT.length).equals(EVENT)) return undefined;
  return message.toString("latin1", EVENT.length, message.indexOf('"', EVENT.length));
}

export class DevTools {
  readonly #handlers = new Map<string, Handlers[string][]>();
  readonly #waiting = new Map<number, Waiting>();
  readonly #ended = Promise.withResolvers<string | undefined>();
  /** Resolves when the connection ends, with the reason if that is not the end of Chrome. */
  readonly ended = this.#ended.promise;
  #isOver = false;
  #lastId = 0;

  constructor(private readonly pipe: Pipe) {
    const { from, to } = pipe;
    let parts: Buffer[] = [];
    let size = 0;
    from.on("data", (chunk: Buffer) => {
      let rest = chunk;
      for (let end = rest.indexOf(0); end >= 0 && !this.#isOver; end = rest.indexOf(0)) {
        const message = Buffer.concat([...parts, rest.subarray(0, end)]);
        rest = rest.subarray(end + 1);
        parts = [];
        size = 0;
        this.#onMessage(message);
      }
      if (rest.length) parts.push(rest);
      size += rest.length;
      if (size > MAX_MESSAGE) this.#end("a page tried to upload more than a room can check");
    });
    for (const event of ["close", "error"]) {
      from.on(event, () => this.#end());
      to.on(event, () => this.#end());
    }
  }

  /** Receives these events of the browser and of each target that the room is attached to. */
  listen(handlers: Handlers): void {
    for (const [event, handler] of Object.entries(handlers))
      this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
  }

  send<Result = Params>(method: string, params: Params = {}, sessionId?: string): Promise<Result> {
    this.#lastId += 1;
    const id = this.#lastId;
    return new Promise<Result>((resolve, reject) => {
      if (this.#isOver) return reject(new Error("Chrome is gone"));
      this.#waiting.set(id, { resolve: resolve as Waiting["resolve"], reject });
      this.pipe.to.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  #onMessage(message: Buffer): void {
    const event = eventIn(message);
    // Chrome sends many events that nobody here needs, for example one for every piece of a response.
    if (event && !this.#handlers.has(event)) return;
    const { id, method, params, result, error, sessionId = "" } = JSON.parse(withoutText(message).toString());
    if (id === undefined) {
      for (const handler of this.#handlers.get(method) ?? []) handler(params, sessionId);
      return;
    }
    const waiting = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (error) waiting?.reject(new Error(error.message));
    else waiting?.resolve(result);
  }

  #end(why?: string): void {
    if (this.#isOver) return;
    this.#isOver = true;
    for (const { reject } of this.#waiting.values()) reject(new Error("Chrome is gone"));
    this.#ended.resolve(why);
  }
}
