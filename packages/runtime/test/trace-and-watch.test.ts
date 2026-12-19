import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  attachSnapshotHelpers,
  type PageSnapshot,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { RuntimeSession } from "../src/session.ts";
import {
  applySnapshotTokenBudget,
  computeMyersLineDiff,
  estimateTokens,
  formatSnapshotTree,
  projectSnapshotQuery,
  SnapshotTracker,
} from "../src/snapshot.ts";
import {
  createHermeticReplayer,
  HermeticReplayMissError,
  parseAndVerifyTrace,
  scrubTraceUrl,
  TraceRecorder,
  TraceVerificationError,
} from "../src/trace.ts";
import { unifiedLineDiff, type WatchEvent, watchSession } from "../src/watch.ts";

function makeSnapshot(lines: string[]): PageSnapshot {
  const nodes: Record<string, SnapshotNode> = {};
  for (const line of lines) {
    const m = line.match(/^\s*(\S+) (@(?:f\d+)?e\d+)/);
    if (m?.[1] && m[2]) nodes[m[2]] = { ref: m[2], role: m[1], tag: m[1] === "link" ? "a" : m[1] };
  }
  const tree = lines.join("\n");
  return attachSnapshotHelpers({
    snapshotId: 7,
    url: "https://shop.test/",
    title: "Shop",
    tree,
    nodes,
    nodeCount: lines.length,
    interactiveCount: Object.keys(nodes).length,
    diffMode: "full",
    estimatedTokens: estimateTokens(tree),
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: 1,
    capturedAtMs: 1,
  });
}

function bigTree(): string[] {
  const lines = [
    'page "Shop" (https://shop.test/)',
    "  banner",
    '    link @e1 "Home"',
    "  main",
    '    h1 "Products"',
  ];
  let ref = 2;
  for (let i = 0; i < 30; i++) {
    lines.push(`    listitem "Product ${i}"`);
    lines.push(`      text "A long marketing description for product number ${i} that nobody needs"`);
    lines.push(`      button @e${ref++} "Add ${i}"`);
  }
  lines.push("  contentinfo", '    link @e99 "Privacy"');
  return lines;
}

describe("snapshot ref identity", () => {
  test("only the ref after a role identifies a control, including frame refs", () => {
    const lines = [
      'page "@e2"',
      '  text "Sale @e2"',
      '  button @f1e3 "Buy @e2"',
      '  button @e2 "Remove"',
    ] as const;
    const nodes = {
      "@e2": { ref: "@e2", role: "button", tag: "button", name: "Remove" },
      "@f1e3": { ref: "@f1e3", role: "button", tag: "button", name: "Buy @e2" },
    };
    expect(projectSnapshotQuery(lines, nodes, "Remove").lines).toEqual([lines[0], lines[3]]);
    expect(Object.keys(projectSnapshotQuery(lines, nodes, "Buy").nodes)).toEqual(["@f1e3"]);
    const diff = computeMyersLineDiff(['  text "Sale @e2"'], [lines[3]], 2, 1);
    expect(diff.text).toContain('-   text "Sale @e2"');
    expect(diff.text).toContain('+   button @e2 "Remove"');
  });

  test("a kept label cannot bring back an omitted control", () => {
    const snap = makeSnapshot(['page "Shop"', '  button @e1 "Ask @e99"', ...bigTree().slice(5)]);
    const { snapshot } = applySnapshotTokenBudget(snap, 64);
    expect(snapshot.tree).toContain("Ask @e99");
    expect(snapshot.tree).not.toContain("Privacy");
    expect(snapshot.nodes["@e99"]).toBeUndefined();
  });
});

