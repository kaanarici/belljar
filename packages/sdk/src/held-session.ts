// SPDX-License-Identifier: Apache-2.0
// A session on a server is ours from before it is asked for until the server says it is gone. What was sent and
// not answered is not a failure: it is asked again until somebody knows. Python and Go do the same.
import type * as Contracts from "@belljar/contracts";
import {
  BelljarError,
  HTTP_V1_ROUTES,
  isLoopbackHost,
  isRefused,
  isUnsent,
  LeaseExpiredError,
  StaleGenerationError,
} from "@belljar/contracts";
import { ServerUnreachableError } from "./errors.ts";
import { type LeaseRef, RemoteHttpError, type RemoteServer } from "./remote-http.ts";

const FIRST_PAUSE_MS = 250;
const MAX_PAUSE_MS = 2_000;
/** Longer than a router waits for its daemon. */
const ATTEMPT_MS = 12_000;
const WITHIN_MS = 30_000;

/** The server says that there is no such session any more. */
export const isGone = (error: unknown): boolean =>
  error instanceof LeaseExpiredError ||
  (error instanceof RemoteHttpError && ["not_found", "lease_lost"].includes(error.code));

/** The time is up, and nobody knows. `cause` is why. */
class Unanswered extends Error {}

/** Whether `error` settles nothing. A gateway's 502 and 504 say that it asked and was not answered. */
function isUnclear(error: unknown, isAskedAgain: boolean): boolean {
  if (error instanceof RemoteHttpError)
    return (
      ["placement_unknown", "owner_unreachable"].includes(error.code) ||
      (isAskedAgain ? error.status >= 500 : [502, 504].includes(error.status))
    );
  return !(error instanceof BelljarError) && (isAskedAgain || !isUnsent(error));
}

/** `send` must be safe to repeat: the same body under the same key, or the end of the same session. */
export async function untilAnswered<T>(
  send: (signal: AbortSignal) => Promise<T>,
  withinMs = WITHIN_MS,
): Promise<T> {
  const giveUpAtMs = Date.now() + withinMs;
  let cause: unknown;
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS)) {
    try {
      return await send(AbortSignal.timeout(Math.max(1, Math.min(ATTEMPT_MS, giveUpAtMs - Date.now()))));
    } catch (error) {
      if (!isUnclear(error, cause !== undefined)) throw error;
      // The server's own word for it says more than a silence.
      if (!(cause instanceof RemoteHttpError)) cause = error;
      if (Date.now() + pauseMs > giveUpAtMs) throw new Unanswered("not answered in time", { cause });
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs * (0.5 + Math.random() / 2)));
  }
}

/** What a client has to end before it is done. */
export interface Held {
  /** Undefined while nobody knows it. */
  readonly lease?: { readonly leaseId: string };
  close(reason: Contracts.RetirementReason): Promise<unknown>;
}

export class HeldSession implements Held {
  #at?: LeaseRef & { readonly handle: string };
  #endsWithServer = false;
  #asking?: Promise<Contracts.CreateReply>;
  #ending?: Promise<Contracts.RetirementReceipt>;

  /** `by` holds it until it is gone. */
  constructor(
    private readonly server: RemoteServer,
    private readonly by: Set<Held>,
    private readonly ask: (signal: AbortSignal) => Promise<Contracts.CreateReply>,
  ) {
    by.add(this);
  }
  /** One that somebody else asked for. */
  static at(server: RemoteServer, handle: string, lease: LeaseRef): HeldSession {
    const held = new HeldSession(server, new Set(), () => Promise.reject(new Error("already there")));
    held.#at = { handle, ...lease };
    return held;
  }

  get lease(): LeaseRef | undefined {
    return this.#at;
  }

  /** Has it made, or fails. Unless the server said no, there may be one all the same, and this still holds it. */
  open(): Promise<Contracts.CreateReply> {
    this.#asking ??= untilAnswered(this.ask).then(
      (reply) => {
        const { leaseId, generation } = reply.status;
        this.#at = { handle: reply.handle, leaseId, generation };
        this.#endsWithServer = reply.endsWithServer ?? false;
        return reply;
      },
      (error: unknown) => {
        this.#asking = undefined;
        if (error instanceof Unanswered) throw error.cause;
        this.by.delete(this);
        throw isUnsent(error) ? new ServerUnreachableError(this.server.origin, error) : error;
      },
    );
    return this.#asking;
  }

  /** Whether `error` means that its server is gone, and its browser too. One elsewhere may be out of reach. */
  isLostWith(error: unknown): boolean {
    const { hostname } = new URL(this.server.origin);
    return this.#endsWithServer && isRefused(error) && isLoopbackHost(hostname);
  }

  /** Resolves once the server has it back, or is gone with it. Fails when it is gone already, and when nobody can say. */
  close(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    this.#ending ??= this.#close(reason).then(
      (receipt) => {
        this.by.delete(this);
        return receipt;
      },
      (error: unknown) => {
        if (this.isLostWith(error)) {
          this.by.delete(this);
          return this.#lost();
        }
        this.#ending = undefined;
        if (isGone(error)) this.by.delete(this);
        throw error instanceof Unanswered ? error.cause : error;
      },
    );
    return this.#ending;
  }

  #lost(): Contracts.RetirementReceipt {
    const { leaseId = "", generation = 0 } = this.#at ?? {};
    const [revokedAtMs, reapedAtMs] = [Date.now(), Date.now()];
    const how = { reason: "engine_crash", outcome: "lease_expired", idempotentReplay: false } as const;
    return { leaseId, generation, ...how, revokedAtMs, reapedAtMs };
  }
  async #close(reason: Contracts.RetirementReason): Promise<Contracts.RetirementReceipt> {
    // Only its key can say which one it is.
    if (!this.#at) await this.open();
    return untilAnswered(async (signal) => {
      try {
        return await this.#end(reason, signal);
      } catch (error) {
        if (!(error instanceof StaleGenerationError) || !this.#at) throw error;
        // Its browser came up after we last looked.
        const path = HTTP_V1_ROUTES.lease(this.#at.handle);
        const { generation } = await this.server.json<Contracts.LeaseStatus>(path, { signal });
        this.#at = { ...this.#at, generation };
        return this.#end(reason, signal);
      }
    });
  }
  #end(reason: Contracts.RetirementReason, signal: AbortSignal): Promise<Contracts.RetirementReceipt> {
    const { handle = "", leaseId = "", generation = 0 } = this.#at ?? {};
    const path = `${HTTP_V1_ROUTES.lease(handle)}?reason=${reason}`;
    return this.server.json(path, { method: "DELETE", lease: { leaseId, generation }, signal });
  }
}
