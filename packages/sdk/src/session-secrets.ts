// SPDX-License-Identifier: Apache-2.0
// Secrets of one session: registering, listing and deleting them here or on a daemon, and filling by name.
import type * as Contracts from "@belljar/contracts";
import {
  ControlAuthError,
  type DeleteLeaseSecretReply,
  formatGenerationEtag,
  isValidSecretName,
  LeaseExpiredError,
  type ListLeaseSecretsReply,
  type RegisterLeaseSecretRequest,
  SecretVaultError,
  type SecretVaultErrorCode,
  StaleGenerationError,
} from "@belljar/contracts";
import type { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { RemoteBrowserControl, RemoteHttpError } from "./remote-control.ts";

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

const invalid = (detail: string) => new SecretVaultError("invalid_secret", detail);

const VAULT_CODES: readonly string[] = [
  "unknown_secret",
  "origin_not_allowed",
  "invalid_secret",
  "secret_limit_exceeded",
  "tripwire_unavailable",
] satisfies SecretVaultErrorCode[];

/** The daemon answers with codes; callers get the same error types as from a local session. */
function toSecretError(error: unknown, { leaseId, generation }: RemoteBrowserControl): unknown {
  if (!(error instanceof RemoteHttpError)) return error;
  const { code, reason } = error;
  if (code === "stale_generation") return new StaleGenerationError(leaseId, generation, -1);
  if (code === "lease_expired") return new LeaseExpiredError(leaseId, Date.now());
  if (code === "forbidden") return new ControlAuthError("capability_exceeded", leaseId, reason ?? code);
  if (reason && VAULT_CODES.includes(reason)) {
    return new SecretVaultError(reason as SecretVaultErrorCode, reason);
  }
  return error;
}

function remoteSecrets(control: RemoteBrowserControl): SessionSecretBackend {
  const call = async <T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> => {
    try {
      const res = await control.leaseRequest(`/secrets${path}`, {
        operation: "secrets",
        method,
        headers: {
          ...(method === "GET" ? {} : { "if-match": formatGenerationEtag(control.generation) }),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return (await res.json()) as T;
    } catch (error) {
      throw toSecretError(error, control);
    }
  };
  return {
    register(name, value, { principalId: _own, ...scope }) {
      const request: RegisterLeaseSecretRequest = { ...scope, name, value };
      return call("POST", "", request);
    },
    list: async () => [...(await call<ListLeaseSecretsReply>("GET", "")).secrets],
    delete: async (name) =>
      (await call<DeleteLeaseSecretReply>("DELETE", `/${encodeURIComponent(name)}`)).deleted,
  };
}

function localSecrets(
  control: Contracts.BrowserControl,
  lease: Contracts.ReadyLease,
  localProvider: LocalLeaseProvider | null,
  browserVault: SecretVault,
): SessionSecretBackend {
  const { leaseId, principalId } = lease;
  const assertMayChange = (): void => {
    if (control.role === "observer") {
      throw new ControlAuthError("observer_mutation_forbidden", leaseId, "observer cannot change secrets");
    }
    if (control.capability === "read") {
      throw new ControlAuthError("capability_exceeded", leaseId, "read capability cannot change secrets");
    }
  };
  const isVisible = (handle: Contracts.SecretHandle) =>
    handle.principalId === undefined || handle.principalId === principalId;
  /** The lease's own vault, or a caller-supplied one shared with other sessions. */
  const vault = () => localProvider?.leaseVault(leaseId, lease.generation) ?? browserVault;
  const assertNotShared = (name: string): void => {
    const existing = localProvider ? undefined : browserVault.list().find((handle) => handle.name === name);
    if (existing && existing.principalId !== principalId) throw invalid(`${name} is owned by another scope`);
  };
  return {
    async register(name, value, options) {
      assertMayChange();
      assertNotShared(name);
      const guards = control as { ensureSecretGuardsArmed?: () => Promise<void> };
      return vault().registerArmed(name, value, { ...options, principalId }, () =>
        guards.ensureSecretGuardsArmed?.(),
      );
    },
    list: async () => vault().list().filter(isVisible),
    async delete(name) {
      assertMayChange();
      assertNotShared(name);
      const deleted = vault().delete(name);
      if (!deleted && localProvider && browserVault.getHandle(name, principalId)) {
        const call = `browser.deleteSecret(${JSON.stringify(name)})`;
        throw invalid(`${name} is registered on the browser vault; call ${call} instead`);
      }
      return deleted;
    },
  };
}

export function createSessionSecretBackend(params: {
  readonly control: Contracts.BrowserControl;
  readonly lease: Contracts.ReadyLease;
  readonly localProvider: LocalLeaseProvider | null;
  readonly browserVault: SecretVault;
  readonly secretTripwireWired: boolean;
}): SessionSecretBackend {
  const { control, lease } = params;
  const isRemote = control instanceof RemoteBrowserControl;
  const backend = isRemote
    ? remoteSecrets(control)
    : localSecrets(control, lease, params.localProvider, params.browserVault);
  return {
    list: backend.list,
    async register(name, value, options) {
      if (!isRemote && !params.secretTripwireWired) {
        throw new SecretVaultError(
          "tripwire_unavailable",
          "secret handles need the exfiltration tripwire: use the built-in local provider, or pass the provider's vault as createBrowser({ secretVault })",
        );
      }
      if (options.principalId !== undefined && options.principalId.trim() !== lease.principalId) {
        throw invalid("session secrets belong to the session's principal and cannot target another one");
      }
      return backend.register(name, value, options);
    },
    async delete(name) {
      if (!isValidSecretName(name)) throw invalid("name must be 1-64 chars of [A-Za-z0-9_.-]");
      return backend.delete(name);
    },
  };
}

export function fillSessionSecret(
  act: (step: Contracts.ActionStep, options?: Contracts.ActOptions) => Promise<Contracts.ActReceipt>,
  target: Contracts.ActionTarget,
  secret: string,
  { snapshotId, timeoutMs, mode, delayMs, ...options }: FillSecretOptions = {},
): Promise<Contracts.ActReceipt> {
  const step = { target, secret, snapshotId, timeoutMs };
  return act(mode === "type" ? { op: "type", delayMs, ...step } : { op: "fill", ...step }, options);
}

export async function fillSessionTotp(
  list: () => Promise<Contracts.SecretHandle[]>,
  act: Parameters<typeof fillSessionSecret>[0],
  target: Contracts.ActionTarget,
  secret: string,
  options?: FillSecretOptions,
): Promise<Contracts.ActReceipt> {
  const handle = (await list()).find((entry) => entry.name === secret);
  if (!handle) throw new SecretVaultError("unknown_secret", `no secret named ${secret}`);
  if (handle.type !== "totp") throw invalid(`${secret} is not a TOTP secret`);
  return fillSessionSecret(act, target, secret, options);
}
