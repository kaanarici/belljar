// SPDX-License-Identifier: Apache-2.0

export type Headers = Readonly<Record<string, string>>;

/** The event usually comes first, or within milliseconds. */
const WAIT_MS = 2_000;
const MAX_KEPT = 1024 * 1024;

interface Kept {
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
  readonly #kept = new Map<string, Kept>();
  readonly #wanted = new Map<string, (event: { url: string; headers: Headers }) => void>();
  #size = 0;

  /** Takes in one event. A redirect repeats the request id with another URL. */
  add(session: string, params: Record<string, unknown>): void {
    const { requestId, request } = params as {
      requestId?: string;
      request?: { url: string; headers?: Headers };
    };
    if (!requestId || !request) return;
    const { url } = request;
    const written = Object.entries(request.headers ?? {}).filter(([, value]) => /[^\0-\x7f]/.test(value));
    const headers = Object.fromEntries(written);
    this.#wanted.get(requestId)?.({ url, headers });
    this.drop(requestId);
    const size = written.reduce((sum, [name, value]) => sum + name.length + value.length, url.length + 100);
    this.#kept.set(requestId, { session, url, headers, size });
    this.#size += size;
    for (const [oldest] of this.#kept) {
      if (this.#size <= MAX_KEPT) break;
      this.drop(oldest);
    }
  }

  /** What was kept for a paused request, which is then forgotten; undefined if its event has not come. */
  take(requestId: string, url: string): Headers | undefined {
    const kept = this.#kept.get(requestId);
    if (kept?.url !== url) return undefined;
    this.drop(requestId);
    return kept.headers;
  }

  /** The same for an event still to come. */
  async wait(requestId: string, url: string): Promise<Headers | undefined> {
    const arrival = Promise.withResolvers<Headers | undefined>();
    this.#wanted.set(requestId, (event) => {
      if (event.url === url) arrival.resolve(event.headers);
    });
    const late = setTimeout(() => arrival.resolve(undefined), WAIT_MS);
    const headers = await arrival.promise;
    clearTimeout(late);
    this.#wanted.delete(requestId);
    return headers;
  }

  /** The request has ended. */
  drop(requestId: string): void {
    this.#size -= this.#kept.get(requestId)?.size ?? 0;
    this.#kept.delete(requestId);
  }

  /** The page in `session` was left. */
  leave(session: string): void {
    for (const [requestId, kept] of this.#kept) if (kept.session === session) this.drop(requestId);
  }
}
