// SPDX-License-Identifier: Apache-2.0
import { appendFileSync } from "node:fs";
import type { CdpTransport } from "./cdp.ts";

/**
 * Test evidence only: with `BELLJAR_CDP_TRACE` set, every frame written to Chrome's pipe is appended there
 * (time, first 400 chars), so a refused write can be shown to have sent nothing.
 */
export function tracePipe(transport: CdpTransport): CdpTransport {
  const path = process.env.BELLJAR_CDP_TRACE?.trim();
  if (!path) return transport;
  return {
    ...transport,
    send(payload) {
      transport.send(payload);
      appendFileSync(path, `${Date.now()} ${payload.slice(0, 400)}\n`);
    },
  };
}
