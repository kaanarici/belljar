// SPDX-License-Identifier: Apache-2.0
import { createHmac } from "node:crypto";
import { constantTimeEqualUtf8 } from "./http-security.ts";
import { isPlainObject } from "./shape.ts";
import type { ControlCapability, RetirementReceipt } from "./types.ts";

/** JSON with sorted keys, so equal values always hash and sign the same. */
export const canonicalWireJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry) =>
    isPlainObject(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );

export function sanitizeRetirementReceipt(receipt: RetirementReceipt): RetirementReceipt {
  return {
    ...(receipt.ok ? { ok: true } : {}),
    ...(receipt.reaping !== undefined ? { reaping: receipt.reaping } : {}),
    leaseId: receipt.leaseId,
    generation: receipt.generation,
    reason: receipt.reason,
    outcome: receipt.outcome,
    revokedAtMs: receipt.revokedAtMs,
    reapedAtMs: receipt.reapedAtMs,
    idempotentReplay: receipt.idempotentReplay,
  };
}

export const ROUTER_PRINCIPAL_HEADER = "x-belljar-principal";
const CLOCK_SKEW_MS = 30_000;

export interface RouterPrincipalAssertion {
  readonly principalId: string;
  readonly credentialId: string;
  readonly capabilityCeiling?: ControlCapability;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

const signAssertion = (serviceToken: string, payload: string) =>
  createHmac("sha256", serviceToken).update(`p1.${payload}`).digest("base64url");

/** Who the router authenticated, signed for one daemon with their shared service token. */
export function signRouterPrincipalAssertion(
  serviceToken: string,
  {
    nowMs = Date.now(),
    ttlMs = 60_000,
    ...principal
  }: Pick<RouterPrincipalAssertion, "principalId" | "credentialId" | "capabilityCeiling"> & {
    nowMs?: number;
    ttlMs?: number;
  },
): string {
  const assertion: RouterPrincipalAssertion = { ...principal, issuedAtMs: nowMs, expiresAtMs: nowMs + ttlMs };
  const payload = Buffer.from(JSON.stringify(assertion)).toString("base64url");
  return `p1.${payload}.${signAssertion(serviceToken, payload)}`;
}

export function verifyRouterPrincipalAssertion(
  serviceToken: string,
  header: string | null | undefined,
  nowMs = Date.now(),
): RouterPrincipalAssertion | null {
  const [version, payload = "", signature = "", ...rest] = (header ?? "").trim().split(".");
  if (
    version !== "p1" ||
    rest.length ||
    !constantTimeEqualUtf8(signature, signAssertion(serviceToken, payload))
  )
    return null;
  const assertion: RouterPrincipalAssertion = JSON.parse(Buffer.from(payload, "base64url").toString());
  return nowMs <= assertion.expiresAtMs && assertion.issuedAtMs <= nowMs + CLOCK_SKEW_MS ? assertion : null;
}
