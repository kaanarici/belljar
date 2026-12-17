// SPDX-License-Identifier: Apache-2.0
import { type AccessAuditLog, classifyAnonDenialReason } from "./access-audit.ts";
import {
  CATALOG_VERSION,
  CatalogOpError,
  type CatalogRight,
  compareCatalogVersion,
  negotiateCatalogVersion,
  OPERATION_CATALOG,
} from "./catalog.ts";
import {
  CATALOG_OP_NAMES,
  type CatalogHandlers,
  type CatalogInputMap,
  type CatalogOpName,
  type CatalogOutputMap,
  isCatalogOpName,
} from "./generated/catalog-types.ts";
import { validateCatalogOpInput } from "./generated/catalog-validators.ts";
import type { ControlCapability, ControlRole } from "./types.ts";

export interface CatalogPrincipalAuth {
  readonly authenticated: boolean;
  readonly principalId?: string;
  readonly credentialId?: string;
  readonly rights: readonly CatalogRight[];
  readonly denyCode?: "unauthenticated" | "unauthorized" | "forbidden" | "lease_expired" | "not_found";
  readonly denyReason?: string;
}

export interface CatalogInvokeRequest<K extends CatalogOpName = CatalogOpName> {
  readonly op: K | string;
  readonly args: unknown;
  readonly clientVersion?: string | null;
  readonly auth: CatalogPrincipalAuth;
  readonly auditLog?: AccessAuditLog;
}

/** Derives catalog rights from a session's `(role, capability)` pair. */
export function catalogRightsForControl(
  role: ControlRole,
  capability: ControlCapability,
): readonly CatalogRight[] {
  if (role === "observer" || capability === "read") return ["session:read"];
  if (capability === "interact") return ["session:read", "session:write"];
  return ["session:read", "session:write", "session:control"];
}

/**
 * Contract-agnostic dispatcher for generated catalog operations (ADR 02, P06 Option A).
 * Runs in one fixed order on local, daemon, and routed tiers:
 *   1. version negotiation
 *   2. authentication
 *   3. op lookup + version availability
 *   4. rights check before handler lookup
 *   5. generated input validation (including per-field `since`)
 *   6. handler execution from a coverage-checked `CatalogHandlers` map
 */
export class CatalogDispatcher<TCtx> {
  private readonly handlers: CatalogHandlers<TCtx>;

  constructor(handlers: CatalogHandlers<TCtx>) {
    for (const op of CATALOG_OP_NAMES) {
      if (typeof handlers[op] !== "function") {
        throw new Error(`Catalog handler missing for operation "${op}"`);
      }
    }
    this.handlers = handlers;
  }

  async invoke<K extends CatalogOpName>(
    ctx: TCtx,
    req: CatalogInvokeRequest<K>,
  ): Promise<{ readonly value: CatalogOutputMap[K]; readonly negotiatedVersion: string }> {
    const deny = (
      code:
        | "version_unsupported"
        | "unauthenticated"
        | "unauthorized"
        | "forbidden"
        | "not_found"
        | "unknown_op"
        | "invalid_argument"
        | "lease_expired",
      reason: string,
    ): never => {
      const err = new CatalogOpError(code, reason);
      if (req.auditLog) {
        if (req.auth.principalId) {
          req.auditLog.recordAuthenticatedDenial({
            principalId: req.auth.principalId,
            ...(req.auth.credentialId ? { credentialId: req.auth.credentialId } : {}),
            op: String(req.op),
            code: err.code,
            reason,
            status: err.status,
          });
        } else {
          req.auditLog.recordAnonymousDenial(classifyAnonDenialReason(reason, err.code));
        }
      }
      throw err;
    };

    const ver = negotiateCatalogVersion(
      req.clientVersion ?? "",
      OPERATION_CATALOG.minClient,
      OPERATION_CATALOG.version,
    );
    if (!ver.ok) return deny("version_unsupported", ver.reason);

    if (!req.auth.authenticated) {
      return deny(
        req.auth.denyCode ?? "unauthenticated",
        req.auth.denyReason ?? "missing_or_invalid_credential",
      );
    }

    if (typeof req.op !== "string" || !isCatalogOpName(req.op)) {
      return deny("unknown_op", `unknown_catalog_op:${String(req.op)}`);
    }
    const op = req.op as K;
    const spec = OPERATION_CATALOG.ops[op];
    if (compareCatalogVersion(spec.since, ver.version) > 0) {
      return deny("unknown_op", `op_${op}_unavailable_in_${ver.version}`);
    }

    for (const required of spec.rights) {
      if (!req.auth.rights.includes(required)) {
        return deny("forbidden", `${op}_requires_${required}`);
      }
    }

    const validated = validateCatalogOpInput(op, req.args, ver.version);
    if (!validated.ok) {
      return deny(
        validated.code === "version_unsupported" || validated.code === "unknown_op"
          ? validated.code
          : "invalid_argument",
        validated.reason,
      );
    }

    const handler = this.handlers[op] as (
      context: TCtx,
      input: CatalogInputMap[K],
    ) => Promise<CatalogOutputMap[K]>;
    const value = await handler(ctx, validated.value);
    return { value, negotiatedVersion: ver.version };
  }
}

