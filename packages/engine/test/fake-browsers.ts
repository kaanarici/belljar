// SPDX-License-Identifier: Apache-2.0
// Browsers that do what a test tells them to, lent out by the real provider under real leases.
import { LeaseRefusedError } from "@belljar/contracts";
import { SecretVault } from "../src/egress.ts";
import type { Bound, BrowserLease, LeaseSpec, Machine } from "../src/lease.ts";
import { type Kind, LeaseProvider, type LeaseProviderOptions } from "../src/lease-provider.ts";
import { FakeChrome, fakeBroker } from "./fake-chrome.ts";

/** Awaited before each step, so a test can hold it up or make it fail. */
const steps = () => ({
  /** Before the browser is up. */
  ready: async () => {},
  /** Before it is cut off. */
  fence: async () => {},
  /** Before it is gone. */
  end: async () => {},
  close: async () => {},
  evaluate: async (_expression: string): Promise<unknown> => null,
  guards: async () => {},
});

/** A Chrome that has one empty page. */
export class FakeMachine implements Machine {
  readonly isolation = "process_single_use";
  isAlive = true;
  isGone = false;
  readonly up: Promise<void>;
  readonly rotateProxy: Machine["rotateProxy"];

  constructor(
    private readonly browsers: FakeBrowsers,
    readonly isWarm: boolean,
    private readonly onGone: () => void,
    turn: Promise<void>,
    readonly pid?: number,
  ) {
    this.rotateProxy = browsers.rotateProxy;
    this.up = turn.then(() => browsers.before.ready());
    this.up.catch(() => {});
  }

  async bind(): Promise<Bound> {
    const { before } = this.browsers;
    const chrome = new FakeChrome({
      "Fetch.enable": async () => {
        await before.guards();
        return {};
      },
    });
    chrome.page = (op, args) => {
      if (op) return {};
      const [, selector] = /^document\.querySelector\("(.+)"\)\?\.textContent/.exec(String(args)) ?? [];
      return selector ? `text of ${selector}` : before.evaluate(String(args));
    };
    const { cdp } = chrome;
    return { cdp, sessionId: "sess-A", broker: fakeBroker(), engineVersion: "1", engineDigest: "digest" };
  }
  cut = () => this.browsers.before.fence();
  async destroy(): Promise<undefined> {
    if (this.isGone) return;
    this.browsers.calls.end += 1;
    await this.browsers.before.end();
    this.isGone = true;
    this.onGone();
  }
}

export class FakeBrowsers extends LeaseProvider<Kind, FakeMachine> {
  readonly about = {
    engineDigest: "digest",
    isolation: "process_single_use",
    renderModes: ["headless-new"],
  } as const;
  readonly leases = new Map<string, BrowserLease<FakeMachine>>();
  slots = 8;
  /** What a full host tells callers to wait. */
  retryAfterMs = 2_000;
  readonly before = steps();
  readonly calls = { acquire: 0, start: 0, end: 0 };
  rotateProxy?: Machine["rotateProxy"];
  /** Whether secrets are safe with it. */
  isGuarded = true;

  constructor(options: Partial<LeaseProviderOptions> = {}) {
    super({ maxConcurrent: 1_000, warmPoolSize: 0, ...options });
  }
  get active(): number {
    return [...this.leases.values()].filter(({ retirement }) => !retirement).length;
  }

  override acquire(spec: LeaseSpec, requestId?: string): BrowserLease<FakeMachine> {
    this.calls.acquire += 1;
    if (this.active >= this.slots) throw new LeaseRefusedError("max_active_slots_reached", this.retryAfterMs);
    const lease = super.acquire(spec, requestId);
    this.leases.set(lease.leaseId, lease);
    return lease;
  }
  /** One kind for every language, as a browser cannot change its own. */
  protected kindOf = ({ renderProfile }: LeaseSpec): Kind => ({ key: renderProfile.locale });
  protected start = (_kind: Kind, isWarm: boolean, onGone: () => void, turn: Promise<void>) => {
    this.calls.start += 1;
    return new FakeMachine(this, isWarm, onGone, turn, this.calls.start);
  };
  warm = (count?: number, key = "en-US") => this.fill({ key }, count);
  protected override newVault = () => (this.isGuarded ? new SecretVault() : undefined);
  override async close(): Promise<void> {
    await this.before.close();
    await super.close();
  }
}
