// SPDX-License-Identifier: Apache-2.0
// The daemons behind a router: which ones answer, and which has the most room as far as is known.
import { type CapacityV1, HTTP_V1_ROUTES, ignored, type LeaseEnd } from "@belljar/contracts";

const log = ignored("nodes");

export interface NodeConfig {
  readonly nodeId: string;
  readonly origin: string;
}

const POLL_MS = 2_000;
const ANSWER_MS = 1_500;
/** What a daemon said counts for this long. */
const FRESH_MS = 3 * POLL_MS;

export class Node {
  readonly nodeId: string;
  readonly origin: string;
  /** What it last said, until it stops answering. */
  capacity?: CapacityV1;
  #seenAtMs = 0;
  /** Creates sent to it, and how many of those it had been sent when it was asked how full it is. */
  sent = 0;
  #counted = 0;
  /** Looks at it may overlap: one that began before the last one that ended says nothing new. */
  #looks = 0;
  #lastLook = 0;

  constructor(
    { nodeId, origin }: NodeConfig,
    private readonly options: { capacityKey?: string; fetch: typeof fetch },
  ) {
    this.nodeId = nodeId;
    this.origin = new URL(origin).origin;
  }

  /** Has answered lately. One missed answer is not an outage. */
  get isReachable(): boolean {
    return Date.now() - this.#seenAtMs < FRESH_MS;
  }
  get isOpen(): boolean {
    return this.capacity?.state === "accepting" && this.isReachable;
  }
  get room(): number {
    const { maxActiveSlots = 0, activeSlots = 0 } = this.capacity ?? {};
    return maxActiveSlots - activeSlots - (this.sent - this.#counted);
  }

  async #ask<T>(path: string, json?: object): Promise<T> {
    const { capacityKey = "", fetch } = this.options;
    const reply = await fetch(`${this.origin}${path}`, {
      ...(json && { method: "POST", body: JSON.stringify(json) }),
      headers: { authorization: `Bearer ${capacityKey}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
    return (await reply.json()) as T;
  }

  async poll(): Promise<void> {
    this.#looks += 1;
    const [look, sent] = [this.#looks, this.sent];
    const capacity = await this.#ask<CapacityV1>(HTTP_V1_ROUTES.capacity).catch(log);
    if (look < this.#lastLook) return;
    this.#lastLook = look;
    this.capacity = capacity;
    if (!capacity) return;
    this.#seenAtMs = Date.now();
    this.#counted = sent;
  }

  /** Which of these sessions are over, in the words of the daemon that ran them. */
  async ends(leaseIds: readonly string[]): Promise<LeaseEnd[]> {
    return (await this.#ask<{ ends: LeaseEnd[] }>(HTTP_V1_ROUTES.leaseEnds, { leaseIds })).ends;
  }
}

export class Nodes {
  readonly #nodes: ReadonlyMap<string, Node>;
  readonly #timer: ReturnType<typeof setInterval>;
  #turn = 0;
  constructor(
    configs: readonly NodeConfig[],
    private readonly options: {
      capacityKey?: string;
      fetch: typeof fetch;
      onAnswer: (node: Node) => Promise<void>;
    },
  ) {
    this.#nodes = new Map(configs.map((config) => [config.nodeId, new Node(config, options)]));
    this.#timer = setInterval(() => void this.poll(), POLL_MS);
    this.#timer.unref();
  }

  get all(): Node[] {
    return [...this.#nodes.values()];
  }
  get = (nodeId: string): Node | undefined => this.#nodes.get(nodeId);

  async poll(): Promise<void> {
    const look = async (node: Node) => {
      await node.poll();
      if (node.capacity) await this.options.onAnswer(node);
    };
    await Promise.all(this.all.map(look));
  }

  /**
   * Where to try next. How full a daemon was only decides the order: it may have room again, and only it can
   * say no. `only` is the one daemon that can do it, if there is just one.
   */
  pick(tried: readonly string[], only?: string): Node | undefined {
    const open = this.all.filter(
      ({ isOpen, nodeId }) => isOpen && !tried.includes(nodeId) && (only ?? nodeId) === nodeId,
    );
    return open.sort(
      (a, b) => b.room - a.room || (b.capacity?.warmSlots ?? 0) - (a.capacity?.warmSlots ?? 0),
    )[0];
  }

  /** Every open daemon, each time starting with the next one. */
  inTurn(): Node[] {
    const open = this.all.filter((node) => node.isOpen);
    this.#turn += 1;
    const start = this.#turn % Math.max(1, open.length);
    return [...open.slice(start), ...open.slice(0, start)];
  }

  close(): void {
    clearInterval(this.#timer);
  }
}