export { CATALOG_VERSION };

export interface WatchStreamOptions {
  readonly query?: string;
  readonly budgetTokens?: number;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxEvents?: number;
  readonly interactive?: boolean;
  readonly signal?: AbortSignal;
}

const MAX_WAIT_PER_POLL_MS = 2_000;

/**
 * Convenience AsyncGenerator built directly on top of the generated `watch` catalog operation.
 * Shared across local, daemon, and routed SDK sessions so convenience methods call the same operation.
 */
export async function* streamWatchCatalog(
  callWatch: (args: CatalogInputMap["watch"]) => Promise<CatalogOutputMap["watch"]>,
  options: WatchStreamOptions = {},
): AsyncGenerator<CatalogOutputMap["watch"]["events"][number], void, void> {
  const maxEvents =
    options.maxEvents !== undefined && Number.isFinite(options.maxEvents)
      ? Math.max(1, Math.floor(options.maxEvents))
      : Number.MAX_SAFE_INTEGER;
  const pollIntervalMs =
    options.pollIntervalMs !== undefined && Number.isFinite(options.pollIntervalMs)
      ? Math.min(10_000, Math.max(10, Math.floor(options.pollIntervalMs)))
      : 100;
  const debounceMs =
    options.debounceMs !== undefined && Number.isFinite(options.debounceMs)
      ? Math.min(5_000, Math.max(0, Math.floor(options.debounceMs)))
      : 50;

  let cursor = 0;
  let emitted = 0;
  const signal = options.signal;
  const raceAbort = <T>(p: Promise<T>): Promise<T | null> => {
    if (!signal) return p;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve, reject) => {
      const onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) resolve(null);
          else reject(e);
        },
      );
    });
  };
  while (emitted < maxEvents && !signal?.aborted) {
    const remaining = maxEvents - emitted;
    const limit = Math.min(100, remaining);
    const waitMs = cursor === 0 ? 0 : Math.min(MAX_WAIT_PER_POLL_MS, Math.max(pollIntervalMs * 2, 200));
    const reply = await raceAbort(
      callWatch({
        after: cursor,
        limit,
        waitMs,
        pollIntervalMs,
        debounceMs,
        ...(options.query !== undefined ? { query: options.query } : {}),
        ...(options.budgetTokens !== undefined ? { budgetTokens: options.budgetTokens } : {}),
        ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
      }),
    );
    if (!reply || signal?.aborted) return;
    cursor = reply.reset ? reply.cursor : Math.max(cursor, reply.cursor);
    for (const ev of reply.events) {
      yield ev;
      emitted += 1;
      if (emitted >= maxEvents || signal?.aborted) return;
    }
  }
}
