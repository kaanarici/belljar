// SPDX-License-Identifier: Apache-2.0
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const MIN_ROUTE_SECRET_BYTES = 32;

export interface RouteHandlePayload {
  readonly kid: string;
  readonly keyFingerprint: string;
  readonly nodeId: string;
  readonly bootId: string;
  readonly leaseId: string;
  readonly exp: number;
}

export interface RouteTokenKeyring {
  readonly activeKid: string;
  readonly keys: Readonly<Record<string, string>>;
}

const ROUTE_TOKEN_VERSION = "v1";

export function routeKeyFingerprint(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12);
}

export function createRouteKeyring(secret: string, kid?: string): RouteTokenKeyring {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < MIN_ROUTE_SECRET_BYTES) {
    throw new Error(
      `Route signing secret must be at least ${MIN_ROUTE_SECRET_BYTES} bytes (received ${typeof secret === "string" ? Buffer.byteLength(secret, "utf8") : 0})`,
    );
  }
  const resolvedKid = kid?.trim() || `k_${routeKeyFingerprint(secret)}`;
  return {
    activeKid: resolvedKid,
    keys: { [resolvedKid]: secret },
  };
}

export function validateRouteKeyring(keyring: RouteTokenKeyring): void {
  if (!keyring || typeof keyring.activeKid !== "string" || keyring.activeKid.trim().length === 0) {
    throw new Error("RouteTokenKeyring requires a non-empty activeKid");
  }
  if (!keyring.keys || typeof keyring.keys !== "object") {
    throw new Error("RouteTokenKeyring requires a keys map");
  }
  const activeSecret = keyring.keys[keyring.activeKid];
  if (typeof activeSecret !== "string" || Buffer.byteLength(activeSecret, "utf8") < MIN_ROUTE_SECRET_BYTES) {
    throw new Error(
      `Active route signing key "${keyring.activeKid}" must be at least ${MIN_ROUTE_SECRET_BYTES} bytes`,
    );
  }
  for (const [kid, secret] of Object.entries(keyring.keys)) {
    if (
      !kid ||
      kid.includes(".") ||
      typeof secret !== "string" ||
      Buffer.byteLength(secret, "utf8") < MIN_ROUTE_SECRET_BYTES
    ) {
      throw new Error(
        `Invalid route signing key entry "${kid}": key must be at least ${MIN_ROUTE_SECRET_BYTES} bytes and kid must not contain "."`,
      );
    }
  }
}

export function activeRouteKeyId(keyring: RouteTokenKeyring): string {
  const secret = keyring.keys[keyring.activeKid];
  if (!secret) {
    throw new Error(`Missing active route signing key for kid "${keyring.activeKid}"`);
  }
  return `${keyring.activeKid}:${routeKeyFingerprint(secret)}`;
}

function signPart(secret: string, signingInput: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

export function signRouteHandle(
  keyring: RouteTokenKeyring,
  payload: Omit<RouteHandlePayload, "kid" | "keyFingerprint">,
): string {
  const secret = keyring.keys[keyring.activeKid];
  if (!secret || Buffer.byteLength(secret, "utf8") < MIN_ROUTE_SECRET_BYTES) {
    throw new Error(
      `Invalid route signing key for kid "${keyring.activeKid}" (must be at least ${MIN_ROUTE_SECRET_BYTES} bytes)`,
    );
  }
  const keyFingerprint = routeKeyFingerprint(secret);
  const encodedPayload = Buffer.from(
    JSON.stringify({
      f: keyFingerprint,
      n: payload.nodeId,
      b: payload.bootId,
      l: payload.leaseId,
      e: Math.floor(payload.exp),
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${ROUTE_TOKEN_VERSION}.${keyring.activeKid}.${encodedPayload}`;
  const sig = signPart(secret, signingInput).toString("base64url");
  return `${signingInput}.${sig}`;
}

export function verifyRouteHandle(
  keyring: RouteTokenKeyring,
  handle: string,
  nowMs = Date.now(),
): RouteHandlePayload | null {
  if (!handle || handle.length > 1024) return null;
  const parts = handle.split(".");
  if (parts.length !== 4) return null;
  const [version, kid, encodedPayload, encodedSig] = parts;
  if (version !== ROUTE_TOKEN_VERSION || !kid || !encodedPayload || !encodedSig) {
    return null;
  }
  const directSecret = keyring.keys[kid];
  if (typeof directSecret !== "string" || Buffer.byteLength(directSecret, "utf8") < MIN_ROUTE_SECRET_BYTES) {
    return null;
  }

  const signingInput = `${version}.${kid}.${encodedPayload}`;
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(encodedSig, "base64url");
  } catch {
    return null;
  }

  const expectedSig = signPart(directSecret, signingInput);
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const expectedFingerprint = routeKeyFingerprint(directSecret);
  if (obj.f !== undefined && (typeof obj.f !== "string" || obj.f !== expectedFingerprint)) {
    return null;
  }
  if (
    typeof obj.n !== "string" ||
    obj.n.length === 0 ||
    typeof obj.b !== "string" ||
    obj.b.length === 0 ||
    typeof obj.l !== "string" ||
    obj.l.length === 0 ||
    typeof obj.e !== "number" ||
    !Number.isFinite(obj.e)
  ) {
    return null;
  }
  if (nowMs > obj.e) return null;

  return {
    kid,
    keyFingerprint: typeof obj.f === "string" ? obj.f : expectedFingerprint,
    nodeId: obj.n,
    bootId: obj.b,
    leaseId: obj.l,
    exp: obj.e,
  };
}
