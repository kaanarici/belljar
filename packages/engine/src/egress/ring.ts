// SPDX-License-Identifier: Apache-2.0

/**
 * Fixed-capacity FIFO ring buffer that evicts the oldest item on overflow
 * and tracks the total number of dropped items.
 */
export class BoundedRing<T> {
  readonly #capacity: number;
  readonly #items: T[] = [];
  #head = 0;
  #dropped = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError(`BoundedRing capacity must be a positive integer (received ${capacity})`);
    }
    this.#capacity = capacity;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#items.length;
  }

  get dropped(): number {
    return this.#dropped;
  }

  push(item: T): void {
    if (this.#items.length < this.#capacity) {
      this.#items.push(item);
      return;
    }
    this.#items[this.#head] = item;
    this.#head = (this.#head + 1) % this.#capacity;
    this.#dropped += 1;
  }

  toArray(): T[] {
    if (this.#head === 0 || this.#items.length < this.#capacity) {
      return [...this.#items];
    }
    return [...this.#items.slice(this.#head), ...this.#items.slice(0, this.#head)];
  }

  clear(): void {
    this.#items.length = 0;
    this.#head = 0;
    this.#dropped = 0;
  }
}
