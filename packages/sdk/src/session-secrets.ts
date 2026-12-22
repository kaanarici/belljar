// SPDX-License-Identifier: Apache-2.0
// Per-session secret registration, listing, deletion, and ergonomic fill/TOTP helpers (local + remote + fleet).
import type * as Contracts from "@belljar/contracts";
import {
  ControlAuthError,
  formatGenerationEtag,
  LeaseExpiredError,
  SecretVaultError,
  type SecretVaultErrorCode,
  StaleGenerationError,
} from "@belljar/contracts";
import {
  type BlindInjectionTarget,
  type DeleteLeaseSecretReply,
  isValidSecretName,
  type ListLeaseSecretsReply,
  type RegisterLeaseSecretRequest,
  type SecretInjectionRule,
} from "@belljar/contracts/secrets";
import type { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import {
  isOnePasswordRef,
  loadSecretManifest,
  ONEPASSWORD_DEFAULT_TIMEOUT_MS,
  type ResolveOnePasswordOptions,
  type ResolveSecretEntriesOptions,
  resolveOnePasswordRef,
  resolveSecretEntries,
  type SecretManifestEntry,
} from "@belljar/runtime";
import { RemoteBrowserControl, RemoteHttpError } from "./remote-control.ts";

export {
  type BlindInjectionTarget,
  type DeleteLeaseSecretReply,
  isOnePasswordRef,
  type ListLeaseSecretsReply,
  loadSecretManifest,
  ONEPASSWORD_DEFAULT_TIMEOUT_MS,
  type RegisterLeaseSecretRequest,
  type ResolveOnePasswordOptions,
  type ResolveSecretEntriesOptions,
  resolveOnePasswordRef,
  resolveSecretEntries,
  type SecretInjectionRule,
  type SecretManifestEntry,
};

export interface FillSecretOptions extends Contracts.ActOptions {
  readonly snapshotId?: number;
  readonly timeoutMs?: number;
  /** `"fill"` (default) sets input value directly; `"type"` dispatches keystrokes with per-key origin/focus re-checks. */
  readonly mode?: "fill" | "type";
  /** Per-key delay in ms when `mode === "type"`. */
  readonly delayMs?: number;
}

export interface SessionSecretBackend {
  register(
    name: string,
    value: string,
    options: Contracts.RegisterSecretOptions,
  ): Promise<Contracts.SecretHandle>;
  list(): Promise<Contracts.SecretHandle[]>;
  delete(name: string): Promise<boolean>;
}

const VAULT_CODES = new Set<string>([
  "unknown_secret",
  "origin_not_allowed",
  "invalid_secret",
  "blind_only_secret",
  "secret_limit_exceeded",
  "tripwire_unavailable",
]);

function mapRemoteSecretError(error: unknown, leaseId: string, generation: number): unknown {
  if (!(error instanceof RemoteHttpError)) return error;
  if (error.code === "stale_generation") return new StaleGenerationError(leaseId, generation, -1);
  if (error.code === "lease_expired") return new LeaseExpiredError(leaseId, Date.now(), error.reason);
  if (error.code === "forbidden")
    return new ControlAuthError("capability_exceeded", leaseId, error.reason ?? "forbidden");
  if (error.reason && VAULT_CODES.has(error.reason)) {
    return new SecretVaultError(error.reason as SecretVaultErrorCode, error.reason);
  }
  return error;
}

function assertSessionPrincipal(requested: string | undefined, sessionPrincipalId: string): void {
  if (requested === undefined) return;
  if (requested.trim() !== sessionPrincipalId) {
    throw new SecretVaultError(
      "invalid_secret",
      "session secrets are bound to the session principal and cannot target another principalId",
    );
  }
}

function createRemoteSecretBackend(control: RemoteBrowserControl, principalId: string): SessionSecretBackend {
  const call = async <T>(
    subPath: string,
    init: { method: "GET" | "POST" | "DELETE"; body?: unknown; ifMatch?: boolean },
  ): Promise<T> => {
    try {
      const headers: Record<string, string> = {};
      if (init.ifMatch) headers["if-match"] = formatGenerationEtag(control.generation);
      if (init.body !== undefined) headers["content-type"] = "application/json";
      const res = await control.leaseRequest(subPath, {
        operation: "secrets",
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return (await res.json()) as T;
    } catch (error) {
      throw mapRemoteSecretError(error, control.leaseId, control.generation);
    }
  };
  return {
    register(name, value, options) {
      assertSessionPrincipal(options.principalId, principalId);
      const body: RegisterLeaseSecretRequest = {
        name,
        value,
        allowedOrigins: [...options.allowedOrigins],
        ...(options.minLength !== undefined ? { minLength: options.minLength } : {}),
        ...(options.type !== undefined ? { type: options.type } : {}),
        ...(options.inject !== undefined ? { inject: options.inject } : {}),
        ...(options.allowDomFill !== undefined ? { allowDomFill: options.allowDomFill } : {}),
      };
      return call<Contracts.SecretHandle>("/secrets", { method: "POST", body, ifMatch: true });
    },
    async list() {
      const reply = await call<ListLeaseSecretsReply>("/secrets", { method: "GET" });
      return [...reply.secrets];
    },
    async delete(name) {
      if (!isValidSecretName(name)) {
        throw new SecretVaultError("invalid_secret", "name must be 1-64 chars of [A-Za-z0-9_.-]");
      }
      const reply = await call<DeleteLeaseSecretReply>(`/secrets/${encodeURIComponent(name)}`, {
        method: "DELETE",
        ifMatch: true,
      });
      return reply.deleted;
    },
  };
}

function mergeHandles(
  browserHandles: readonly Contracts.SecretHandle[],
  leaseHandles: readonly Contracts.SecretHandle[],
  principalId: string,
): Contracts.SecretHandle[] {
  const byName = new Map<string, Contracts.SecretHandle>();
  for (const h of browserHandles) {
    if (h.principalId === undefined || h.principalId === principalId) byName.set(h.name, h);
  }
  for (const h of leaseHandles) {
    if (h.principalId === undefined || h.principalId === principalId) byName.set(h.name, h);
  }
  return [...byName.values()];
}

export function createSessionSecretBackend(params: {
  readonly control: Contracts.BrowserControl;
  readonly lease: Contracts.ReadyLease;
  readonly localProvider: LocalLeaseProvider | null;
  readonly browserVault: SecretVault;
  readonly secretTripwireWired: boolean;
}): SessionSecretBackend {
  const { control, lease, localProvider, browserVault, secretTripwireWired } = params;
  if (control instanceof RemoteBrowserControl) {
    return createRemoteSecretBackend(control, lease.principalId);
  }
  const principalId = lease.principalId;
  const ensureGuards = () =>
    (control as { ensureSecretGuardsArmed?: () => Promise<void> }).ensureSecretGuardsArmed?.();
  const assertLocalMutate = (op: string): void => {
    if (control.role === "observer") {
      throw new ControlAuthError("observer_mutation_forbidden", lease.leaseId, `observer cannot ${op}`);
    }
    if (control.capability === "read") {
      throw new ControlAuthError("capability_exceeded", lease.leaseId, `read capability cannot ${op}`);
    }
  };
  return {
    async register(name, value, options) {
      assertLocalMutate("registerSecret");
      if (!secretTripwireWired) {
        throw new SecretVaultError(
          "tripwire_unavailable",
          "secret handles need the exfiltration tripwire: use the built-in local provider, or pass the provider's vault as createBrowser({ secretVault })",
        );
      }
      assertSessionPrincipal(options.principalId, principalId);
      const req: RegisterLeaseSecretRequest = {
        name,
        value,
        allowedOrigins: [...options.allowedOrigins],
        ...(options.minLength !== undefined ? { minLength: options.minLength } : {}),
        ...(options.type !== undefined ? { type: options.type } : {}),
        ...(options.inject !== undefined ? { inject: options.inject } : {}),
        ...(options.allowDomFill !== undefined ? { allowDomFill: options.allowDomFill } : {}),
      };
      if (!localProvider) {
        const existing = browserVault.list().find((h) => h.name === name);
        if (existing && existing.principalId !== principalId) {
          throw new SecretVaultError("invalid_secret", `${name} is owned by another scope`);
        }
      }
      const tx = localProvider
        ? localProvider.registerLeaseSecretWithRestore(lease.leaseId, lease.generation, req, principalId)
        : browserVault.registerWithRestore(name, value, { ...options, principalId });
      try {
        await ensureGuards();
        tx.commit();
      } catch (error) {
        tx.rollback();
        throw error;
      }
      return tx.handle;
    },
    async list() {
      const leaseHandles = localProvider
        ? localProvider.listLeaseSecrets(lease.leaseId, lease.generation)
        : [];
      return mergeHandles(browserVault.list(), leaseHandles, principalId);
    },
    async delete(name) {
      assertLocalMutate("deleteSecret");
      if (!isValidSecretName(name)) {
        throw new SecretVaultError("invalid_secret", "name must be 1-64 chars of [A-Za-z0-9_.-]");
      }
      if (localProvider) {
        const deleted = localProvider.deleteLeaseSecret(lease.leaseId, lease.generation, name);
        if (!deleted && browserVault.getHandle(name, principalId)) {
          throw new SecretVaultError(
            "invalid_secret",
            `${name} is registered on the browser vault; call browser.deleteSecret(${JSON.stringify(name)}) instead`,
          );
        }
        return deleted;
      }
      const existing = browserVault.list().find((h) => h.name === name);
      if (existing && existing.principalId !== principalId) {
        throw new SecretVaultError("invalid_secret", `${name} is owned by another scope`);
      }
      return existing ? browserVault.delete(name) : false;
    },
  };
}

export function fillSessionSecret(
  act: (step: Contracts.ActionStep, options?: Contracts.ActOptions) => Promise<Contracts.ActReceipt>,
  target: Contracts.ActionTarget,
  secretName: string,
  options: FillSecretOptions = {},
): Promise<Contracts.ActReceipt> {
  const { snapshotId, timeoutMs, mode, delayMs, ...actOptions } = options;
  const common = {
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  const step: Contracts.ActionStep =
    mode === "type"
      ? {
          op: "type",
          target,
          secret: secretName,
          ...(delayMs !== undefined ? { delayMs } : {}),
          ...common,
        }
      : { op: "fill", target, secret: secretName, ...common };
  return act(step, actOptions);
}

export async function fillSessionTotp(
  list: () => Promise<Contracts.SecretHandle[]>,
  act: (step: Contracts.ActionStep, options?: Contracts.ActOptions) => Promise<Contracts.ActReceipt>,
  target: Contracts.ActionTarget,
  secretName: string,
  options: FillSecretOptions = {},
): Promise<Contracts.ActReceipt> {
  const handles = await list();
  const handle = handles.find((h) => h.name === secretName);
  if (!handle) throw new SecretVaultError("unknown_secret", `no secret named ${secretName}`);
  if (handle.type !== "totp") {
    throw new SecretVaultError("invalid_secret", `${secretName} is not a TOTP secret`);
  }
  return fillSessionSecret(act, target, secretName, options);
}
