// SPDX-License-Identifier: Apache-2.0
// A daemon whose browsers are made up, and a caller for its HTTP API.
import { randomUUID } from "node:crypto";
import { formatGenerationEtag } from "@belljar/contracts";
import { FakeBrowsers } from "../../engine/test/fake-browsers.ts";
import { type DaemonOptions, type DaemonServer, startDaemon } from "../src/index.ts";

export { FakeBrowsers };

export const KEY = "belljar_sk_tenant_a_0123456789";
export const OTHER_KEY = "belljar_sk_tenant_b_0123456789";

export interface Answer {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read whatever a route answers
  readonly body: any;
  readonly headers: Headers;
}
export interface Ask {
  readonly token?: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

export async function ask(
  url: string,
  method = "GET",
  { token = KEY, headers, body }: Ask = {},
): Promise<Answer> {
  const isRaw = typeof body === "string" || body instanceof Uint8Array;
  const reply = await fetch(url, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !isRaw ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: isRaw ? (body as string) : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await reply.text();
  const isJson = reply.headers.get("content-type")?.startsWith("application/json");
  return { status: reply.status, body: isJson ? JSON.parse(text) : text, headers: reply.headers };
}

/** What a refusal says: its status, code and reason. */
export const refusal = ({ status, body }: Answer) => [status, body.error?.code, body.error?.reason];

export class Daemon {
  readonly browsers = new FakeBrowsers();
  readonly server: DaemonServer & { ready: Promise<void> };
  constructor(options: Partial<DaemonOptions> = {}) {
    this.server = startDaemon({
      nodeId: "node-1",
      apiKeys: [
        { keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true },
        { keyId: "b", key: OTHER_KEY, principalId: "tenant-b" },
      ],
      capacityReaderKeys: ["capacity-key"],
      adminTokens: ["admin-token"],
      backend: this.browsers,
      ...options,
    });
  }
  ask = (path: string, method?: string, options?: Ask): Promise<Answer> =>
    ask(`http://127.0.0.1:${this.server.port}${path}`, method, options);

  create = (
    key: string = randomUUID(),
    body: object = {},
    { token = KEY, wait = 1_000 } = {},
  ): Promise<Answer> =>
    this.ask(`/v1/leases?waitMs=${wait}`, "POST", {
      token,
      headers: { "idempotency-key": key },
      body: { ttlMs: 30_000, ...body },
    });

  /** A session that is ready, with its tokens. */
  async open(body: object = {}, capability = "full") {
    const { body: created } = await this.create(undefined, body);
    const { handle: leaseId, status } = created;
    const at = `/v1/leases/${leaseId}`;
    const etag = { "if-match": formatGenerationEtag(status.generation) };
    const control = (request: object, token: string, headers = {}) =>
      this.ask(`${at}/control`, "POST", { token, headers: { ...etag, ...headers }, body: request });
    const attached = await control({ op: "attach", capability }, status.owner.token);
    const token: string = attached.body.grant.token;
    return {
      leaseId: leaseId as string,
      owner: status.owner.token as string,
      token,
      etag,
      control: (request: object, headers = {}, as = token) => control(request, as, headers),
      ask: (path: string, method?: string, options: Ask = {}) =>
        this.ask(`${at}${path}`, method, { token, ...options, headers: { ...etag, ...options.headers } }),
      op: (op: string, args: object = {}, headers = {}) =>
        this.ask(`${at}/ops`, "POST", { token, headers: { ...etag, ...headers }, body: { op, args } }),
      end: (query = "", as = KEY) => this.ask(`${at}${query}`, "DELETE", { token: as, headers: etag }),
      status: (query = "", as = KEY) => this.ask(`${at}${query}`, "GET", { token: as }),
    };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.server.close();
  }
}

export const until = async (what: () => unknown, ms = 3_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("it did not happen in time");
    await Bun.sleep(5);
  }
};
