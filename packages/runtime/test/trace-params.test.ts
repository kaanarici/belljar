import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type ActionStep,
  attachSnapshotHelpers,
  type EgressPolicy,
  type SnapshotNode,
} from "@belljar/contracts";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { parseAndVerifyTrace, TraceRecorder } from "../src/trace.ts";
import {
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowSession,
  compileTrace,
  TraceCompileError,
} from "../src/trace-compiler.ts";

const keys = generateReceiptSigningKeyPair();
const SHOP = "https://shop.test";
const confirmed = (url = `${SHOP}/`) => ({ effect: "confirmed" as const, url, evidence: {} });

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function compileError(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof TraceCompileError ? error.code : String(error);
  }
  return "compiled";
}

function fakeSession(nodes: SnapshotNode[]) {
  const acted: ActionStep[] = [];
  const visited: string[] = [];
  let at = `${SHOP}/`;
  const session: CompiledWorkflowSession = {
    goto: async (url) => {
      visited.push(url);
      at = url;
      return { finalUrl: url };
    },
    act: async (step) => {
      acted.push(step);
      if (step.op === "goto") at = step.url;
      return { ok: true, effect: "confirmed", url: at, evidence: {} };
    },
    snapshot: async () =>
      attachSnapshotHelpers({
        snapshotId: 3,
        url: SHOP,
        title: "",
        tree: "",
        nodes: Object.fromEntries(nodes.map((node) => [node.ref, node])),
        nodeCount: nodes.length,
        interactiveCount: nodes.length,
        diffMode: "full" as const,
        estimatedTokens: 0,
        savedTokens: 0,
        webMcpTools: [],
        snapshotMs: 0,
        capturedAtMs: 0,
      }),
  };
  return { session, acted, visited };
}

const node = (ref: string, role: string, name: string): SnapshotNode => ({ ref, role, tag: role, name });

