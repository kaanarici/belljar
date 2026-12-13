// SPDX-License-Identifier: Apache-2.0
import { type CapacityV1, type CreateLease, HTTP_V1_ROUTES } from "@belljar/contracts";

export interface FleetNodeConfig {
  readonly nodeId: string;
  readonly origin: string;
  readonly capacityKey: string;
}

export const MAX_PENDING_EVENTS = 1_024;

interface PendingCapacityEvent {
  readonly seq: number;
  readonly kind: "accept" | "end";
  readonly warm: boolean;
}

interface TrackedNodeState {
  readonly nodeId: string;
  readonly origin: URL;
  readonly capacityKey: string;
  capacity?: CapacityV1;
  observedAtMs: number;
  consecutiveFailures: number;
  breakerOpenUntilMs: number;
  breakerBackoffMs: number;
  halfOpenProbeInFlight: boolean;
  inFlightCreates: number;
  inFlightWarmCreates: number;
  seq: number;
  lastAppliedPollSeq: number;
  pendingEvents: PendingCapacityEvent[];
  recentCapacityRefusalUntilMs: number;
  pollTimer?: ReturnType<typeof setTimeout>;
}

export interface NodePlacementPoolOptions {
  nodes: readonly FleetNodeConfig[];
  pollIntervalMs?: number;
  staleAfterMs?: number;
  probeTimeoutMs?: number;
  breakerFailureThreshold?: number;
  breakerInitialCooldownMs?: number;
  breakerMaxCooldownMs?: number;
  sampleK?: number;
  fetch?: typeof globalThis.fetch;
}

export interface PlacementCandidate {
  readonly nodeId: string;
  readonly bootId: string;
  readonly origin: URL;
  readonly warm: boolean;
  readonly score: number;
}

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const ai = arr[i];
    const aj = arr[j];
    if (ai !== undefined && aj !== undefined) {
      arr[i] = aj;
      arr[j] = ai;
    }
  }
  return arr;
}

function pushPendingEvent(node: TrackedNodeState, kind: "accept" | "end", warm: boolean): void {
  node.seq += 1;
  if (node.pendingEvents.length >= MAX_PENDING_EVENTS) {
    node.pendingEvents.splice(0, node.pendingEvents.length - MAX_PENDING_EVENTS + 1);
  }
  node.pendingEvents.push({ seq: node.seq, kind, warm });
}

function reconcilePendingEvents(
  pendingEvents: readonly PendingCapacityEvent[],
  pollStartSeq: number,
  prevCapacity: CapacityV1 | undefined,
  nextCapacity: CapacityV1,
): PendingCapacityEvent[] {
  let prePollAccepts = 0;
  let prePollEnds = 0;
  const postPoll: PendingCapacityEvent[] = [];

  for (const event of pendingEvents) {
    if (event.seq <= pollStartSeq) {
      if (event.kind === "accept") {
        prePollAccepts += 1;
      } else {
        prePollEnds += 1;
      }
    } else {
      postPoll.push(event);
    }
  }

  if (postPoll.length === 0) {
    return postPoll;
  }

  const rebooted = prevCapacity !== undefined && prevCapacity.bootId !== nextCapacity.bootId;
  const prevActive = rebooted ? 0 : Math.max(0, prevCapacity?.activeSlots ?? 0);
  const expectedBaseActive = rebooted ? 0 : Math.max(0, prevActive + prePollAccepts - prePollEnds);
  const newActive = Math.max(0, nextCapacity.activeSlots);

  if (newActive === expectedBaseActive) {
    return postPoll;
  }

  const consumeKind: PendingCapacityEvent["kind"] = newActive > expectedBaseActive ? "accept" : "end";
  let toConsume = Math.abs(newActive - expectedBaseActive);
  const remaining: PendingCapacityEvent[] = [];
  for (const event of postPoll) {
    if (event.kind === consumeKind && toConsume > 0) {
      toConsume -= 1;
      continue;
    }
    remaining.push(event);
  }
  return remaining;
}

export class NodePlacementPool {
  private readonly nodes = new Map<string, TrackedNodeState>();
  private readonly pollIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly probeTimeoutMs: number;
  private readonly breakerFailureThreshold: number;
  private readonly breakerInitialCooldownMs: number;
  private readonly breakerMaxCooldownMs: number;
  private readonly sampleK: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private stopped = false;

