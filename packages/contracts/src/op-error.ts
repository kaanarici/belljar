// SPDX-License-Identifier: Apache-2.0

/** HTTP status of each refusal an operation can answer, and whether repeating it may help. */
export const OP_ERRORS = {
  unauthenticated: { status: 401, retryable: false },
  unauthorized: { status: 401, retryable: false },
  forbidden: { status: 403, retryable: false },
  not_found: { status: 404, retryable: false },
  unknown_op: { status: 404, retryable: false },
  invalid_argument: { status: 400, retryable: false },
  stale_generation: { status: 409, retryable: false },
  lease_not_ready: { status: 409, retryable: true },
  lease_expired: { status: 410, retryable: false },
  operation_busy: { status: 429, retryable: true },
  payload_too_large: { status: 413, retryable: false },
  internal_error: { status: 500, retryable: true },
} as const;

export type CatalogErrorCode = keyof typeof OP_ERRORS;

export class CatalogOpError extends Error {
  override readonly name = "CatalogOpError";
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    readonly code: CatalogErrorCode,
    readonly reason?: string,
    message = reason ? `${code}: ${reason}` : code,
  ) {
    super(message);
    ({ status: this.status, retryable: this.retryable } = OP_ERRORS[code]);
  }
}