describe("applySnapshotTokenBudget", () => {
  test("drops leaf text first and keeps every interactive ref byte-identical", () => {
    const snap = makeSnapshot(bigTree());
    const before = snap.tree;
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 720);

    expect(snap.tree).toBe(before);
    expect(budget).toMatchObject({ requestedTokens: 720, truncated: true });
    expect(budget.droppedNodes).toBeGreaterThan(0);
    expect(budget.keptNodes + budget.droppedNodes).toBe(snap.tree.split("\n").length);
    expect(budget.estimatedTokens).toBeLessThanOrEqual(720);
    expect(snapshot.estimatedTokens).toBe(estimateTokens(snapshot.tree));
    expect(snapshot.tree).not.toContain("product number 29");
    expect(snapshot.tree).toContain("nodes omitted)");
    expect(snapshot.tree).toContain('h1 "Products"');
    for (const line of snap.tree.split("\n").filter((l) => /button @e|link @e/.test(l))) {
      expect(snapshot.tree.split("\n")).toContain(line);
    }
    expect(Object.keys(snapshot.nodes).sort()).toEqual(Object.keys(snap.nodes).sort());
    expect(snapshot.findAll({ role: "button" })).toHaveLength(30);
  });

  test("truncates interactive lines bottom-up with a footer when leaf trimming is not enough", () => {
    const snap = makeSnapshot(bigTree());
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 64);
    const lines = snapshot.tree.split("\n");

    expect(budget.truncated).toBe(true);
    expect(budget.estimatedTokens).toBeLessThanOrEqual(64);
    expect(lines.at(-1)).toBe("... (truncated to ~64 tokens)");
    expect(lines[0]).toBe('page "Shop" (https://shop.test/)');
    expect(snapshot.tree).not.toContain("@e99");
    expect(snapshot.nodes["@e99"]).toBeUndefined();
    for (const ref of snapshot.tree.match(/@e\d+/g) ?? []) expect(snapshot.nodes[ref]?.ref).toBe(ref);
    const original = snap.tree.split("\n");
    for (const [i, line] of original.entries()) {
      if (!lines.includes(line) || i === 0) continue;
      const indent = line.length - line.trimStart().length;
      const parent = original.slice(0, i).findLast((l) => l.length - l.trimStart().length < indent);
      expect(lines).toContain(parent ?? "");
    }
    expect(lines).toContain("  banner");
  });

  test("returns an untouched copy inside budget and rejects bad budgets", () => {
    const snap = makeSnapshot(bigTree());
    const { snapshot, budget } = applySnapshotTokenBudget(snap, 100_000);
    expect(snapshot).not.toBe(snap);
    expect(snapshot.tree).toBe(snap.tree);
    expect(budget).toMatchObject({ truncated: false, droppedNodes: 0 });
    expect(formatSnapshotTree(snap, 64)).toContain("truncated to ~64 tokens");
    for (const bad of [31, 0, -5, 64.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => applySnapshotTokenBudget(snap, bad)).toThrow(RangeError);
    }
  });
});

describe("interactive snapshots", () => {
  test("keeps only controls and their context with an independent diff baseline", () => {
    const lines = [
      'page "Shop"',
      '  text "Tip @e3"',
      "  main[Checkout]",
      '    textbox @e1 "Address"',
      "    iframe[Card]",
      '      button @f1e2 "Pay"',
      "  contentinfo",
      '    text "Delivery details"',
    ];
    const raw = { ...makeSnapshot(lines), lines };
    const tracker = new SnapshotTracker();
    const capture = (options: SnapshotOptions) =>
      tracker.finalize(raw, "shop", options, tracker.nextSnapshotId(), 1, 1);
    const full = capture({});
    const controls = capture({ interactive: true });
    expect(controls.diffMode).toBe("full");
    expect(controls.tree.split("\n")).toEqual([lines[0]!, ...lines.slice(2, 6)]);
    expect(controls.nodes).toEqual(full.nodes);
    expect(controls.savedTokens).toBe(full.estimatedTokens - controls.estimatedTokens);
    expect(capture({ interactive: true }).diffMode).toBe("diff");
    expect(capture({}).tree).toContain("base=1 (unchanged)");
    const pay = capture({ query: "Pay", interactive: true });
    expect(Object.keys(pay.nodes)).toEqual(["@f1e2"]);
    expect(pay.tree).toContain("iframe[Card]");
    const none = capture({ query: "Delivery", interactive: true });
    expect(none.tree).toBe(lines[0]!);
    expect(none.nodes).toEqual({});
  });
});

