// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { attachSnapshotHelpers, type PageSnapshot } from "@belljar/contracts";
import { estimateTokens } from "../src/snapshot-budget.ts";
import { type WatchEvent, type WatchSnapshotSource, watchSession } from "../src/watch.ts";

function makeSnapshot(lines: string[], snapshotId: number, url = "https://watch.test/"): PageSnapshot {
  const tree = lines.join("\n");
  return attachSnapshotHelpers({
    snapshotId,
    url,
    title: "Watch",
    tree,
    nodes: {},
    nodeCount: lines.length,
    interactiveCount: 0,
    diffMode: "full",
    estimatedTokens: estimateTokens(tree),
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: 1,
    capturedAtMs: snapshotId,
  });
}

describe("watchSession idle revision fast-path and watchdog", () => {
  test("skips 90% of full DOM snapshots when watchRevision is unchanged over 19 polls (10x fewer walks)", async () => {
    const ac = new AbortController();
    let snapshotCalls = 0;
    let revisionCalls = 0;
    const tree = ['page "Inbox" (https://watch.test/)', '  text "No new messages"'];

    const source: WatchSnapshotSource = {
      async snapshot() {
        snapshotCalls++;
        return makeSnapshot(tree, snapshotCalls);
      },
      async watchRevision() {
        revisionCalls++;
        // Call 1 is the initial revision capture; calls 2..20 are poll ticks 1..19.
        if (revisionCalls === 20) {
          // Return unchanged for tick 19; abort on the next tick check so tick 19 runs fully.
          queueMicrotask(() => ac.abort());
        }
        return "rev-1";
      },
    };

    const events: WatchEvent[] = [];
    for await (const ev of watchSession(source, {
      pollIntervalMs: 10,
      debounceMs: 0,
      reconcileEveryPolls: 10,
      signal: ac.signal,
    })) {
      events.push(ev);
    }

    expect(events.map((e) => e.kind)).toEqual(["initial"]);
    expect(revisionCalls).toBe(20);
    // Initial snapshot + 1 watchdog reconciliation on poll tick 10 (2 instead of 20).
    expect(snapshotCalls).toBe(2);
  });

  test("emits diff immediately on tick 2 when watchRevision advances, and refreshes rev after debounced settle", async () => {
    const ac = new AbortController();
    let snapshotCalls = 0;
    let pollTick = 0;
    let currentRev = "rev-1";
    let currentTree = ['page "Inbox"', '  text "Count: 0"'];
    let revChecks = 0;
    let diffObservedAtPollTick = -1;

    const source: WatchSnapshotSource = {
      async snapshot() {
        snapshotCalls++;
        // Simulate a second rapid mutation during the debounce settle window (round 0).
        if (snapshotCalls === 3) {
          currentRev = "rev-3";
          currentTree = ['page "Inbox"', '  text "Count: 2"'];
        }
        return makeSnapshot(currentTree, snapshotCalls);
      },
      async watchRevision() {
        revChecks++;
        // Check 1 = initial pre-capture; checks 2..3 = poll ticks 1..2; checks 4..5 = debounce pre-capture reads.
        if (revChecks === 1) return currentRev;
        if (diffObservedAtPollTick === -1) {
          if (snapshotCalls === 1) {
            pollTick++;
            if (pollTick === 2) {
              currentRev = "rev-2";
              currentTree = ['page "Inbox"', '  text "Count: 1"'];
            }
          }
          return currentRev;
        }
        // Subsequent idle polls after settled diff: verify they skip cleanly until abort.
        pollTick++;
        if (pollTick >= 6) queueMicrotask(() => ac.abort());
        return currentRev;
      },
    };

    const events: WatchEvent[] = [];
    for await (const ev of watchSession(source, {
      pollIntervalMs: 10,
      debounceMs: 10,
      reconcileEveryPolls: 10,
      signal: ac.signal,
    })) {
      events.push(ev);
      if (ev.kind === "diff") {
        diffObservedAtPollTick = pollTick;
      }
    }

    expect(events.map((e) => e.kind)).toEqual(["initial", "diff"]);
    // Poll tick 1 skipped (rev-1), poll tick 2 detected rev-2 immediately.
    expect(diffObservedAtPollTick).toBe(2);
    const diffEv = events[1]!;
    expect(diffEv.kind).toBe("diff");
    if (diffEv.kind === "diff") {
      expect(diffEv.diff).toContain('-  text "Count: 0"');
      expect(diffEv.diff).toContain('+  text "Count: 2"');
    }
    // 1 initial + 1 tick-2 capture + 2 debounce settle captures = 4; ticks 3..6 skipped via refreshed rev-3.
    expect(snapshotCalls).toBe(4);
  });

  test("emits diff immediately on tick 2 with debounceMs=0 when watchRevision changes", async () => {
    let snapshotCalls = 0;
    let pollChecks = 0;
    let tree = ['page "Feed"', '  text "Item 1"'];

    const source: WatchSnapshotSource = {
      async snapshot() {
        snapshotCalls++;
        return makeSnapshot(tree, snapshotCalls);
      },
      async watchRevision() {
        pollChecks++;
        // Check 1 = initial ("r1"), check 2 = tick 1 ("r1" -> skipped), check 3 = tick 2 ("r2" -> diff!)
        if (pollChecks >= 3) {
          tree = ['page "Feed"', '  text "Item 1"', '  text "Item 2"'];
          return "r2";
        }
        return "r1";
      },
    };

    const events: WatchEvent[] = [];
    for await (const ev of watchSession(source, {
      pollIntervalMs: 10,
      debounceMs: 0,
      reconcileEveryPolls: 10,
      maxEvents: 2,
    })) {
      events.push(ev);
    }

    expect(events.map((e) => e.kind)).toEqual(["initial", "diff"]);
    expect(pollChecks).toBe(3);
    expect(snapshotCalls).toBe(2);
    const diffEv = events[1]!;
    if (diffEv.kind === "diff") {
      expect(diffEv.addedLines).toBe(1);
      expect(diffEv.removedLines).toBe(0);
      expect(diffEv.diff).toContain('+  text "Item 2"');
    }
  });

  test("periodic watchdog catches silent DOM changes without watchRevision changes at tick reconcileEveryPolls", async () => {
    let snapshotCalls = 0;
    let pollTicks = 0;
    let tree = ['page "Canvas"', '  text "Idle"'];
    let caughtAtTick = -1;

    const source: WatchSnapshotSource = {
      async snapshot() {
        snapshotCalls++;
        return makeSnapshot(tree, snapshotCalls);
      },
      async watchRevision() {
        if (snapshotCalls > 0) {
          pollTicks++;
          // Mutate DOM silently on tick 2 while watchRevision stays stuck at "sticky-rev".
          if (pollTicks === 2) {
            tree = ['page "Canvas"', '  text "Silently updated"'];
          }
        }
        return "sticky-rev";
      },
    };

    const events: WatchEvent[] = [];
    for await (const ev of watchSession(source, {
      pollIntervalMs: 10,
      debounceMs: 0,
      reconcileEveryPolls: 6,
      maxEvents: 2,
    })) {
      events.push(ev);
      if (ev.kind === "diff") caughtAtTick = pollTicks;
    }

    // Call 1 in watchRevision happens before initial snapshot, so tick 6 is pollTicks === 6.
    expect(caughtAtTick).toBe(6);
    expect(snapshotCalls).toBe(2);
    expect(events.map((e) => e.kind)).toEqual(["initial", "diff"]);
    const diffEv = events[1]!;
    if (diffEv.kind === "diff") {
      expect(diffEv.diff).toContain('+  text "Silently updated"');
    }
  });

  test("falls back cleanly to snapshot() when watchRevision throws or returns null", async () => {
    let snapshotCalls = 0;
    let revCalls = 0;
    let tree = ['page "Status"', '  text "v1"'];

    const source: WatchSnapshotSource = {
      async snapshot() {
        snapshotCalls++;
        return makeSnapshot(tree, snapshotCalls);
      },
      async watchRevision() {
        revCalls++;
        if (revCalls === 1) return "r1";
        if (revCalls === 2) {
          tree = ['page "Status"', '  text "v2-after-throw"'];
          throw new Error("transient revision probe error");
        }
        if (revCalls === 3) {
          tree = ['page "Status"', '  text "v3-after-null"'];
          return null;
        }
        return "r3";
      },
    };

    const events: WatchEvent[] = [];
    for await (const ev of watchSession(source, {
      pollIntervalMs: 10,
      debounceMs: 0,
      reconcileEveryPolls: 10,
      maxEvents: 3,
    })) {
      events.push(ev);
    }

    expect(events.map((e) => e.kind)).toEqual(["initial", "diff", "diff"]);
    expect(snapshotCalls).toBe(3);
    expect(events[1]!.kind === "diff" && events[1]!.diff).toContain('+  text "v2-after-throw"');
    expect(events[2]!.kind === "diff" && events[2]!.diff).toContain('+  text "v3-after-null"');
  });

  test("clamps reconcileEveryPolls to 1..1000 and preserves exact behavior when watchRevision is omitted", async () => {
    let callsWithClamp = 0;
    const ac = new AbortController();
    let revCalls = 0;
    const clampedSource: WatchSnapshotSource = {
      async snapshot() {
        callsWithClamp++;
        if (callsWithClamp >= 4) ac.abort();
        return makeSnapshot(['page "Clamped"'], callsWithClamp);
      },
      async watchRevision() {
        revCalls++;
        return "same";
      },
    };

    for await (const _ of watchSession(clampedSource, {
      pollIntervalMs: 10,
      debounceMs: 0,
      reconcileEveryPolls: 0,
      signal: ac.signal,
    })) {
      // consume
    }
    // reconcileEveryPolls: 0 clamps to 1 -> every poll calls snapshot().
    expect(callsWithClamp).toBe(4);
    expect(revCalls).toBe(4);

    let legacyCalls = 0;
    const legacySource: WatchSnapshotSource = {
      async snapshot() {
        legacyCalls++;
        return makeSnapshot([`page "Legacy ${legacyCalls}"`], legacyCalls);
      },
    };
    const legacyEvents: WatchEvent[] = [];
    for await (const ev of watchSession(legacySource, { pollIntervalMs: 10, debounceMs: 0, maxEvents: 3 })) {
      legacyEvents.push(ev);
    }
    expect(legacyEvents.map((e) => e.kind)).toEqual(["initial", "diff", "diff"]);
    expect(legacyCalls).toBe(3);
  });
});