describe("parameterized trace replay", () => {
  function searchTrace() {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${SHOP}/` });
    recorder.recordNavigate({
      url: `${SHOP}/search?q=red%20shoes&page=1`,
      finalUrl: `${SHOP}/search?q=red%20shoes&page=1`,
    });
    recorder.recordAction(
      { op: "fill", target: "@e1", value: "red shoes" },
      confirmed(`${SHOP}/search?q=red%20shoes&page=1`),
      { targetDescriptor: { role: "searchbox", name: "Search" } },
    );
    recorder.recordAction(
      { op: "goto", url: `${SHOP}/search/red%20shoes` },
      confirmed(`${SHOP}/search/red%20shoes`),
    );
    return parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
  }

  test("binds recorded literals to {{params}} in text, paths, and queries, never in the origin", () => {
    const workflow = compileTrace(searchTrace(), { params: { query: "red shoes" } });
    expect(workflow.params).toEqual(["query"]);
    expect(workflow.steps).toMatchObject([
      {
        kind: "navigate",
        url: `${SHOP}/search?q={{query}}&page=1`,
        expectedFinalUrl: `${SHOP}/search?q={{query}}&page=1`,
      },
      { kind: "browser_action", step: { op: "fill", value: "{{query}}" } },
      { kind: "browser_action", step: { op: "goto", url: `${SHOP}/search/{{query}}` } },
    ]);
    // A literal that only appears in the host binds nothing there.
    const hostOnly = compileTrace(searchTrace(), { params: { host: "shop.test" } });
    expect(hostOnly.params).toEqual([]);
    expect(compileError(() => compileTrace(searchTrace(), { params: { "bad name": "x" } }))).toBe(
      "invalid_param",
    );
    expect(compileError(() => compileTrace(searchTrace(), { params: { q: "" } }))).toBe("invalid_param");
  });

  test("replays with new values, encodes URL slots, and refuses to start without every param", async () => {
    const workflow = compileTrace(searchTrace(), { params: { query: "red shoes" } });
    const { session, acted, visited } = fakeSession([node("@e4", "searchbox", "Search")]);
    await workflow.run({ session, egressPolicy: {}, params: { query: "blue & green" } });
    expect(visited).toEqual([`${SHOP}/search?q=blue%20%26%20green&page=1`]);
    expect(acted).toEqual([
      { op: "fill", target: "@e4", value: "blue & green", snapshotId: 3 },
      { op: "goto", url: `${SHOP}/search/blue%20%26%20green` },
    ]);

    const fresh = fakeSession([node("@e4", "searchbox", "Search")]);
    const error = await rejection(workflow.run({ session: fresh.session, egressPolicy: {} }));
    expect(String(error)).toContain('missing workflow param "query"');
    expect(fresh.visited).toEqual([]);
    expect(fresh.acted).toEqual([]);

    // A hand-edited step that puts a placeholder in the origin never runs.
    const hostile = {
      traceId: "t",
      steps: [{ kind: "navigate" as const, seq: 1, url: "https://{{host}}/x" }],
    };
    const { runCompiledWorkflow } = await import("../src/trace-compiler.ts");
    expect(
      String(
        await rejection(
          runCompiledWorkflow(hostile, { session, egressPolicy: {}, params: { host: "evil.test" } }),
        ),
      ),
    ).toContain("placeholder in its origin");
  });
});

describe("optional trace steps", () => {
  function bannerTrace() {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${SHOP}/` });
    recorder.recordNavigate({ url: `${SHOP}/`, finalUrl: `${SHOP}/` });
    recorder.recordAction({ op: "click", target: "@e1" }, confirmed(), {
      targetDescriptor: { role: "button", name: "Accept cookies" },
    });
    recorder.recordAction({ op: "click", target: "@e2" }, confirmed(), {
      targetDescriptor: { role: "button", name: "Add to cart" },
    });
    return parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
  }

  test("an absent optional step skips cleanly; the rest of the workflow still runs", async () => {
    const workflow = compileTrace(bannerTrace(), { optionalSeqs: [2] });
    expect(workflow.steps[1]).toMatchObject({ seq: 2, optional: true });
    const drifts: CompiledWorkflowDrift[] = [];
    const { session, acted } = fakeSession([node("@e9", "button", "Add to cart")]);
    const result = await workflow.run({
      session,
      egressPolicy: {},
      onDrift: (d) => {
        drifts.push(d);
        return { action: "abort" };
      },
    });
    expect(result.results.map((r) => r.kind)).toEqual(["navigate", "skipped", "browser_action"]);
    expect(result.results[1]).toMatchObject({ kind: "skipped", drift: { kind: "target_drift", matches: 0 } });
    expect(drifts).toEqual([]);
    expect(acted).toEqual([{ op: "click", target: "@e9", snapshotId: 3 }]);

    // When the banner is there it is clicked like any other step.
    const present = fakeSession([
      node("@e5", "button", "Accept cookies"),
      node("@e9", "button", "Add to cart"),
    ]);
    await workflow.run({ session: present.session, egressPolicy: {} });
    expect(present.acted.map((s) => ("target" in s ? s.target : ""))).toEqual(["@e5", "@e9"]);
  });

  test("ambiguity and absent required steps still fail closed", async () => {
    const workflow = compileTrace(bannerTrace(), { optionalSeqs: [2] });
    const twice = fakeSession([
      node("@e5", "button", "Accept cookies"),
      node("@e6", "button", "Accept cookies"),
      node("@e9", "button", "Add to cart"),
    ]);
    const error = await rejection(workflow.run({ session: twice.session, egressPolicy: {} }));
    expect(error instanceof CompiledWorkflowDriftError && error.drift).toMatchObject({
      kind: "target_drift",
      matches: 2,
    });
    expect(twice.acted).toEqual([]);

    const noCart = fakeSession([]);
    const missing = await rejection(workflow.run({ session: noCart.session, egressPolicy: {} }));
    expect(missing instanceof CompiledWorkflowDriftError && missing.drift).toMatchObject({
      kind: "target_drift",
      matches: 0,
      step: { seq: 3 },
    });
    expect(compileError(() => compileTrace(bannerTrace(), { optionalSeqs: [1] }))).toBe("unsupported_step");
    expect(compileError(() => compileTrace(bannerTrace(), { optionalSeqs: [99] }))).toBe("unsupported_step");
  });
});