describe("budgeted snapshot diff baseline", () => {
  test("lines a budget hid are never treated as already seen by a later diff", () => {
    const lines = [
      'page "Shop"',
      '  heading "Deals"',
      ...Array.from({ length: 40 }, (_, i) => `    text "row ${i} ${"x".repeat(40)}"`),
    ];
    const raw = {
      url: "https://shop.test/",
      title: "Shop",
      lines,
      nodes: {},
      nodeCount: lines.length,
      interactiveCount: 0,
    };
    const tracker = new SnapshotTracker();
    const budgeted = tracker.finalize(raw, "t", { budgetTokens: 64 }, 1, 1, 1);
    expect(budgeted.tree).not.toContain("row 39");
    expect(budgeted.estimatedTokens).toBeLessThanOrEqual(64);

    const again = tracker.finalize(raw, "t", { budgetTokens: 64 }, 2, 1, 1);
    expect(again.diffMode).toBe("diff");
    expect(again.tree).not.toContain("row 39");

    const full = tracker.finalize(raw, "t", {}, 3, 1, 1);
    expect(full.diffMode).toBe("full");
    expect(full.tree).toContain("row 39");
  });
});

describe("unifiedLineDiff", () => {
  test("emits zero-context hunks with exact counts", () => {
    const out = unifiedLineDiff(["a", "b", "c"].join("\n"), ["a", "B", "c", "d"].join("\n"));
    expect(out).toEqual({
      diff: ["@@ -2,1 +2,1 @@", "-b", "+B", "@@ -3,0 +4,1 @@", "+d"].join("\n"),
      addedLines: 2,
      removedLines: 1,
    });
  });
});

