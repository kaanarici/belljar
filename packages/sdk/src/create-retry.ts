// SPDX-License-Identifier: Apache-2.0
import { RemoteHttpError } from "./remote-control.ts";

const FIRST_PAUSE_MS = 250;
const MAX_PAUSE_MS = 2_000;

/** Nothing came back, or only a server fault did. Every other error is the server's answer. */
function isUnanswered(error: unknown): boolean {
  if (error instanceof RemoteHttpError) return error.status >= 500;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    (typeof code === "string" && /^(?:E[A-Z]+|Connection[A-Z]\w+|FailedToOpenSocket)$/.test(code))
  );
}

/**
 * Sends a create, and asks again while its outcome is unknown. `send` must repeat the same body under the
 * same idempotency key: the server then answers with the lease it already made. Giving up instead would
 * strand that browser until its lease ends.
 */
export async function settleCreate<T>(
  send: (signal?: AbortSignal) => Promise<T>,
  withinMs = 30_000,
): Promise<T> {
  let unknown: RemoteHttpError | undefined;
  let giveUpAtMs = Number.POSITIVE_INFINITY;
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS)) {
    try {
      return await send(unknown && AbortSignal.timeout(Math.max(1, giveUpAtMs - Date.now())));
    } catch (error) {
      if (error instanceof RemoteHttpError && error.code === "placement_unknown") {
        if (!unknown) giveUpAtMs = Date.now() + withinMs;
        unknown = error;
      }
      // Until the server says it does not know, a failure is the caller's to handle, as before.
      if (!unknown || !isUnanswered(error)) throw error;
      if (Date.now() + pauseMs > giveUpAtMs) throw unknown;
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs * (0.5 + Math.random() / 2)));
  }
}
