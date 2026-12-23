// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { attachSnapshotHelpers, type PageSnapshot, streamWatch } from "@belljar/contracts";
import { SessionWatchJournal } from "../src/watch-journal.ts";

function makeFakeSource() {
  let version = 1;
  let url = "http://127.0.0.1/page";
  let extra = "";
  let closed = false;
  return {
    setPage(nextVersion: number, nextUrl = url, nextExtra = ""): void {
      version = nextVersion;
      url = nextUrl;
      extra = nextExtra;
    },
    close(): void {
      closed = true;
    },
    source: {
      isClosed: () => closed,
      captureReadOnlySnapshot: async (_tracker: unknown, opts: { query?: string }): Promise<PageSnapshot> => {
        const tree = `root "${opts.query ?? "all"}" v=${version}${extra ? `\n${extra}` : ""}\n  button "Go ${version}" @e1`;
        return attachSnapshotHelpers({
          snapshotId: version,
          url,
          title: `Page ${version}`,
          tree,
          nodes: {},
          nodeCount: 2,
          interactiveCount: 1,
          diffMode: "full",
          estimatedTokens: 20,
          savedTokens: 0,
          webMcpTools: [],
          snapshotMs: 1,
          capturedAtMs: Date.now(),
        });
      },
    },
  };
}

/** As many other watches as a session keeps. */
async function watchOthers(journal: SessionWatchJournal): Promise<void> {
  for (let i = 1; i <= 8; i++) await journal.poll({ query: `other-${i}`, after: 0, debounceMs: 0 });
}

afterEach(() => {
  setSystemTime();
});

