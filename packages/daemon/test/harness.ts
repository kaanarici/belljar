// SPDX-License-Identifier: Apache-2.0
// A daemon whose browsers are made up, and a caller for its HTTP API.
import { randomUUID } from "node:crypto";
import {
  type BrowserControl,
  createEmptyResourceByteMap,
  formatGenerationEtag,
  type LeaseStatus,
  type RetirementReceipt,
} from "@belljar/contracts";
import { SecretVault } from "@belljar/engine";
import { type DaemonBackend, type DaemonOptions, type DaemonServer, startDaemon } from "../src/index.ts";

export const KEY = "belljar_sk_tenant_a_0123456789";
export const OTHER_KEY = "belljar_sk_tenant_b_0123456789";

interface FakeLease {
  readonly principalId: string;
  readonly deadlineMs: number;
  state: LeaseStatus["state"];
  retirement?: RetirementReceipt;
}

/** Browsers that do what a test tells them to. */
export class FakeBrowsers {
  readonly leases = new Map<string, FakeLease>();
  slots = 8;
  /** What a full host tells callers to wait. */
  retryAfterMs = 2_000;
  /** Awaited before each step, so a test can hold it up or make it fail. */
  readonly before = {
    acquire: async () => {},
    ready: async () => {},
    fence: async () => {},
    end: async () => {},
    close: async () => {},
    evaluate: async (_expression: string): Promise<unknown> => null,
    guards: async () => {},
  };
  readonly calls = { acquire: 0, end: 0 };
  readonly vaults = new Map<string, SecretVault>();

  get active(): number {
    return [...this.leases.values()].filter(({ state }) => state !== "reaped").length;
  }

  readonly backend: DaemonBackend = {
    provider: {
      acquire: async (spec, requestId, deadlineMs) => {
        this.calls.acquire += 1;
        await this.before.acquire();
        if (this.active >= this.slots)
          return {
            ok: false,
            outcome: "capacity_refused",
            requestId,
            reason: "max_active_slots_reached",
            retryAfterMs: this.retryAfterMs,
          };
        const leaseId = randomUUID();
        const { principalId } = spec;
        this.leases.set(leaseId, { principalId, deadlineMs, state: "pending" });
        this.vaults.set(leaseId, new SecretVault());
        const acquiredAtMs = Date.now();
        return {
          ok: true,
          leaseId,
          requestId,
          principalId,
          generation: 1,
          state: "pending",
          acquiredAtMs,
          deadlineMs,
        };
      },
      ready: async (pending) => {
        await this.before.ready();
        const { leaseId, principalId, deadlineMs } = pending;
        this.#set(leaseId, "ready");
        const now = Date.now();
        const shared = { leaseId, principalId, generation: 2 };
        return {
          lease: { ...pending, generation: 2, state: "ready", readyAtMs: now, controlTokenHash: "hash" },
          receipt: {
            leaseId,
            generation: 2,
            bootMode: "warm_pool",
            isolationClass: "process_single_use",
            engineVersion: "1",
            engineDigest: "digest",
            reboundAtMs: now,
            phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
          },
          controlToken: {
            ...shared,
            tokenId: "t",
            role: "owner",
            capability: "full",
            token: "t",
            tokenHash: "hash",
            issuedAtMs: now,
            expiresAtMs: deadlineMs,
          },
        };
      },
      openControl: async (lease, capability) => this.#control(lease.leaseId, capability),
      revokeLease: async (leaseId) => {
        await this.before.fence();
        this.#set(leaseId, "revoked");
      },
      end: async (leaseId, generation, reason) => {
        this.calls.end += 1;
        const known = this.leases.get(leaseId)?.retirement;
        if (known) return { ...known, idempotentReplay: true };
        await this.before.end();
        return this.finish(leaseId, reason, generation);
      },
    },
    status: (leaseId) => {
      const lease = this.leases.get(leaseId);
      return lease && { leaseId, generation: lease.state === "pending" ? 1 : 2, ...lease };
    },
    capacity: () => ({
      nodeId: "fake",
      bootId: "fake",
      sampledAtMs: Date.now(),
      state: "accepting",
      engineDigest: "digest",
      isolation: "process_single_use",
      renderModes: ["headless-new"],
      warmSlots: 0,
      activeSlots: this.active,
      maxActiveSlots: this.slots,
      freeMemoryMiB: 1,
      freeCores: 1,
      coldCost: { memoryMiB: 1, cores: 1 },
      warmPromotionCost: { memoryMiB: 1, cores: 1 },
    }),
    stopRefill: () => {},
    getLeaseSecretVault: (leaseId) => this.vaults.get(leaseId),
    close: () => this.before.close(),
  };

  #set(leaseId: string, state: LeaseStatus["state"]): void {
    const lease = this.leases.get(leaseId);
    if (lease && lease.state !== "reaped") lease.state = state;
  }

  /** The browser is gone, because it was told to or on its own. */
  finish(leaseId: string, reason: RetirementReceipt["reason"], generation = 2): RetirementReceipt {
    const lease = this.leases.get(leaseId);
    if (!lease) throw new Error("no such lease");
    const now = Date.now();
    const times = { revokedAtMs: now, reapedAtMs: now, idempotentReplay: false };
    lease.state = "reaped";
    lease.retirement = { ok: true, leaseId, generation, reason, outcome: "ok", ...times };
    return lease.retirement;
  }

  #control(leaseId: string, capability: BrowserControl["capability"]): BrowserControl {
    const bytesByResourceType = createEmptyResourceByteMap;
    const { principalId = "" } = this.leases.get(leaseId) ?? {};
    const shared = { leaseId, generation: 2, principalId };
    const guards = { ensureSecretGuardsArmed: () => this.before.guards() };
    return {
      ...guards,
      ...shared,
      capability,
      role: "owner",
      navigate: () => Promise.reject(new Error("no pages here")),
      evaluateIsolated: async <T>(expression: string) => (await this.before.evaluate(expression)) as T,
      waitForSelector: async () => true,
      queryText: async (selector) => `text of ${selector}`,
      screenshot: async () => new Uint8Array([1]),
      networkReceipts: () => [],
      bytesByResourceType,
      flightTrace: () => ({
        ...shared,
        startedAtMs: 0,
        actions: [],
        network: [],
        bytesByResourceType: bytesByResourceType(),
        terminalOutcome: "ok",
      }),
      close: async () => {},
    };
  }
}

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
      backend: this.browsers.backend,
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
