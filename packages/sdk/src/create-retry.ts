// SPDX-License-Identifier: Apache-2.0
import { RemoteHttpError } from "./remote-control.ts";

const FIRST_PAUSE_MS = 250;
const MAX_PAUSE_MS = 2_000;

/**
 * Sends a create, and asks again while its outcome is unknown. `send` must repeat the same body under the
 * same idempotency key: the server then answers with the lease it already made. Giving up instead would
 * strand that browser until its lease ends.
 */
export async function settleCreate<T>(send: () => Promise<T>, withinMs = 30_000): Promise<T> {
  const giveUpAtMs = Date.now() + withinMs;
  let unknown: RemoteHttpError | undefined;
  for (let pauseMs = FIRST_PAUSE_MS; ; pauseMs = Math.min(pauseMs * 2, MAX_PAUSE_MS)) {
    try {
      return await send();
    } catch (error) {
      if (error instanceof RemoteHttpError && error.code === "placement_unknown") unknown = error;
      // Before that, any failure is an answer. After it, only the server's word ends the question.
      const answered = error instanceof RemoteHttpError && error.status < 500;
      if (!unknown || answered) throw error;
      if (Date.now() + pauseMs > giveUpAtMs) throw unknown;
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs * (0.5 + Math.random() / 2)));
  }
}
