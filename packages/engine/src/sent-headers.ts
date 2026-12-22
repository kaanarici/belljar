// SPDX-License-Identifier: Apache-2.0

export type Headers = Readonly<Record<string, string>>;

/** The event usually comes first, or within milliseconds. A request whose headers stay unknown is not let through. */
const WAIT_MS = 2_000;
const MAX_KEPT = 4_096;

/**
 * Each request's headers as Chrome sends them, one character per byte, from `Network.requestWillBeSent`. The
 * paused request itself leaves out bytes that are not valid UTF-8, and some of the characters after them.
 */
export class SentHeaders {
  readonly #kept = new Map<string, Headers>();
  readonly #wanted = new Map<string, (headers: Headers) => void>();

  /** Takes in one event. A redirect repeats the request id with another URL. */
  add(params: Record<string, unknown>): void {
    const { url, headers } = (params.request ?? {}) as { url?: string; headers?: Headers };
    if (typeof params.requestId !== "string" || !url || !headers) return;
    const key = `${params.requestId} ${url}`;
    const wanted = this.#wanted.get(key);
    if (wanted) {
      wanted(headers);
      return;
    }
    this.#kept.set(key, headers);
    const [oldest] = this.#kept.keys();
    if (this.#kept.size > MAX_KEPT && oldest !== undefined) this.#kept.delete(oldest);
  }

  /** The headers of one paused request, once; undefined if they do not come. */
  async take(networkId: string | undefined, url: string): Promise<Headers | undefined> {
    if (networkId === undefined) return undefined;
    const key = `${networkId} ${url}`;
    const kept = this.#kept.get(key);
    if (kept) {
      this.#kept.delete(key);
      return kept;
    }
    const arrival = Promise.withResolvers<Headers | undefined>();
    this.#wanted.set(key, arrival.resolve);
    const late = setTimeout(() => arrival.resolve(undefined), WAIT_MS);
    const headers = await arrival.promise;
    clearTimeout(late);
    this.#wanted.delete(key);
    return headers;
  }
}
