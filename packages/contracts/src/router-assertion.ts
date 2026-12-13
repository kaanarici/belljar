// SPDX-License-Identifier: Apache-2.0
import { createHmac, timingSafeEqual } from "node:crypto";
import { isPlainObject } from "./http-types.ts";
import { VALID_CAPABILITIES } from "./lease-decoder.ts";
import type { ControlCapability, RetirementReceipt } from "./types.ts";

export function canonicalWireJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      items.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : canonicalWireJson(item),
      );
    }
    return `[${items.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => {
      const v = obj[k];
      return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
    })
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalWireJson(obj[k])}`).join(",")}}`;
}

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
const ROUTER_PRINCIPAL_VERSION = "p1";
const ROUTER_PRINCIPAL_TTL_MS = 60_000;
const ROUTER_PRINCIPAL_CLOCK_SKEW_MS = 30_000;

export interface RouterPrincipalAssertion {
  readonly principalId: string;
  readonly credentialId: string;
  readonly capabilityCeiling?: ControlCapability;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export function signRouterPrincipalAssertion(
  serviceToken: string,
  params: {
    principalId: string;
    credentialId: string;
    capabilityCeiling?: ControlCapability;
    nowMs?: number;
    ttlMs?: number;
  },
): string {
  const now = Math.floor(params.nowMs ?? Date.now());
  const ttl = Math.max(1_000, Math.min(300_000, Math.floor(params.ttlMs ?? ROUTER_PRINCIPAL_TTL_MS)));
  const payload = Buffer.from(
    JSON.stringify({
      p: params.principalId,
      k: params.credentialId,
      ...(params.capabilityCeiling ? { c: params.capabilityCeiling } : {}),
      iat: now,
      exp: now + ttl,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${ROUTER_PRINCIPAL_VERSION}.${payload}`;
  const sig = createHmac("sha256", serviceToken).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${sig}`;
}

export function verifyRouterPrincipalAssertion(
  serviceToken: string,
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): RouterPrincipalAssertion | null {
  if (!headerValue || headerValue.length > 2048) return null;
  const parts = headerValue.trim().split(".");
  if (parts.length !== 3) return null;
  const [version, encodedPayload, encodedSig] = parts;
  if (version !== ROUTER_PRINCIPAL_VERSION || !encodedPayload || !encodedSig) return null;

  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(encodedSig, "base64url");
  } catch {
    return null;
  }
  const expectedSig = createHmac("sha256", serviceToken)
    .update(`${version}.${encodedPayload}`, "utf8")
    .digest();
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    typeof parsed.p !== "string" ||
    parsed.p.length === 0 ||
    parsed.p.length > 256 ||
    typeof parsed.k !== "string" ||
    parsed.k.length === 0 ||
    parsed.k.length > 256 ||
    typeof parsed.iat !== "number" ||
    !Number.isFinite(parsed.iat) ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp)
  ) {
    return null;
  }
  if (parsed.c !== undefined && (typeof parsed.c !== "string" || !VALID_CAPABILITIES.has(parsed.c))) {
    return null;
  }
  if (parsed.exp < parsed.iat || nowMs > parsed.exp || parsed.iat > nowMs + ROUTER_PRINCIPAL_CLOCK_SKEW_MS) {
    return null;
  }
  return {
    principalId: parsed.p,
    credentialId: parsed.k,
    ...(parsed.c ? { capabilityCeiling: parsed.c as ControlCapability } : {}),
    issuedAtMs: parsed.iat,
    expiresAtMs: parsed.exp,
  };
}
