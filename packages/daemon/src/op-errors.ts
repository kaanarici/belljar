// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import {
  ActionUnknownAfterDispatchError,
  CatalogOpError,
  ControlAuthError,
  EgressRefusedError,
  LeaseExpiredError,
  SecretVaultError,
  StaleGenerationError,
  TabError,
} from "@belljar/contracts";
import { TraceRefusedError } from "@belljar/contracts/traces";
import { CdpConnectionClosedError } from "@belljar/engine";
import { ActionRefusalError } from "@belljar/runtime";

interface PreencodedJson {
  json: string;
  byteLength: number;
}

/** Wire JSON already built for a reply, keyed by identity so the reply object itself is never touched. */
const preencoded = new WeakMap<object, PreencodedJson>();

export function attachPreencodedJson<T extends object>(
  value: T,
  json: string,
  byteLength = Buffer.byteLength(json, "utf8"),
): T {
  preencoded.set(value, { json, byteLength });
  return value;
}

export function getPreencodedJson(value: unknown): PreencodedJson | undefined {
  return typeof value === "object" && value !== null ? preencoded.get(value) : undefined;
}

export class DaemonHttpError extends Error {
  readonly status: number;
  readonly code: Contracts.WireErrorCode;
  readonly reason?: string;
  readonly retryAfterMs?: number;
  readonly retryable?: boolean;
  readonly principalId?: string;
  readonly credentialId?: string;

  constructor(
    status: number,
    code: Contracts.WireErrorCode,
    reason?: string,
    retryAfterMs?: number,
    extra?: { retryable?: boolean; principalId?: string; credentialId?: string },
    /** Sent to the caller in place of `code: reason`. */
    readonly wireMessage?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "DaemonHttpError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
    this.retryable = extra?.retryable;
    this.principalId = extra?.principalId;
    this.credentialId = extra?.credentialId;
  }
}

export function mapRuntimeErrorToHttp(error: unknown): DaemonHttpError {
  if (error instanceof DaemonHttpError) return error;
  if (error instanceof CatalogOpError) {
    return new DaemonHttpError(error.status, error.code, error.reason, undefined, {
      retryable: error.retryable,
    });
  }
  if (error instanceof TraceRefusedError) {
    return new DaemonHttpError(error.status, error.code, error.reason, undefined, { retryable: false });
  }
  if (error instanceof StaleGenerationError) {
    return new DaemonHttpError(409, "stale_generation", "generation_mismatch");
  }
  if (error instanceof LeaseExpiredError) {
    return new DaemonHttpError(410, "lease_expired", "lease_deadline_expired");
  }
  if (error instanceof CdpConnectionClosedError) {
    return new DaemonHttpError(410, "lease_expired", "cdp_connection_closed");
  }
  if (error instanceof ControlAuthError) {
    return new DaemonHttpError(403, "forbidden", error.reason);
  }
  if (error instanceof ActionUnknownAfterDispatchError) {
    return new DaemonHttpError(503, "action_unknown_after_dispatch", "action_outcome_uncertain");
  }
  if (error instanceof EgressRefusedError) {
    return new DaemonHttpError(403, "egress_refused", error.reason);
  }
  if (error instanceof TabError) {
    return error.reason === "tab_not_found"
      ? new DaemonHttpError(404, "not_found", error.reason)
      : new DaemonHttpError(409, "bad_request", error.reason);
  }
  if (error instanceof SecretVaultError) {
    // The code only: vault messages name the secret, and nothing about its value may reach the wire.
    return new DaemonHttpError(400, "bad_request", error.code);
  }
  if (error instanceof ActionRefusalError) {
    return new DaemonHttpError(409, "bad_request", `action_refused:${error.reason}`);
  }
  return new DaemonHttpError(500, "internal_error", "operation_failed");
}
