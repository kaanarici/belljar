// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export type TokenScope = "control" | "observer" | "live_view" | "handoff";

const SCOPE_PREFIX: Record<TokenScope, string> = {
  control: "pbct_",
  observer: "pbct_",
  live_view: "pblv_",
  handoff: "pbho_",
};

export function hashScopedToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function safeTokenHashEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function generateScopedTokenSecret(scope: TokenScope): {
  readonly scope: TokenScope;
  readonly token: string;
  readonly tokenHash: string;
} {
  const token = `${SCOPE_PREFIX[scope]}${randomBytes(32).toString("base64url")}`;
  return {
    scope,
    token,
    tokenHash: hashScopedToken(token),
  };
}