  constructor(options: NodePlacementPoolOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.staleAfterMs = options.staleAfterMs ?? 6_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 1_500;
    this.breakerFailureThreshold = options.breakerFailureThreshold ?? 3;
    this.breakerInitialCooldownMs = options.breakerInitialCooldownMs ?? 10_000;
    this.breakerMaxCooldownMs = options.breakerMaxCooldownMs ?? 60_000;
    this.sampleK = Math.max(1, options.sampleK ?? 3);
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);

    for (const cfg of options.nodes) {
      const parsed = new URL(cfg.origin);
      this.nodes.set(cfg.nodeId, {
        nodeId: cfg.nodeId,
        origin: parsed,
        capacityKey: cfg.capacityKey,
        observedAtMs: 0,
        consecutiveFailures: 0,
        breakerOpenUntilMs: 0,
        breakerBackoffMs: this.breakerInitialCooldownMs,
        halfOpenProbeInFlight: false,
        inFlightCreates: 0,
        inFlightWarmCreates: 0,
        seq: 0,
        lastAppliedPollSeq: 0,
        pendingEvents: [],
        recentCapacityRefusalUntilMs: 0,
      });
    }
  }

  lookupNodeOrigin(nodeId: string): URL | null {
    return this.nodes.get(nodeId)?.origin ?? null;
  }

  getNodeCapacity(nodeId: string): CapacityV1 | undefined {
    return this.nodes.get(nodeId)?.capacity;
  }

  getPendingEventCount(nodeId: string): number {
    return this.nodes.get(nodeId)?.pendingEvents.length ?? 0;
  }

  hasAcceptingNode(nowMs = Date.now()): boolean {
    for (const node of this.nodes.values()) {
      if (
        node.capacity &&
        node.capacity.state === "accepting" &&
        nowMs - node.observedAtMs <= this.staleAfterMs
      ) {
        return true;
      }
    }
    return false;
  }

  startPolling(): void {
    this.stopped = false;
    for (const node of this.nodes.values()) {
      const initialJitter = Math.floor(Math.random() * Math.min(250, this.pollIntervalMs));
      const scheduleNext = (delayMs: number) => {
        if (this.stopped) return;
        node.pollTimer = setTimeout(() => {
          void this.pollNode(node.nodeId).finally(() => {
            scheduleNext(this.pollIntervalMs);
          });
        }, delayMs);
        node.pollTimer.unref?.();
      };
      scheduleNext(initialJitter);
    }
  }

  async pollAllNow(): Promise<void> {
    await Promise.all([...this.nodes.keys()].map((id) => this.pollNode(id)));
  }

  async pollNode(nodeId: string): Promise<CapacityV1 | null> {
    const node = this.nodes.get(nodeId);
    if (!node) return null;
    node.seq += 1;
    const pollStartSeq = node.seq;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.probeTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchFn(`${node.origin.origin}${HTTP_V1_ROUTES.capacity}`, {
        method: "GET",
        headers: { authorization: `Bearer ${node.capacityKey}` },
        redirect: "error",
        signal: ac.signal,
      });
      if (!res.ok) {
        if (pollStartSeq > node.lastAppliedPollSeq) {
          this.recordTransportFailure(nodeId);
        }
        return null;
      }
      const cap = (await res.json()) as CapacityV1;
      if (pollStartSeq <= node.lastAppliedPollSeq) {
        return null;
      }
      const prevCapacity = node.capacity;
      node.lastAppliedPollSeq = pollStartSeq;
      node.capacity = cap;
      node.observedAtMs = Date.now();
      node.pendingEvents = reconcilePendingEvents(node.pendingEvents, pollStartSeq, prevCapacity, cap);
      this.recordTransportSuccess(nodeId);
      return cap;
    } catch {
      if (pollStartSeq > node.lastAppliedPollSeq) {
        this.recordTransportFailure(nodeId);
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  recordTransportSuccess(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.consecutiveFailures = 0;
    node.breakerOpenUntilMs = 0;
    node.breakerBackoffMs = this.breakerInitialCooldownMs;
    node.halfOpenProbeInFlight = false;
  }

  /**
   * Tracks a locally in-flight create so concurrent bursts inside one poll interval do not stampede
   * the same node. Returns an idempotent release function.
   */
  beginCreate(nodeId: string, warm = false): () => void {
    const node = this.nodes.get(nodeId);
    if (!node) return () => {};
    node.inFlightCreates += 1;
    if (warm) node.inFlightWarmCreates += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      node.inFlightCreates = Math.max(0, node.inFlightCreates - 1);
      if (warm) node.inFlightWarmCreates = Math.max(0, node.inFlightWarmCreates - 1);
    };
  }

  /**
   * Records a locally accepted create until the next `/capacity` poll refreshes the node's counts,
   * preventing fast sequential creates within one poll interval from piling onto the same node.
   */
  recordAcceptedCreate(nodeId: string, warm = false): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    pushPendingEvent(node, "accept", warm);
  }

  /**
   * Records a confirmed lease deletion on a node so fast create -> delete -> create loops
   * within one poll interval do not falsely exhaust local capacity estimates.
   */
  recordEndedLease(nodeId: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    pushPendingEvent(node, "end", false);
    node.recentCapacityRefusalUntilMs = 0;
    if (!this.stopped) {
      void this.pollNode(nodeId);
    }
  }

  /**
   * Softly penalizes a node after an honest 429 capacity_refused without opening the transport breaker.
   */
  recordCapacityRefusal(nodeId: string, nowMs = Date.now(), cooldownMs = 5_000): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.recentCapacityRefusalUntilMs = Math.max(node.recentCapacityRefusalUntilMs, nowMs + cooldownMs);
  }

  /**
   * Only transport/probe failures trip the placement breaker, NEVER honest 429 capacity_refused.
   */
  recordTransportFailure(nodeId: string, nowMs = Date.now()): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.consecutiveFailures += 1;
    node.halfOpenProbeInFlight = false;
    if (node.consecutiveFailures >= this.breakerFailureThreshold) {
      node.breakerOpenUntilMs = nowMs + node.breakerBackoffMs;
      node.breakerBackoffMs = Math.min(this.breakerMaxCooldownMs, node.breakerBackoffMs * 2);
    }
  }

  isPlacementBreakerOpen(nodeId: string, nowMs = Date.now()): boolean {
    const node = this.nodes.get(nodeId);
    if (!node) return true;
    if (node.breakerOpenUntilMs === 0) return false;
    if (nowMs < node.breakerOpenUntilMs) return true;
    if (node.halfOpenProbeInFlight) return true;
    return false;
  }

  /**
   * Best-of-K placement: samples up to K distinct eligible nodes, preferring warm slots with
   * incremental promotion headroom over cold slots, ranked by min normalized residual headroom.
   */
  selectCandidate(
    spec: CreateLease,
    excludeNodeIds: ReadonlySet<string> = new Set(),
    nowMs = Date.now(),
  ): PlacementCandidate | null {
    const eligible: Array<{ node: TrackedNodeState; cap: CapacityV1 }> = [];
    const requestedMode = spec.renderProfile?.mode ?? "headless-new";

    for (const node of this.nodes.values()) {
      if (excludeNodeIds.has(node.nodeId)) continue;
      if (!node.capacity) continue;
      if (nowMs - node.observedAtMs > this.staleAfterMs) continue;
      if (node.capacity.state !== "accepting") continue;
      if (spec.engineDigest && node.capacity.engineDigest !== spec.engineDigest) continue;
      if (!node.capacity.renderModes.includes(requestedMode)) continue;
      if (this.isPlacementBreakerOpen(node.nodeId, nowMs)) continue;
      eligible.push({ node, cap: node.capacity });
    }

    if (eligible.length === 0) return null;

    shuffleInPlace(eligible);
    const sampled = eligible.slice(0, this.sampleK);

    const warmCandidates: PlacementCandidate[] = [];
    const coldCandidates: PlacementCandidate[] = [];

    for (const { node, cap } of sampled) {
      let acceptedSincePoll = 0;
      let acceptedWarmSincePoll = 0;
      let endedSincePoll = 0;
      for (const event of node.pendingEvents) {
        if (event.kind === "accept") {
          acceptedSincePoll += 1;
          if (event.warm) acceptedWarmSincePoll += 1;
        } else {
          endedSincePoll += 1;
        }
      }
      const netAccepted = Math.max(0, acceptedSincePoll - endedSincePoll);
      const netEnded = Math.max(0, endedSincePoll - acceptedSincePoll);
      const pendingTotal = node.inFlightCreates + netAccepted;
      const clampedWarmSlots = Math.max(0, cap.warmSlots);
      const pendingWarm = Math.min(node.inFlightWarmCreates + acceptedWarmSincePoll, clampedWarmSlots);
      const pendingCold = Math.max(0, pendingTotal - pendingWarm);
      const baseActiveSlots = Math.max(0, cap.activeSlots);
      const freedSlots = Math.min(baseActiveSlots, netEnded);
      const effectiveActiveSlots = baseActiveSlots - freedSlots;
      const remainingSlots = cap.maxActiveSlots - effectiveActiveSlots - pendingTotal;
      if (remainingSlots < 1) continue;

      const effectiveWarmSlots = Math.max(0, clampedWarmSlots - pendingWarm);
      const effectiveFreeMem =
        cap.freeMemoryMiB +
        freedSlots * cap.coldCost.memoryMiB -
        pendingWarm * cap.warmPromotionCost.memoryMiB -
        pendingCold * cap.coldCost.memoryMiB;
      const effectiveFreeCores =
        cap.freeCores +
        freedSlots * cap.coldCost.cores -
        pendingWarm * cap.warmPromotionCost.cores -
        pendingCold * cap.coldCost.cores;
      const refusalPenalty = nowMs < node.recentCapacityRefusalUntilMs ? 0.25 : 0;

      const warmFits =
        effectiveWarmSlots > 0 &&
        effectiveFreeMem >= cap.warmPromotionCost.memoryMiB &&
        effectiveFreeCores >= cap.warmPromotionCost.cores;

      if (warmFits) {
        const resSlot = (remainingSlots - 1) / Math.max(1, cap.maxActiveSlots);
        const resMem =
          (effectiveFreeMem - cap.warmPromotionCost.memoryMiB) /
          Math.max(1, cap.freeMemoryMiB + baseActiveSlots * cap.coldCost.memoryMiB);
        const resCpu =
          (effectiveFreeCores - cap.warmPromotionCost.cores) /
          Math.max(0.1, cap.freeCores + baseActiveSlots * cap.coldCost.cores);
        warmCandidates.push({
          nodeId: node.nodeId,
          bootId: cap.bootId,
          origin: node.origin,
          warm: true,
          score: Math.min(resSlot, resMem, resCpu) - refusalPenalty,
        });
        continue;
      }

      const coldFits = effectiveFreeMem >= cap.coldCost.memoryMiB && effectiveFreeCores >= cap.coldCost.cores;
      if (coldFits) {
        const resSlot = (remainingSlots - 1) / Math.max(1, cap.maxActiveSlots);
        const resMem =
          (effectiveFreeMem - cap.coldCost.memoryMiB) /
          Math.max(1, cap.freeMemoryMiB + baseActiveSlots * cap.coldCost.memoryMiB);
        const resCpu =
          (effectiveFreeCores - cap.coldCost.cores) /
          Math.max(0.1, cap.freeCores + baseActiveSlots * cap.coldCost.cores);
        coldCandidates.push({
          nodeId: node.nodeId,
          bootId: cap.bootId,
          origin: node.origin,
          warm: false,
          score: Math.min(resSlot, resMem, resCpu) - refusalPenalty,
        });
      }
    }

    const tier = warmCandidates.length > 0 ? warmCandidates : coldCandidates;
    if (tier.length === 0) return null;

    // Sort descending by score; shuffle first to randomize ties.
    shuffleInPlace(tier);
    tier.sort((a, b) => b.score - a.score);
    const winner = tier[0];
    if (!winner) return null;
    const winnerNode = this.nodes.get(winner.nodeId);
    if (winnerNode && winnerNode.breakerOpenUntilMs > 0 && nowMs >= winnerNode.breakerOpenUntilMs) {
      winnerNode.halfOpenProbeInFlight = true;
    }
    return winner;
  }

  stop(): void {
    this.stopped = true;
    for (const node of this.nodes.values()) {
      if (node.pollTimer) {
        clearTimeout(node.pollTimer);
        node.pollTimer = undefined;
      }
    }
  }
}
