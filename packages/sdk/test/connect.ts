// SPDX-License-Identifier: Apache-2.0
import { type Daemon, KEY } from "../../daemon/test/harness.ts";
import { type BelljarBrowser, createBrowser } from "../src/index.ts";

interface Asked {
  readonly route: string;
  readonly key: string | null;
  readonly body: string;
}
export type Between = (asked: Asked, send: () => Promise<Response>) => Response | Promise<Response>;

/** A browser client of the daemon. `between` sees every request and may answer for the daemon. */
export function connect(
  daemon: Daemon,
  between: Between = (_, send) => send(),
): { browser: BelljarBrowser; asked: Asked[] } {
  const asked: Asked[] = [];
  const browser = createBrowser({
    endpoint: `http://127.0.0.1:${daemon.server.port}`,
    apiKey: KEY,
    fetch: (async (url: string, init: RequestInit) => {
      const { pathname } = new URL(url);
      const one = {
        route: `${init.method} ${pathname.replace(/leases\/[^/]+/, "leases/:id")}`,
        key: new Headers(init.headers).get("idempotency-key"),
        body: typeof init.body === "string" ? init.body : "",
      };
      asked.push(one);
      return between(one, () => fetch(url, init));
    }) as unknown as typeof fetch,
  });
  return { browser, asked };
}
export const refuse = (status: number, code: string, reason?: string, headers = {}) =>
  Response.json({ error: { code, reason } }, { status, headers });
