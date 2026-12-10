// SPDX-License-Identifier: Apache-2.0

export interface BelljarErrorOptions extends ErrorOptions {
  /** Whether repeating the same call can succeed without changing inputs. Default `false`. */
  retryable?: boolean;
}

/** Base for every typed Belljar error: a stable machine `code` plus whether a retry can help. */
export abstract class BelljarError extends Error {
  abstract readonly code: string;
  readonly retryable: boolean;

  constructor(message: string, options: BelljarErrorOptions = {}) {
    const { retryable, ...errorOptions } = options;
    super(message, errorOptions);
    this.retryable = retryable ?? false;
  }
}
