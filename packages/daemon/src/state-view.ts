// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

type Stamped = { startedAtMs?: number; capturedAtMs?: number };
type IdentityList = "actions" | "networkReceipts" | "flightNetwork";

/** Evidence arrays exactly as one daemon read returned them; items keep their object identity across reads. */
interface StateRead {
  view: Contracts.ControlStateView;
  actions: readonly Contracts.ActionReceipt[];
  networkReceipts: readonly Contracts.NetworkReceipt[];
  flightNetwork: readonly Contracts.NetworkReceipt[];
  apiExchanges: readonly Contracts.CapturedApiExchange[];
}

export type StateDeltaResult =
  | { kind: "delta"; stateDelta: Contracts.ControlStateDelta }
  | { kind: "full"; stateView: Contracts.ControlStateView };

const IDENTITY_LISTS: readonly IdentityList[] = ["actions", "networkReceipts", "flightNetwork"];
const MAX_SERVED_STATES = 4;

function readState(runtime: RuntimeSession): StateRead {
  const lastMainDocumentStatus = runtime.control.getLastMainDocumentStatus?.();
  const egressMeteringStats = runtime.control.egressMeteringStats?.();
  const view: Contracts.ControlStateView = {
    networkReceipts: runtime.control.networkReceipts(),
    bytesByResourceType: runtime.control.bytesByResourceType(),
    ...(egressMeteringStats ? { egressMeteringStats } : {}),
    ...(lastMainDocumentStatus !== undefined ? { lastMainDocumentStatus } : {}),
    flightTrace: runtime.control.flightTrace(),
    apiExchanges: runtime.apiExchanges(),
  };
  return {
    view,
    actions: view.flightTrace.actions,
    networkReceipts: view.networkReceipts,
    flightNetwork: view.flightTrace.network,
    apiExchanges: view.apiExchanges ?? [],
  };
}

function cursorOf(read: StateRead): Contracts.ControlStateCursor {
  return {
    actions: read.actions.length,
    networkReceipts: read.networkReceipts.length,
    flightNetwork: read.flightNetwork.length,
    apiExchanges: read.apiExchanges.length,
  };
}

/** Indexes per list of the newest items (by start/capture time) whose JSON fits in budget. */
function keepNewest(lists: ReadonlyArray<readonly Stamped[]>, budget: number): Array<Set<number>> {
  const keep = lists.map(() => new Set<number>());
  const newestFirst = lists
    .flatMap((list, li) =>
      list.map((item, i) => ({
        li,
        i,
        at: item.startedAtMs ?? item.capturedAtMs ?? 0,
        bytes: jsonBytes(item) + 1,
      })),
    )
    .sort((a, b) => b.at - a.at || b.i - a.i);
  let left = budget;
  for (const item of newestFirst) {
    if (item.bytes > left) continue;
    left -= item.bytes;
    keep[item.li]?.add(item.i);
  }
  return keep;
}

function boundView(view: Contracts.ControlStateView, maxBytes: number): Contracts.ControlStateView {
  if (jsonBytes(view) <= maxBytes) return view;
  const { actions, network } = view.flightTrace;
  const lists = [actions, view.networkReceipts, network, view.apiExchanges ?? []];
  const build = (keep: Array<Set<number>>): Contracts.ControlStateView => {
    const trim = <T>(list: readonly T[], li: number): T[] => list.filter((_, i) => keep[li]?.has(i));
    return {
      ...view,
      networkReceipts: trim(view.networkReceipts, 1),
      flightTrace: { ...view.flightTrace, actions: trim(actions, 0), network: trim(network, 2) },
      ...(view.apiExchanges ? { apiExchanges: trim(view.apiExchanges, 3) } : {}),
      truncated: true,
    };
  };
  return build(keepNewest(lists, maxBytes - jsonBytes(build(lists.map(() => new Set())))));
}

