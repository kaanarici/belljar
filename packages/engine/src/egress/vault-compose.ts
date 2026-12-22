// SPDX-License-Identifier: Apache-2.0
// One vault view over the provider vault and a lease vault: the lease wins on names, both guard egress.
import type * as Contracts from "@belljar/contracts";
import type { BlindInjectionEntry } from "./blind-injection.ts";
import type { BodyScanner, OutboundRequest } from "./secret-tripwire.ts";

const EMPTY = Buffer.alloc(0);

/** Everything the broker, the control, and the runtime call on a vault. `SecretVault` satisfies it. */
export interface SecretVaultLike extends Contracts.SecretResolver {
  readonly size: number;
  onRegister(listener: () => void): () => void;
  resolveForOrigin(name: string, currentOrigin: string, principalId?: string): string;
  getHandle(name: string, principalId?: string): Contracts.SecretHandle | undefined;
  resolveBlindInjections(url: string, method: string, principalId?: string): BlindInjectionEntry[];
  inspectOutbound(request: OutboundRequest): Contracts.ExfilAttemptEvent | null;
  inspectInTurns(request: OutboundRequest): Promise<Contracts.ExfilAttemptEvent | null>;
  unscannableBody(url: string): Contracts.ExfilAttemptEvent | null;
  guards(url: string): boolean;
  hiddenCopy(url: string, headers: Readonly<Record<string, string>>): Contracts.ExfilAttemptEvent | null;
  showsPart(name: string, value: string): boolean;
  bodyScanner(url: string): BodyScanner | null;
  allowsWebSocket(url: string): boolean;
  sharedOrigins(): string[];
  redact(text: string): string;
  list(): Contracts.SecretHandle[];
}

/**
 * Runs two scanners over the same stream and forwards only bytes both have released, so neither vault's
 * held-back prefix can leak through the other.
 */
function composeScanners(a: BodyScanner, b: BodyScanner): BodyScanner {
  let pending: Buffer = EMPTY;
  let releasedA = 0;
  let releasedB = 0;
  let forwarded = 0;
  return {
    push(chunk) {
      const ra = a.push(chunk);
      if (ra.exfil) return { forward: EMPTY, exfil: ra.exfil };
      const rb = b.push(chunk);
      if (rb.exfil) return { forward: EMPTY, exfil: rb.exfil };
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      releasedA += ra.forward.length;
      releasedB += rb.forward.length;
      const n = Math.min(releasedA, releasedB) - forwarded;
      const forward = pending.subarray(0, n);
      pending = Buffer.from(pending.subarray(n));
      forwarded += n;
      return { forward, exfil: null };
    },
    end() {
      a.end();
      b.end();
      const rest = pending;
      pending = EMPTY;
      return rest;
    },
  };
}

function mergeByName<T>(primary: readonly T[], secondary: readonly T[], nameOf: (item: T) => string): T[] {
  const names = new Set(secondary.map(nameOf));
  return [...primary.filter((item) => !names.has(nameOf(item))), ...secondary];
}

/** `secondary` (the lease vault) wins on name lookups; exfil scanning, redaction, and sockets enforce both. */
export function composeSecretVaults(primary: SecretVaultLike, secondary: SecretVaultLike): SecretVaultLike {
  const owner = (name: string, principalId?: string): SecretVaultLike =>
    secondary.getHandle(name, principalId) ? secondary : primary;
  const redact = (text: string) => primary.redact(secondary.redact(text));
  /** Each vault redacts only its own secrets from the events it makes. */
  const clean = (event: Contracts.ExfilAttemptEvent | null) =>
    event && { ...event, url: redact(event.url), targetOrigin: redact(event.targetOrigin) };
  return {
    get size() {
      return primary.size + secondary.size;
    },
    onRegister(listener) {
      const offs = [primary.onRegister(listener), secondary.onRegister(listener)];
      return () => {
        for (const off of offs.splice(0)) off();
      };
    },
    resolveForOrigin: (name, origin, principalId) =>
      owner(name, principalId).resolveForOrigin(name, origin, principalId),
    getHandle: (name, principalId) =>
      secondary.getHandle(name, principalId) ?? primary.getHandle(name, principalId),
    resolveBlindInjections: (url, method, principalId) => [
      ...primary
        .resolveBlindInjections(url, method, principalId)
        .filter((entry) => !secondary.getHandle(entry.secretName, principalId)),
      ...secondary.resolveBlindInjections(url, method, principalId),
    ],
    inspectOutbound: (request) =>
      clean(secondary.inspectOutbound(request) ?? primary.inspectOutbound(request)),
    inspectInTurns: async (request) =>
      clean((await secondary.inspectInTurns(request)) ?? (await primary.inspectInTurns(request))),
    unscannableBody: (url) => clean(secondary.unscannableBody(url) ?? primary.unscannableBody(url)),
    guards: (url) => secondary.guards(url) || primary.guards(url),
    hiddenCopy: (url, headers) =>
      clean(secondary.hiddenCopy(url, headers) ?? primary.hiddenCopy(url, headers)),
    showsPart: (name, value) => secondary.showsPart(name, value) || primary.showsPart(name, value),
    bodyScanner(url) {
      const a = primary.bodyScanner(url);
      const b = secondary.bodyScanner(url);
      const scanner = a && b ? composeScanners(a, b) : (a ?? b);
      return (
        scanner && {
          push(chunk) {
            const { forward, exfil } = scanner.push(chunk);
            return { forward, exfil: clean(exfil) };
          },
          end: () => scanner.end(),
        }
      );
    },
    allowsWebSocket: (url) => primary.allowsWebSocket(url) && secondary.allowsWebSocket(url),
    sharedOrigins() {
      if (primary.size === 0) return secondary.sharedOrigins();
      if (secondary.size === 0) return primary.sharedOrigins();
      const lease = new Set(secondary.sharedOrigins());
      return primary.sharedOrigins().filter((origin) => lease.has(origin));
    },
    redact,
    list: () => mergeByName(primary.list(), secondary.list(), (h) => h.name),
  };
}

/** Header values with every vault secret variant redacted; the same object when the vault is empty. */
export function scrubHeaderValues(
  headers: Record<string, string>,
  vault: Contracts.SecretResolver | undefined,
): Record<string, string> {
  if (!vault || vault.size === 0) return headers;
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, vault.redact(v)]));
}