describe("SessionWatchJournal cursor eviction reset & bounded history", () => {
  test("signals explicit reset with fresh initial snapshot after LRU stream eviction (R2 F7)", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);

    // Advance stream "alpha" to cursor 6.
    let cursor = 0;
    for (let v = 1; v <= 6; v++) {
      fake.setPage(v);
      const r = await journal.poll({ query: "alpha", after: cursor, debounceMs: 0 });
      expect(r.reset).toBeUndefined();
      expect(r.events.length).toBe(1);
      cursor = r.cursor;
    }
    expect(cursor).toBe(6);

    // Poll 8 other distinct queries to evict "alpha" from the 8-stream LRU.
    await watchOthers(journal);

    // Mutate page and poll "alpha" with stale cursor 6.
    fake.setPage(7);
    const recovered = await journal.poll({ query: "alpha", after: 6, debounceMs: 0 });
    expect(recovered.reset).toBe(true);
    expect(recovered.resetReason).toBe("stream_evicted");
    // A recreated stream continues numbering past the evicted one, so no old cursor is ever valid again.
    expect(recovered.cursor).toBe(7);
    expect(recovered.events.length).toBe(1);
    expect(recovered.events[0]?.kind).toBe("initial");
    if (recovered.events[0]?.kind === "initial") {
      expect(recovered.events[0].tree).toContain("v=7");
      expect(recovered.events[0].tree).toContain("@w1");
    }

    // Next poll from the reset cursor resumes normal diff delivery with no spurious second reset.
    fake.setPage(8);
    const next = await journal.poll({ query: "alpha", after: recovered.cursor, debounceMs: 0 });
    expect(next.reset).toBeUndefined();
    expect(next.cursor).toBe(8);
    expect(next.events[0]?.kind).toBe("diff");
  });

  test("signals stream_evicted even when old cursor equals 1 and matches recreated seq", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);

    const first = await journal.poll({ query: "target", after: 0, debounceMs: 0 });
    expect(first.cursor).toBe(1);
    await watchOthers(journal);

    fake.setPage(2);
    const resetReply = await journal.poll({ query: "target", after: 1, debounceMs: 0 });
    expect(resetReply.reset).toBe(true);
    expect(resetReply.resetReason).toBe("stream_evicted");
    expect(resetReply.cursor).toBe(2);
    expect(resetReply.events.length).toBe(1);

    // Subsequent poll at the reset cursor with no change does NOT reset again.
    const quiet = await journal.poll({ query: "target", after: resetReply.cursor, debounceMs: 0 });
    expect(quiet.reset).toBeUndefined();
    expect(quiet.events.length).toBe(0);
    expect(quiet.cursor).toBe(2);
  });

  test("bounds retained event bytes and signals cursor_out_of_range for fallen-behind readers", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);

    const p1 = await journal.poll({ after: 0, debounceMs: 0 });
    expect(p1.cursor).toBe(1);

    // Several differences of ~200 KiB, more than are kept.
    let latestCursor = p1.cursor;
    for (let v = 2; v <= 6; v++) {
      fake.setPage(v, "http://127.0.0.1/page", `line-${v} ${"x".repeat(100_000)}`);
      const r = await journal.poll({ after: latestCursor, debounceMs: 0 });
      latestCursor = r.cursor;
    }

    // Active reader at latestCursor is NOT reset.
    const active = await journal.poll({ after: latestCursor, debounceMs: 0 });
    expect(active.reset).toBeUndefined();
    expect(active.droppedBefore).toBeGreaterThan(1);

    // Fallen-behind reader at cursor 1 gets explicit cursor_out_of_range reset with fresh initial frame.
    const stale = await journal.poll({ after: 1, debounceMs: 0 });
    expect(stale.reset).toBe(true);
    expect(stale.resetReason).toBe("cursor_out_of_range");
    expect(stale.cursor).toBe(latestCursor);
    expect(stale.events.length).toBe(1);
    expect(stale.events[0]?.kind).toBe("initial");
  });

  test("bounds retained event age without resetting caught-up readers", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);

    const p1 = await journal.poll({ after: 0, debounceMs: 0 });
    fake.setPage(2);
    const p2 = await journal.poll({ after: p1.cursor, debounceMs: 0 });
    expect(p2.cursor).toBe(2);

    setSystemTime(new Date(Date.now() + 61_000));

    // Caught-up reader at cursor 2 stays healthy (no spurious reset).
    const caughtUp = await journal.poll({ after: 2, debounceMs: 0 });
    expect(caughtUp.reset).toBeUndefined();
    expect(caughtUp.droppedBefore).toBe(2);

    // Stale reader still at cursor 1 gets explicit reset.
    const behind = await journal.poll({ after: 1, debounceMs: 0 });
    expect(behind.reset).toBe(true);
    expect(behind.resetReason).toBe("cursor_out_of_range");
    expect(behind.cursor).toBe(2);
  });

  test("a watch that starts long after an earlier one still begins with the page as it is", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);
    const start = { after: 0, debounceMs: 0 };
    await journal.poll(start);
    setSystemTime(new Date(Date.now() + 61_000));

    const again = await journal.poll(start);
    expect(again.events.map(({ kind, seq }) => [kind, seq])).toEqual([["initial", 1]]);
    expect(again.reset).toBeUndefined();
    fake.setPage(2);
    const next = await journal.poll({ after: again.cursor, debounceMs: 0 });
    expect(next.events.map(({ kind, seq }) => [kind, seq])).toEqual([["diff", 2]]);
  });

  test("streamWatch lowers its cursor on reset and keeps delivering diffs", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);
    const seen: Array<{ kind: string; seq: number }> = [];

    const stream = streamWatch((args) => journal.poll(args), {
      query: "main",
      maxEvents: 5,
      pollIntervalMs: 10,
      debounceMs: 0,
    });

    const iter = stream[Symbol.asyncIterator]();
    // Event 1: initial (seq 1)
    const e1 = await iter.next();
    expect(e1.done).toBe(false);
    seen.push({ kind: e1.value!.kind, seq: e1.value!.seq });

    // Event 2 & 3: diffs (seq 2, 3)
    fake.setPage(2);
    const e2 = await iter.next();
    seen.push({ kind: e2.value!.kind, seq: e2.value!.seq });
    fake.setPage(3);
    const e3 = await iter.next();
    seen.push({ kind: e3.value!.kind, seq: e3.value!.seq });
    expect(seen.map((s) => s.seq)).toEqual([1, 2, 3]);

    await watchOthers(journal);
    fake.setPage(4);

    // Event 4: the reset delivers a fresh initial (seq 4) instead of stalling at cursor 3.
    const e4 = await iter.next();
    expect(e4.value?.kind).toBe("initial");
    expect(e4.value?.seq).toBe(4);

    // Event 5: subsequent diff arrives at seq 5.
    fake.setPage(5);
    const e5 = await iter.next();
    expect(e5.value?.kind).toBe("diff");
    expect(e5.value?.seq).toBe(5);
  });

  test("a second reader recreating an evicted stream never makes another reader's old cursor look valid", async () => {
    const fake = makeFakeSource();
    const journal = new SessionWatchJournal(fake.source);
    let a = 0;
    for (let v = 1; v <= 6; v++) {
      fake.setPage(v);
      a = (await journal.poll({ query: "alpha", after: a, debounceMs: 0 })).cursor;
    }
    await watchOthers(journal);

    // Reader B starts fresh and drives the recreated stream well past reader A's cursor.
    let b = 0;
    const bKinds: string[] = [];
    for (let v = 100; v < 108; v++) {
      fake.setPage(v);
      const r = await journal.poll({ query: "alpha", after: b, debounceMs: 0 });
      expect(r.reset).toBeUndefined();
      bKinds.push(...r.events.map((e) => e.kind));
      b = r.cursor;
    }
    expect(bKinds[0]).toBe("initial");
    expect(b).toBeGreaterThan(a + 1);

    // Reader A returns with its pre-eviction cursor: it must get a reset with a full snapshot, not diffs.
    fake.setPage(200);
    const stale = await journal.poll({ query: "alpha", after: a, debounceMs: 0 });
    expect(stale.reset).toBe(true);
    expect(stale.resetReason).toBe("stream_evicted");
    expect(stale.events.map((e) => e.kind)).toEqual(["initial"]);
    expect(stale.cursor).toBeGreaterThan(b);

    // Reader B keeps getting plain diffs from its own cursor.
    fake.setPage(201);
    const fresh = await journal.poll({ query: "alpha", after: b, debounceMs: 0 });
    expect(fresh.reset).toBeUndefined();
    expect(fresh.events.every((e) => e.kind === "diff")).toBe(true);
  });
});
