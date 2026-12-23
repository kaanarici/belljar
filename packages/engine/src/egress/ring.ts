// SPDX-License-Identifier: Apache-2.0
/** The newest items of a stream. Cursors count from its start, so a reader learns when it missed some. */
export class Ring<T> {
  readonly #items: T[] = [];
  readonly #sizes: number[] = [];
  #size = 0;
  #dropped = 0;

  constructor(
    private readonly maxItems: number,
    private readonly maxSize = Number.POSITIVE_INFINITY,
  ) {}

  /** Items that were pushed out by newer ones. */
  get dropped(): number {
    return this.#dropped;
  }
  /** Items ever added: the cursor of the next one. */
  get total(): number {
    return this.#dropped + this.#items.length;
  }

  push(item: T, size = 0): void {
    this.#items.push(item);
    this.#sizes.push(size);
    this.#size += size;
    while (this.#items.length > this.maxItems || (this.#size > this.maxSize && this.#items.length > 1)) {
      this.#items.shift();
      this.#size -= this.#sizes.shift() ?? 0;
      this.#dropped += 1;
    }
  }

  toArray(): T[] {
    return [...this.#items];
  }

  /** What was added from cursor `since` on. A cursor from before the oldest item, or from the future, gets all. */
  since(since: number): { items: T[]; nextCursor: number; dropped: number } {
    const { total } = this;
    const skip = Math.floor(since) - this.#dropped;
    const isKnown = skip >= 0 && since <= total;
    return {
      items: this.#items.slice(isKnown ? skip : 0),
      nextCursor: total,
      dropped: isKnown ? 0 : Math.max(this.#dropped - since, since - total) || 0,
    };
  }
}