describe("watchSession", () => {
  function fakeSource(trees: string[]) {
    let calls = 0;
    return {
      get calls() {
        return calls;
      },
      async snapshot() {
        const tree = trees[Math.min(calls, trees.length - 1)] ?? "";
        calls++;
        return makeSnapshot(tree.split("\n"));
      },
    };
  }

  test("stops polling immediately on abort and on consumer break", async () => {
    const source = fakeSource(['page "x" (https://shop.test/)']);
    const ac = new AbortController();
    const events: WatchEvent[] = [];
    const started = performance.now();
    for await (const ev of watchSession(source, { pollIntervalMs: 30_000, signal: ac.signal })) {
      events.push(ev);
      setTimeout(() => ac.abort(), 20);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(events.map((e) => e.kind)).toEqual(["initial"]);

    const breaker = fakeSource(['page "x" (https://shop.test/)']);
    for await (const _ of watchSession(breaker, { pollIntervalMs: 10 })) break;
    await Bun.sleep(80);
    expect(breaker.calls).toBe(1);
  });

  test("ends at maxEvents and when the source closes", async () => {
    const source = fakeSource(["a", "b", "c", "d"]);
    const kinds: string[] = [];
    for await (const ev of watchSession(source, { pollIntervalMs: 10, debounceMs: 0, maxEvents: 3 }))
      kinds.push(ev.kind);
    expect(kinds).toEqual(["initial", "diff", "diff"]);

    let closed = false;
    const closing = { ...fakeSource(["a", "b"]), isClosed: () => closed };
    const seen: string[] = [];
    for await (const ev of watchSession(closing, { pollIntervalMs: 10 })) {
      seen.push(ev.kind);
      closed = true;
    }
    expect(seen).toEqual(["initial"]);
  });

  test("pushes initial then an exact diff from a real headless Chrome page, then stays silent", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Watch</title></head><body><main>
        <h1>Inbox</h1>
        <button type="button">Refresh</button>
        <ul aria-label="messages"><li><a href="/m/1">First message</a></li></ul>
        <script>
          setTimeout(() => {
            const li = document.createElement("li");
            li.innerHTML = '<a href="/m/2">Second message</a>';
            document.querySelector("ul").appendChild(li);
          }, 700);
        </script>
      </main></body></html>`);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "watch-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-watch",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const session = new RuntimeSession(
        await provider.openControl(lease, "full", { token: controlToken.token }),
      );
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });
        const ac = new AbortController();
        const events: WatchEvent[] = [];
        for await (const ev of watchSession(session, {
          pollIntervalMs: 100,
          debounceMs: 100,
          signal: ac.signal,
        })) {
          events.push(ev);
          if (ev.kind === "diff") setTimeout(() => ac.abort(), 1_200);
        }

        expect(events.map((e) => e.kind)).toEqual(["initial", "diff"]);
        const [initial, diff] = events;
        if (initial?.kind !== "initial" || diff?.kind !== "diff") throw new Error("unexpected event order");
        expect(initial.tree).toContain('"First message"');
        expect(initial.tree).not.toContain("Second message");
        expect(diff.urlChanged).toBe(false);
        expect(diff.addedLines).toBe(1);
        expect(diff.removedLines).toBe(0);
        const added = diff.diff.split("\n").filter((l) => l.startsWith("+"));
        expect(added).toHaveLength(1);
        expect(added[0]).toMatch(/^\+\s+link @e\d+ "Second message"/);
        expect(diff.snapshotId).toBeGreaterThan(initial.snapshotId);
        expect(diff.estimatedTokens).toBe(estimateTokens(diff.diff));
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 30_000);
});

describe("signed .belljartrace", () => {
  const keys = generateReceiptSigningKeyPair();
  let clock = 1_000;
  const now = () => clock++;

  function recordTrace() {
    const recorder = new TraceRecorder({
      principalId: "p1",
      startUrl: "https://shop.test/",
      traceId: "t-1",
      now,
    });
    recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/", status: 200 });
    recorder.recordSnapshot({
      url: "https://shop.test/",
      snapshotId: 1,
      tree: 'page "Shop"\n  button @e1 "Buy"',
      estimatedTokens: 8,
    });
    recorder.recordAction(
      {
        op: "click",
        target: { ref: "@e1", role: "button", tag: "button", rect: { x: 1, y: 2, width: 3, height: 4 } },
        expect: { request: { path: /\/api\/cart/ } },
      },
      {
        effect: "confirmed",
        url: "https://shop.test/cart",
        evidence: { requestMatched: { method: "POST", url: "https://shop.test/api/cart", status: 200 } },
      },
    );
    recorder.recordHttp({
      method: "post",
      url: "https://shop.test/api/cart",
      status: 200,
      contentType: "application/json",
      requestHeaders: {
        Authorization: "Bearer s3cret",
        Cookie: "sid=abc",
        "X-Api-Key": "k",
        Accept: "application/json",
      },
      responseHeaders: { "Set-Cookie": "sid=def", "content-type": "application/json" },
      responseBody: { items: [{ sku: "A1", qty: 1 }] },
    });
    return recorder.finalize(keys.privateKeyPem);
  }

  test("verifies, strips auth headers, and bounds bodies", () => {
    const signed = recordTrace();
    expect(signed.ndjson).not.toMatch(/s3cret|sid=|"k"|authorization|cookie|x-api-key/i);
    const trace = parseAndVerifyTrace(signed.ndjson, keys.publicKeyPem);
    expect(trace.keyPinned).toBe(true);
    expect(trace.header).toMatchObject({ format: "belljar-trace/v1", traceId: "t-1", principalId: "p1" });
    expect(trace.entries.map((e) => e.kind)).toEqual(["navigate", "snapshot", "action", "http"]);
    expect(trace.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    const httpEntry = trace.entries[3];
    expect(httpEntry?.kind === "http" && httpEntry.requestHeaders).toEqual({ accept: "application/json" });
    expect(parseAndVerifyTrace(signed.ndjson).keyPinned).toBe(false);

    const big = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    big.recordHttp({
      method: "GET",
      url: "https://shop.test/big",
      status: 200,
      responseBody: "x".repeat(70_000),
    });
    const [bigEntry] = parseAndVerifyTrace(big.finalize().ndjson).entries;
    expect(bigEntry?.kind === "http" && bigEntry.responseBodyTruncated).toBe(true);
    expect(
      bigEntry?.kind === "http" && typeof bigEntry.responseBody === "string" && bigEntry.responseBody.length,
    ).toBe(65_536);
  });

  test("redacts with a SecretResolver, engine header rules, and URL credential params; pins Ed25519 keys", () => {
    const secret = "Tr0ub4dor&3>x";
    const vault = new SecretVault();
    vault.register("pw", secret, { allowedOrigins: ["https://shop.test"] });
    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/", redact: vault });
    recorder.recordSnapshot({
      url: "https://shop.test/",
      snapshotId: 1,
      tree: `textbox @e1 val="${encodeURIComponent(secret)}" | ${Buffer.from(secret).toString("base64url")}`,
      estimatedTokens: 1,
    });
    recorder.recordHttp({
      method: "GET",
      url: "https://shop.test/api?access_token=tok123&q=1",
      status: 200,
      requestHeaders: { "X-Goog-Api-Key": "g-key", "X-Amz-Security-Token": "amz", Accept: "*/*" },
    });
    const signed = recorder.finalize(keys.privateKeyPem);
    expect(signed.ndjson).not.toContain(encodeURIComponent(secret));
    expect(signed.ndjson).not.toContain(Buffer.from(secret).toString("base64url"));
    expect(signed.ndjson).not.toMatch(/g-key|amz|tok123/);
    const trace = parseAndVerifyTrace(signed.ndjson, keys.publicKeyPem);
    const http = trace.entries[1];
    expect(http?.kind === "http" && http.requestHeaders).toEqual({ accept: "*/*" });
    expect(
      createHermeticReplayer(trace).fetchRecorded("GET", "https://shop.test/api?access_token=tok123&q=1")
        .status,
    ).toBe(200);

    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({
      type: "spki",
      format: "pem",
    });
    expect(() => parseAndVerifyTrace(signed.ndjson, rsa.toString())).toThrow(TraceVerificationError);
  });

  test("fails closed on any single-byte tamper, a foreign key, or a missing footer", () => {
    const { ndjson } = recordTrace();
    const codes = new Set<string>();
    for (let i = 0; i < ndjson.length; i++) {
      const tampered = `${ndjson.slice(0, i)}${String.fromCharCode(ndjson.charCodeAt(i) ^ 1)}${ndjson.slice(i + 1)}`;
      let error: unknown;
      try {
        parseAndVerifyTrace(tampered, keys.publicKeyPem);
      } catch (e) {
        error = e;
      }
      if (!(error instanceof TraceVerificationError)) throw new Error(`tamper at byte ${i} was accepted`);
      codes.add(error.code);
    }
    expect(codes).toContain("hash_mismatch");
    expect(codes).toContain("signature_invalid");
    expect(codes).toContain("invalid_format");

    const other = generateReceiptSigningKeyPair();
    expect(() => parseAndVerifyTrace(ndjson, other.publicKeyPem)).toThrow(TraceVerificationError);
    const unsigned = ndjson.split("\n").slice(0, -2).join("\n");
    try {
      parseAndVerifyTrace(`${unsigned}\n`);
      throw new Error("unsigned trace accepted");
    } catch (e) {
      expect(e instanceof TraceVerificationError && e.code).toBe("missing_signature");
    }
  });

  test("records target role and name from snapshot nodes and refs, and forgets refs on navigation", () => {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/", now });
    const confirmed = { effect: "confirmed" as const, url: "https://shop.test/", evidence: {} };
    recorder.recordSnapshot({
      url: "https://shop.test/",
      snapshotId: 1,
      tree: 'button @e1 "Buy"\nlink @e2',
      estimatedTokens: 4,
      nodes: {
        "@e1": { ref: "@e1", role: "button", tag: "button", name: "Buy" },
        "@e2": { ref: "@e2", role: "link", tag: "a" },
      },
    });
    recorder.recordAction({ op: "click", target: "@e1" }, confirmed);
    recorder.recordAction({ op: "click", target: { ref: "@e2", role: "link", tag: "a" } }, confirmed);
    recorder.recordAction({ op: "click", target: "@e1" }, confirmed, {
      targetDescriptor: { role: "button", name: "Override" },
    });
    recorder.recordNavigate({ url: "https://shop.test/next", finalUrl: "https://shop.test/next" });
    recorder.recordAction({ op: "click", target: "@e1" }, confirmed);
    const actions = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem)
      .entries.filter((e) => e.kind === "action")
      .map((e) => (e.kind === "action" ? (e.targetDescriptor ?? null) : null));
    expect(actions).toEqual([
      { role: "button", name: "Buy" },
      { role: "link" },
      { role: "button", name: "Override" },
      null,
    ]);
  });

  test("scrubTraceUrl redacts or strips credential params, fragments and userinfo, and leaves clean URLs untouched", () => {
    const raw = "https://u:p@shop.test/cb?code=C1&page=2&X-Amz-Signature=S1&apikey=K1#id_token=T1&tab=a";
    expect(scrubTraceUrl(raw)).toBe(
      "https://shop.test/cb?code=%5BREDACTED%5D&page=2&X-Amz-Signature=%5BREDACTED%5D&apikey=%5BREDACTED%5D#id_token=%5BREDACTED%5D&tab=a",
    );
    expect(scrubTraceUrl(raw, "strip")).toBe("https://shop.test/cb?page=2#tab=a");
    for (const clean of ["https://shop.test/a?q=1&b=%20", "https://shop.test/#/route", "not a url"]) {
      expect(scrubTraceUrl(clean)).toBe(clean);
    }
  });

  test("hermetic replay serves recorded exchanges offline and fails closed on drift and unrecorded URLs", () => {
    const replay = createHermeticReplayer(parseAndVerifyTrace(recordTrace().ndjson, keys.publicKeyPem));

    expect(replay.nextSnapshot("https://shop.test/").tree).toContain("@e1");
    expect(() => replay.nextSnapshot()).toThrow(HermeticReplayMissError);

    const drift = replay.replayAction({ op: "click", target: "@e2" });
    expect(drift.ok).toBe(false);
    const step = { op: "click" as const, target: "@e1", expect: { request: { path: /\/api\/cart/ } } };
    const ok = replay.replayAction(step);
    expect(ok.ok && ok.entry.effect).toBe("confirmed");
    expect(ok.ok && ok.entry.requestMatched?.url).toBe("https://shop.test/api/cart");
    expect(replay.replayAction(step).ok).toBe(false);

    const exchange = replay.fetchRecorded("POST", "https://shop.test/api/cart");
    expect(exchange.responseBody).toEqual({ items: [{ sku: "A1", qty: 1 }] });
    expect(replay.fetchRecorded("post", "https://shop.test/api/cart").status).toBe(200);
    expect(() => replay.fetchRecorded("GET", "https://shop.test/api/cart")).toThrow(HermeticReplayMissError);
    expect(() => replay.fetchRecorded("POST", "https://evil.test/exfil")).toThrow(HermeticReplayMissError);
  });
});
