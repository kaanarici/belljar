// SPDX-License-Identifier: Apache-2.0
// Per-lease secret vault custody: register, list, and delete on a live lease; wiped when the lease ends.
import type * as Contracts from "@belljar/contracts";
import { SecretVaultError, StaleGenerationError } from "@belljar/contracts";
import { MAX_SECRETS_PER_LEASE, type RegisterLeaseSecretRequest } from "@belljar/contracts/secrets";
import {
  composeSecretVaults,
  type SecretRegistrationTx,
  type SecretVault,
  type SecretVaultLike,
} from "./egress.ts";
import type { ActiveLeaseRecord } from "./slot-binding.ts";

type Custody = { readonly leases: ReadonlyMap<string, ActiveLeaseRecord> };

/** The lease at `generation`, unexpired and `ready`/`leased`, or a typed refusal. */
export function liveLeaseRecord(custody: Custody, leaseId: string, generation: number): ActiveLeaseRecord {
  const record = custody.leases.get(leaseId);
  if (!record) throw new StaleGenerationError(leaseId, generation, -1);
  record.machine.assertGeneration(generation);
  record.machine.assertNotExpired();
  const state = record.machine.state;
  if (state !== "ready" && state !== "leased") throw new Error(`Lease ${leaseId} is in state ${state}`);
  return record;
}

function leaseVault(custody: Custody, leaseId: string, generation: number): SecretVault {
  const vault = liveLeaseRecord(custody, leaseId, generation).secretVault;
  if (!vault)
    throw new SecretVaultError("tripwire_unavailable", `lease ${leaseId} has no bound egress vault`);
  return vault;
}

/** The lease vault layered over the provider vault (lease wins on names, both guard egress). */
export function getLeaseSecretVault(
  custody: Custody,
  leaseId: string,
  providerVault?: SecretVault,
): SecretVaultLike | undefined {
  const lease = custody.leases.get(leaseId)?.secretVault;
  return lease && providerVault ? composeSecretVaults(providerVault, lease) : (lease ?? providerVault);
}

/** Registers (or replaces) a lease secret and returns a commit/rollback handle for async guard arming. */
export function registerLeaseSecretWithRestore(
  custody: Custody,
  leaseId: string,
  generation: number,
  request: RegisterLeaseSecretRequest,
  principalId?: string,
): SecretRegistrationTx {
  const vault = leaseVault(custody, leaseId, generation);
  const replacing = vault.list().some((handle) => handle.name === request.name);
  if (!replacing && vault.size >= MAX_SECRETS_PER_LEASE) {
    throw new SecretVaultError(
      "secret_limit_exceeded",
      `a lease holds at most ${MAX_SECRETS_PER_LEASE} secrets`,
    );
  }
  const { name, value, ...scope } = request;
  return vault.registerWithRestore(name, value, { ...scope, ...(principalId ? { principalId } : {}) });
}

/** Registers (or replaces) a lease secret, refusing a new name once the lease holds the maximum. */
export function registerLeaseSecret(
  custody: Custody,
  leaseId: string,
  generation: number,
  request: RegisterLeaseSecretRequest,
  principalId?: string,
): Contracts.SecretHandle {
  const tx = registerLeaseSecretWithRestore(custody, leaseId, generation, request, principalId);
  tx.commit();
  return tx.handle;
}

export function listLeaseSecrets(
  custody: Custody,
  leaseId: string,
  generation: number,
): Contracts.SecretHandle[] {
  return leaseVault(custody, leaseId, generation).list();
}

export function deleteLeaseSecret(
  custody: Custody,
  leaseId: string,
  generation: number,
  name: string,
): boolean {
  return leaseVault(custody, leaseId, generation).delete(name);
}

/** Disables further fill/inject/register while keeping redaction active until teardown archival finishes. */
export function sealLeaseSecrets(custody: Custody, leaseId: string): void {
  custody.leases.get(leaseId)?.secretVault?.sealForTeardown();
}

/** Wipes every lease secret (and zeroes TOTP keys); safe on an ended or unknown lease. */
export function clearLeaseSecrets(custody: Custody, leaseId: string): void {
  custody.leases.get(leaseId)?.secretVault?.clear();
}
