// SPDX-License-Identifier: Apache-2.0
// The room's own line to Chrome: a pipe, on which a message ends with a zero byte and may be of any size. Chrome tells
// of a request with all that it carries, several times over, and lets everything pass once nobody listens. So a line
// that broke is the end of the room.
import type { Readable, Writable } from "node:stream";

export type Params = Record<string, unknown>;
export interface Pipe {
  readonly to: Writable;
  readonly from: Readable;
}
/** Of a request with some 200 MB, or 70 if they are all zeros. More would not fit into the memory of a small server. */
const MAX_MESSAGE = 512 * 1024 * 1024;

const LARGE = 1024 * 1024;
/** What is between two marks goes. Neither can be in what a page wrote: there the quotes have a stroke before them. */
function without(message: Buffer, before: string, after: string): Buffer {
  const from = message.indexOf(before);
  const to = message.indexOf(after, from);
  if (from < 0 || to < 0) return message;
  return Buffer.concat([message.subarray(0, from + before.length), message.subarray(to)]);
}
/** Of a request Chrome tells the content as text and as bytes, and both again with the answer. The bytes once will do. */
function lighter(message: Buffer): Buffer {
  if (message.length < LARGE || !message.subarray(0, 40).includes("Fetch.requestPaused")) return message;
  const once = without(message, '"postData":"', '","hasPostData":');
  const isAnswer = once.subarray(-LARGE / 4).includes('"responseStatusCode":');
  return isAnswer ? without(once, '"postDataEntries":[', "]") : once;
}

export class Line {
  readonly #waiting = new Map<
    number,
    { resolve: (result: Params) => void; reject: (error: Error) => void }
  >();
  readonly #ended = Promise.withResolvers<string | undefined>();
  /** Once Chrome does not hear the room any more, or the room not Chrome; with the reason, if it is the room's. */
  readonly ended = this.#ended.promise;
  #isOver = false;
  #last = 0;

  constructor(
    private readonly pipe: Pipe,
    private readonly onEvent: (method: string, params: Params, sessionId?: string) => void,
  ) {
    const { from, to } = pipe;
    let parts: Buffer[] = [];
    let size = 0;
    from.on("data", (chunk: Buffer) => {
      if (this.#isOver) return;
      let rest = chunk;
      for (let end = rest.indexOf(0); end >= 0 && !this.#isOver; end = rest.indexOf(0)) {
        parts.push(rest.subarray(0, end));
        rest = rest.subarray(end + 1);
        const message = lighter(Buffer.concat(parts)).toString();
        parts = [];
        size = 0;
        this.#hear(message);
      }
      if (rest.length) parts.push(rest);
      size += rest.length;
      if (size > MAX_MESSAGE) this.#end("a page was to send more at once than a room can look through");
    });
    for (const event of ["close", "error"]) {
      from.on(event, () => this.#end());
      to.on(event, () => this.#end());
    }
  }

  #hear(message: string): void {
    const { id, method, params, result, error, sessionId } = JSON.parse(message);
    if (!id) return void this.onEvent(method, params, sessionId);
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

  send<T = Params>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    this.#last += 1;
    const id = this.#last;
    return new Promise<T>((resolve, reject) => {
      if (this.#isOver) return reject(new Error("Chrome is gone"));
      this.#waiting.set(id, { resolve: resolve as (result: Params) => void, reject });
      this.pipe.to.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }
}
