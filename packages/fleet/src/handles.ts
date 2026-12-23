// SPDX-License-Identifier: Apache-2.0
// What a router calls a session. The handle itself says which daemon has it and whose it is, sealed with a
// secret all replicas share, so any of them can find a session without asking the database.
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { WIRE_LIMITS } from "@belljar/contracts";

export interface Route {
  readonly nodeId: string;
  readonly bootId: string;
  readonly leaseId: string;
  readonly principalId: string;
}

export const MIN_ROUTE_SECRET_BYTES = 32;
/** A session's files can be fetched under its handle for this long after it ended. */
export const KEEP_MS = 24 * 60 * 60_000;

export class Handles {
  readonly #key: Buffer;
  constructor(secret: string) {
    if (Buffer.byteLength(secret) < MIN_ROUTE_SECRET_BYTES)
      throw new Error(`Route signing secret must be at least ${MIN_ROUTE_SECRET_BYTES} bytes`);
    this.#key = createHmac("sha256", secret).update("belljar route handle").digest();
  }

  /** The same session always gets the same handle. It can still be given more time, so its end is no part of it. */
  seal({ nodeId, bootId, leaseId, principalId }: Route, openedAtMs: number): string {
    const plain = JSON.stringify([nodeId, bootId, leaseId, principalId, openedAtMs]);
    const iv = createHmac("sha256", this.#key).update(plain).digest().subarray(0, 12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  }

  /** Undefined for anything this fleet did not make, and for sessions long gone. */
  open(handle: string): Route | undefined {
    try {
      const raw = Buffer.from(handle, "base64url");
      const cipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
      cipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]);
      const [nodeId, bootId, leaseId, principalId, openedAtMs] = JSON.parse(plain.toString());
      const isKept = Date.now() < openedAtMs + WIRE_LIMITS.MAX_REVIEWED_SESSION_MS + KEEP_MS;
      return isKept ? { nodeId, bootId, leaseId, principalId } : undefined;
    } catch {
      return undefined;
    }
  }
}
