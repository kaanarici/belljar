// SPDX-License-Identifier: Apache-2.0
// The daemons behind a router: which ones answer, and which has the most room as far as is known.
import { type CapacityV1, HTTP_V1_ROUTES } from "@belljar/contracts";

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
  /** Creates sent since it last said how full it is. */
  sent = 0;

  constructor(
    { nodeId, origin }: NodeConfig,
    private readonly options: { capacityKey?: string; fetch: typeof fetch },
  ) {
    this.nodeId = nodeId;
    this.origin = new URL(origin).origin;
  }

  get isOpen(): boolean {
    return this.capacity?.state === "accepting" && Date.now() - this.#seenAtMs < FRESH_MS;
  }
  get room(): number {
    const { maxActiveSlots = 0, activeSlots = 0 } = this.capacity ?? {};
    return maxActiveSlots - activeSlots - this.sent;
  }

  async poll(): Promise<void> {
    const { capacityKey = "", fetch } = this.options;
    const init = {
      headers: { authorization: `Bearer ${capacityKey}` },
      signal: AbortSignal.timeout(ANSWER_MS),
    };
    const sent = this.sent;
    try {
      const reply = await fetch(`${this.origin}${HTTP_V1_ROUTES.capacity}`, init);
      if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
      this.capacity = (await reply.json()) as CapacityV1;
      this.#seenAtMs = Date.now();
      this.sent -= sent;
    } catch {
      this.capacity = undefined;
    }
  }
}

export class Nodes {
  readonly #nodes: ReadonlyMap<string, Node>;
  readonly #timer: ReturnType<typeof setInterval>;
  #turn = 0;
  /** One has answered since this router started. A later outage does not undo that. */
  hasAnswered = false;

  constructor(configs: readonly NodeConfig[], options: { capacityKey?: string; fetch: typeof fetch }) {
    this.#nodes = new Map(configs.map((config) => [config.nodeId, new Node(config, options)]));
    this.#timer = setInterval(() => void this.poll(), POLL_MS);
    this.#timer.unref();
  }

  get all(): Node[] {
    return [...this.#nodes.values()];
  }
  get = (nodeId: string): Node | undefined => this.#nodes.get(nodeId);

  async poll(): Promise<void> {
    await Promise.all(this.all.map((node) => node.poll()));
    this.hasAnswered ||= this.all.some((node) => node.capacity);
  }

  /**
   * Where to try next. How full a daemon was only decides the order: it may have room again, and only it can
   * say no.
   */
  pick(tried: readonly string[]): Node | undefined {
    const open = this.all.filter((node) => node.isOpen && !tried.includes(node.nodeId));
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