function boundDelta(delta: Contracts.ControlStateDelta, maxBytes: number): Contracts.ControlStateDelta {
  if (jsonBytes(delta) <= maxBytes) return delta;
  const lists = [delta.actions, delta.networkReceipts, delta.flightNetwork, delta.apiExchanges ?? []];
  const build = (keep: Array<Set<number>>): Contracts.ControlStateDelta => {
    const trim = <T>(list: readonly T[], li: number): T[] => list.filter((_, i) => keep[li]?.has(i));
    return {
      ...delta,
      actions: trim(delta.actions, 0),
      networkReceipts: trim(delta.networkReceipts, 1),
      flightNetwork: trim(delta.flightNetwork, 2),
      ...(delta.apiExchanges ? { apiExchanges: trim(delta.apiExchanges, 3) } : {}),
      truncated: true,
    };
  };
  return build(keepNewest(lists, maxBytes - jsonBytes(build(lists.map(() => new Set())))));
}

/** Builds the control state view, keeping the newest evidence that fits in maxBytes (truncated: true if trimmed). */
export function buildBoundedStateView(runtime: RuntimeSession, maxBytes: number): Contracts.ControlStateView {
  return boundView(readState(runtime).view, maxBytes);
}

/**
 * Remembers the evidence arrays recently served to clients of one lease so a later `stateCursor` can be
 * answered with only the new tail. A delta is sent only when every item the client holds is still at the
 * same index by identity; ring eviction or the CDP/broker receipt interleave shifts items and forces a full view.
 */
export class StateViewMemo {
  #served: Array<{ cursor: Contracts.ControlStateCursor; read: StateRead }> = [];

  view(runtime: RuntimeSession, maxBytes: number): Contracts.ControlStateView {
    const read = readState(runtime);
    const view = boundView(read.view, maxBytes);
    if (!view.truncated) this.#remember(read);
    return view;
  }

  delta(runtime: RuntimeSession, cursor: Contracts.ControlStateCursor, maxBytes: number): StateDeltaResult {
    const read = readState(runtime);
    if (!this.#prefixIntact(cursor, read)) {
      const stateView = boundView(read.view, maxBytes);
      if (!stateView.truncated) this.#remember(read);
      return { kind: "full", stateView };
    }
    const { view } = read;
    const stateDelta = boundDelta(
      {
        base: { ...cursor },
        actions: read.actions.slice(cursor.actions),
        networkReceipts: read.networkReceipts.slice(cursor.networkReceipts),
        flightNetwork: read.flightNetwork.slice(cursor.flightNetwork),
        ...(view.apiExchanges ? { apiExchanges: view.apiExchanges.slice(cursor.apiExchanges) } : {}),
        bytesByResourceType: view.bytesByResourceType,
        ...(view.egressMeteringStats ? { egressMeteringStats: view.egressMeteringStats } : {}),
        ...(view.lastMainDocumentStatus !== undefined
          ? { lastMainDocumentStatus: view.lastMainDocumentStatus }
          : {}),
        terminalOutcome: view.flightTrace.terminalOutcome,
      },
      maxBytes,
    );
    if (!stateDelta.truncated) this.#remember(read);
    return { kind: "delta", stateDelta };
  }

  clear(): void {
    this.#served = [];
  }

  #remember(read: StateRead): void {
    this.#served.push({ cursor: cursorOf(read), read });
    if (this.#served.length > MAX_SERVED_STATES) this.#served.shift();
  }

  #prefixIntact(cursor: Contracts.ControlStateCursor, read: StateRead): boolean {
    const served = this.#served.findLast((entry) => sameCursor(entry.cursor, cursor));
    if (!served || read.apiExchanges.length < cursor.apiExchanges) return false;
    return IDENTITY_LISTS.every((name) => {
      const held = served.read[name];
      const now = read[name];
      if (now.length < held.length) return false;
      for (let i = 0; i < held.length; i++) if (now[i] !== held[i]) return false;
      return true;
    });
  }
}

export function sameCursor(
  a: Contracts.ControlStateCursor,
  b: Contracts.ControlStateCursor | undefined,
): boolean {
  return (
    b !== undefined &&
    a.actions === b.actions &&
    a.networkReceipts === b.networkReceipts &&
    a.flightNetwork === b.flightNetwork &&
    a.apiExchanges === b.apiExchanges
  );
}