describe("cookie-aware HTTP replay", () => {
  let srv: http.Server;
  let origin: string;
  let other: string;
  let egressPolicy: EgressPolicy;
  const seen: Array<{ path: string; cookie: string | undefined }> = [];

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      seen.push({ path: req.url ?? "", cookie: req.headers.cookie });
      if (req.headers.cookie !== "sid=abc") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "login" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ orders: [{ id: 1 }] }));
    });
    srv.listen(0);
    await once(srv, "listening");
    const port = (srv.address() as net.AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    other = `http://localhost:${port}`;
    egressPolicy = { allowLoopbackOrigins: [origin, other] };
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  function ordersTrace(base: string) {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${base}/` });
    recorder.recordHttp({
      method: "GET",
      url: `${base}/api/orders`,
      status: 200,
      contentType: "application/json",
      responseBody: { orders: [{ id: 1 }] },
      credentialed: true,
    });
    return compileTrace(parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem));
  }

  const cookieSession = (cookie: string): CompiledWorkflowSession => ({
    goto: async (url) => ({ finalUrl: url }),
    act: async () => ({ ok: true, effect: "confirmed", url: "", evidence: {} }),
    cookieHeader: async () => cookie,
  });

  test("credentialed GETs replay with the live session's cookies only for allowlisted origins", async () => {
    const workflow = ordersTrace(origin);
    expect(workflow.steps[0]).toMatchObject({ kind: "http_replay", credentialed: true });

    seen.length = 0;
    const result = await workflow.run({
      egressPolicy,
      session: cookieSession("sid=abc"),
      includeSessionCookies: true,
      cookieOrigins: [origin],
    });
    expect(result.results[0]).toMatchObject({
      kind: "http_replay",
      status: 200,
      body: { orders: [{ id: 1 }] },
    });
    expect(seen).toEqual([{ path: "/api/orders", cookie: "sid=abc" }]);

    // Not opted in, or the origin is not allowlisted: no cookie leaves and nothing is requested.
    for (const opts of [
      {},
      { includeSessionCookies: true, cookieOrigins: [other] },
      { includeSessionCookies: false, cookieOrigins: [origin] },
    ]) {
      seen.length = 0;
      const error = await rejection(
        workflow.run({ egressPolicy, session: cookieSession("sid=abc"), ...opts }),
      );
      expect(error instanceof CompiledWorkflowDriftError && error.drift).toMatchObject({
        kind: "action_refused",
        reason: "session_cookies_required",
      });
      expect(seen).toEqual([]);
    }
  });

  test("anonymous GETs never carry cookies to a non-allowlisted origin, and non-GET replays never run", async () => {
    // A 401 never graduates, so build the step by hand.
    const anonymous = {
      traceId: "t",
      steps: [
        {
          kind: "http_replay" as const,
          seq: 1,
          method: "GET" as const,
          url: `${other}/api/orders`,
          expectedStatus: 401,
          expectedSchema: { type: "unknown" as const },
        },
      ],
    };
    const { runCompiledWorkflow } = await import("../src/trace-compiler.ts");
    seen.length = 0;
    await runCompiledWorkflow(anonymous, {
      egressPolicy,
      session: cookieSession("sid=abc"),
      includeSessionCookies: true,
      cookieOrigins: [origin],
    });
    expect(seen).toEqual([{ path: "/api/orders", cookie: undefined }]);

    const [replay] = anonymous.steps;
    if (!replay) throw new Error("no replay step");
    const post = { traceId: "t", steps: [{ ...replay, method: "POST" as unknown as "GET" }] };
    seen.length = 0;
    expect(String(await rejection(runCompiledWorkflow(post, { egressPolicy })))).toContain("is not a GET");
    expect(seen).toEqual([]);
  });
});
