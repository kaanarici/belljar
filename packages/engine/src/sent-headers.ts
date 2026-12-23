// SPDX-License-Identifier: Apache-2.0

export type Headers = Readonly<Record<string, string>>;

/** The event usually comes first, or within milliseconds. */
const WAIT_MS = 2_000;
const MAX_KEPT_BYTES = 1024 * 1024;

interface Sent {
  readonly session: string;
  readonly url: string;
  readonly headers: Headers;
  readonly size: number;
}

/**
 * The headers of requests about to be paused that hold more than ASCII, as Chrome sends them, one character per byte,
 * from `Network.requestWillBeSent`. The paused request itself leaves out bytes that are not valid UTF-8, and some of
 * the characters after them. A request sent as its page is left has no such event.
 */
export class SentHeaders {
  readonly #kept = new Map<string, Sent>();
  readonly #awaited = new Map<string, (sent: Sent) => void>();
  #size = 0;

  /** Takes in one event. A redirect repeats the request id with another URL. */
  add(session: string, params: Record<string, unknown>): void {
    const { requestId, request } = params as {
      requestId: string;
      request: { url: string; headers?: Headers };
    };
    const { url } = request;
    const written = Object.entries(request.headers ?? {}).filter(([, value]) => /[^\0-\x7f]/.test(value));
    const size = 100 + url.length + JSON.stringify(written).length;
    const sent = { session, url, headers: Object.fromEntries(written), size };
    this.#awaited.get(requestId)?.(sent);
    this.drop(requestId);
    this.#kept.set(requestId, sent);
    this.#size += size;
    for (const [oldest] of this.#kept) if (this.#size > MAX_KEPT_BYTES) this.drop(oldest);
  }

  /** What was kept for a paused request, which is then forgotten; undefined if its event has not come. */
  take(requestId: string, url: string): Headers | undefined {
    const sent = this.#kept.get(requestId);
    if (sent?.url !== url) return undefined;
    this.drop(requestId);
    return sent.headers;
  }

  /** The same for an event still to come. */
  wait(requestId: string, url: string): Promise<Headers | undefined> {
    return new Promise<Headers | undefined>((resolve) => {
      const late = setTimeout(resolve, WAIT_MS, undefined);
      this.#awaited.set(requestId, (sent) => {
        if (sent.url !== url) return;
        clearTimeout(late);
        resolve(sent.headers);
      });
    }).finally(() => this.#awaited.delete(requestId));
  }

  /** The request has ended. */
  drop(requestId: string): void {
    this.#size -= this.#kept.get(requestId)?.size ?? 0;
    this.#kept.delete(requestId);
  }

  /** The page in `session` was left. */
  leave(session: string): void {
    for (const [requestId, sent] of this.#kept) if (sent.session === session) this.drop(requestId);
  }
}
