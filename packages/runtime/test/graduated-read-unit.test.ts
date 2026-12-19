import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  executeGraduatedRead,
  type GraduatedReadPlan,
  type GraduatedReadPolicy,
  GraduatedReadRegistry,
  qualifyGraduatedRead,
  verifyGraduatedReadPlanDigest,
} from "../src/graduated-read.ts";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { parseAndVerifyTrace, TraceRecorder } from "../src/trace.ts";
import { compileTrace } from "../src/trace-compiler.ts";
import type { CompiledStep } from "../src/workflow-model.ts";

type Mode = "ok" | "500" | "404" | "missing_key" | "empty_rows" | "not_ok" | "redirect" | "text";
const keys = generateReceiptSigningKeyPair();
const PREDICATE = { requiredKeys: ["ok", "rows"], nonEmptyArrayPath: "rows", equals: { ok: true } } as const;
let srv: http.Server;
let origin: string;
let mode: Mode = "ok";
let requests = 0;

function respond(res: http.ServerResponse, q: string): void {
  const rows = [{ driver: "Verstappen", q }];
  if (mode === "500" || mode === "404") return void res.writeHead(Number(mode)).end("{}");
  if (mode === "redirect") return void res.writeHead(302, { location: "/api/f1/other" }).end();
  if (mode === "text") return void res.writeHead(200, { "content-type": "text/plain" }).end("hi");
  const body =
    mode === "missing_key"
      ? { ok: true }
      : { ok: mode !== "not_ok", rows: mode === "empty_rows" ? [] : rows, query: q };
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    requests++;
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/f1/other") return void res.writeHead(200).end("{}");
    respond(res, url.searchParams.get("q") ?? "");
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => srv.close(() => resolve()));
});

beforeEach(() => {
  mode = "ok";
});

const policy = (): GraduatedReadPolicy => ({ allowedOrigins: [], allowLoopbackOrigins: [origin] });

function searchWorkflow() {
  const recorder = new TraceRecorder({ principalId: "p", startUrl: `${origin}/` });
  recorder.recordHttp({
    method: "GET",
    url: `${origin}/api/f1/search?q=monaco`,
    status: 200,
    contentType: "application/json",
    responseBody: { ok: true, rows: [{ driver: "Verstappen", q: "monaco" }], query: "monaco" },
  });
  const trace = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
  return compileTrace(trace, { params: { q: "monaco" } });
}

function qualifiedPlan(): GraduatedReadPlan {
  const workflow = searchWorkflow();
  const seq = workflow.steps[0]?.seq ?? 0;
  const predicates = { [seq]: PREDICATE };
  const result = qualifyGraduatedRead(workflow, { policy: policy(), predicates, planId: "f1_search" });
  if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
  return result.plan;
}

const replayStep = (url: string, extra: Partial<Extract<CompiledStep, { kind: "http_replay" }>> = {}) =>
  ({
    kind: "http_replay",
    seq: 1,
    method: "GET",
    url,
    expectedStatus: 200,
    expectedSchema: { type: "unknown" },
    ...extra,
  }) as CompiledStep;

function refusal(steps: CompiledStep[], p: GraduatedReadPolicy = policy(), predicate: object = PREDICATE) {
  const result = qualifyGraduatedRead({ traceId: "t", steps }, { policy: p, predicates: { 1: predicate } });
  return result.ok ? "qualified" : result.reason;
}

describe("qualifyGraduatedRead", () => {
  test("qualifies an anonymous GET JSON workflow with a stable digest", () => {
    const plan = qualifiedPlan();
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.paramNames).toEqual(["q"]);
    expect(plan.steps[0]?.urlTemplate).toBe(`${origin}/api/f1/search?q={{q}}`);
    expect(plan.policy).toEqual({
      allowedOrigins: [],
      allowLoopbackOrigins: [origin],
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 10_000,
      maxRedirects: 0,
    });
    expect(plan.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyGraduatedReadPlanDigest(plan)).toBe(true);
  });

  test("refuses browser, non-GET, credentialed and empty workflows", () => {
    const url = `${origin}/api/f1/search`;
    expect(refusal([])).toBe("empty_workflow");
    expect(refusal([{ kind: "navigate", seq: 1, url }])).toBe("browser_step");
    expect(refusal([replayStep(url, { method: "POST" as "GET" })])).toBe("non_get_step");
    expect(refusal([replayStep(url, { credentialed: true })])).toBe("credentialed_step");
  });

  test("refuses wildcard, empty, malformed and non-matching origins", () => {
    const step = [replayStep(`${origin}/api/f1/search`)];
    expect(refusal(step, { allowedOrigins: [] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["*"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://*.f1.test"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://f1.test/api"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["not a url"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://f1.test"] })).toBe("origin_not_allowed");
    expect(refusal(step, { ...policy(), maxRedirects: 4 })).toBe("invalid_policy");
    expect(refusal(step, { ...policy(), maxResponseBytes: 9 * 1024 * 1024 })).toBe("invalid_policy");
    expect(refusal([replayStep("http://{{host}}/api")])).toBe("invalid_url");
    expect(refusal([replayStep(`http://u@${origin.slice(7)}/api`)])).toBe("invalid_url");
  });

  test("refuses a step without a usable predicate", () => {
    const step = [replayStep(`${origin}/api/f1/search`)];
    expect(refusal(step, policy(), {})).toBe("missing_predicate");
    expect(refusal(step, policy(), { requiredKeys: [] })).toBe("missing_predicate");
    expect(refusal(step, policy(), { nonEmptyArrayPath: "rows", minArrayLength: 0 })).toBe(
      "invalid_predicate",
    );
    expect(refusal(step, policy(), { equals: { ok: { nested: 1 } } })).toBe("invalid_predicate");
    expect(refusal(step, policy(), { equals: { "a..b": 1 } })).toBe("invalid_predicate");
  });
});

describe("executeGraduatedRead", () => {
  test("runs the plan over HTTP with no browser and checks every predicate", async () => {
    const plan = qualifiedPlan();
    await executeGraduatedRead(plan, { params: { q: "warmup" } });
    const t0 = performance.now();
    const result = await executeGraduatedRead(plan, { params: { q: "silverstone gp" } });
    const elapsed = performance.now() - t0;
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    expect(elapsed).toBeLessThan(50);
    expect(result.planDigest).toBe(plan.planDigest);
    expect(result.auditRequested).toBe(false);
    expect(result.bytesReceived).toBeGreaterThan(0);
    expect(result.steps).toEqual([
      {
        seq: plan.steps[0]?.seq ?? -1,
        url: `${origin}/api/f1/search?q=silverstone%20gp`,
        status: 200,
        durationMs: expect.any(Number),
        data: { ok: true, rows: [{ driver: "Verstappen", q: "silverstone gp" }], query: "silverstone gp" },
      },
    ]);
  });

  test("runs independent steps in parallel and keeps results in step order", async () => {
    const steps = [1, 2, 3].map((seq) => replayStep(`${origin}/api/f1/search?q=s${seq}`, { seq }));
    const predicates = { 1: PREDICATE, 2: PREDICATE, 3: PREDICATE };
    const qualified = qualifyGraduatedRead({ traceId: "multi", steps }, { policy: policy(), predicates });
    if (!qualified.ok) throw new Error(qualified.reason);
    const result = await executeGraduatedRead(qualified.plan, { concurrency: 4 });
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    expect(result.steps.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(result.steps.map((s) => (s.data as { query: string }).query)).toEqual(["s1", "s2", "s3"]);
    expect(await executeGraduatedRead(qualified.plan, { concurrency: 5 })).toMatchObject({
      reason: "invalid_options",
    });
  });

  test("refuses a tampered plan before any request", async () => {
    const plan = qualifiedPlan();
    const before = requests;
    const widened = { ...plan, policy: { ...plan.policy, allowedOrigins: ["https://evil.test"] } };
    const tampered = await executeGraduatedRead(widened, { params: { q: "x" } });
    expect(tampered).toMatchObject({ ok: false, reason: "plan_digest_mismatch", quarantine: true });
    expect(requests).toBe(before);
  });

  test("refuses injected, missing and unknown params before any request", async () => {
    const plan = qualifiedPlan();
    const before = requests;
    for (const [params, reason] of [
      [{ q: "x@evil.test" }, "param_rejected"],
      [{ q: "a/../../admin" }, "param_rejected"],
      [{ q: "a\r\nHost: evil" }, "param_rejected"],
      [{ q: "a?b" }, "param_rejected"],
      [{}, "missing_param"],
      [{ q: "x", host: "evil.test" }, "unknown_param"],
    ] as const) {
      const result = await executeGraduatedRead(plan, { params });
      expect(result).toMatchObject({ ok: false, reason, quarantine: false });
    }
    expect(requests).toBe(before);
  });

  test.each([
    ["500", "status_drift"],
    ["404", "status_drift"],
    ["missing_key", "schema_drift"],
    ["empty_rows", "predicate_drift"],
    ["not_ok", "predicate_drift"],
    ["text", "json_parse_failed"],
    ["redirect", "redirect_refused"],
  ] as const)("server drift %s quarantines with %s", async (drift, reason) => {
    mode = drift;
    const result = await executeGraduatedRead(qualifiedPlan(), { params: { q: "monaco" } });
    expect(result).toMatchObject({ ok: false, quarantine: true, reason });
  });

  test("predicates alone catch drift the recorded schema allows", async () => {
    const workflow = searchWorkflow();
    const seq = workflow.steps[0]?.seq ?? 0;
    const strict = { nonEmptyArrayPath: "rows", minArrayLength: 2 };
    const result = qualifyGraduatedRead(workflow, { policy: policy(), predicates: { [seq]: strict } });
    if (!result.ok) throw new Error(result.reason);
    const run = await executeGraduatedRead(result.plan, { params: { q: "monaco" } });
    expect(run).toMatchObject({
      ok: false,
      reason: "predicate_drift",
      detail: "rows has 1 items, need >= 2",
    });
  });

  test("a loopback origin listed only in allowedOrigins is refused by the egress SSRF guard", async () => {
    const workflow = searchWorkflow();
    const seq = workflow.steps[0]?.seq ?? 0;
    const p = { allowedOrigins: [origin] };
    const result = qualifyGraduatedRead(workflow, { policy: p, predicates: { [seq]: PREDICATE } });
    if (!result.ok) throw new Error(result.reason);
    const run = await executeGraduatedRead(result.plan, { params: { q: "monaco" } });
    expect(run).toMatchObject({ ok: false, reason: "egress_refused", quarantine: true });
  });
});

describe("GraduatedReadRegistry", () => {
  test("quarantines a drifted plan until it is requalified", async () => {
    const registry = new GraduatedReadRegistry();
    const plan = qualifiedPlan();
    registry.register(plan);
    expect((await registry.execute(plan.planId, { params: { q: "monaco" } })).ok).toBe(true);
    mode = "500";
    expect(await registry.execute(plan.planId, { params: { q: "monaco" } })).toMatchObject({
      ok: false,
      quarantine: true,
      reason: "status_drift",
      status: 500,
    });
    mode = "ok";
    const before = requests;
    expect(await registry.execute(plan.planId, { params: { q: "monaco" } })).toMatchObject({
      ok: false,
      reason: "plan_quarantined",
    });
    expect(requests).toBe(before);
    expect(registry.quarantineReason(plan.planId)).toBe("status_drift");
    registry.requalify(qualifiedPlan());
    expect((await registry.execute(plan.planId, { params: { q: "monaco" } })).ok).toBe(true);
    expect(registry.stats).toMatchObject({ hits: 2, quarantines: 1 });
  });

  test("schema drift quarantines too, and unknown plans are refused", async () => {
    const registry = new GraduatedReadRegistry();
    const plan = qualifiedPlan();
    registry.register(plan);
    mode = "empty_rows";
    expect((await registry.execute(plan.planId, { params: { q: "monaco" } })).ok).toBe(false);
    expect(registry.quarantineReason(plan.planId)).toBe("predicate_drift");
    expect(await registry.execute("nope")).toMatchObject({ ok: false, reason: "plan_not_registered" });
  });

  test("auditEveryN flags every Nth hit and counts bytes", async () => {
    const registry = new GraduatedReadRegistry({ auditEveryN: 5, concurrency: 2 });
    const plan = qualifiedPlan();
    registry.register(plan);
    const flags: boolean[] = [];
    for (let i = 0; i < 10; i++) {
      const result = await registry.execute(plan.planId, { params: { q: `lap${i}` } });
      flags.push(result.ok && result.auditRequested);
    }
    expect(flags.map((f, i) => (f ? i + 1 : 0)).filter(Boolean)).toEqual([5, 10]);
    expect(registry.stats.hits).toBe(10);
    expect(registry.stats.auditsRequested).toBe(2);
    expect(registry.stats.totalBytesReceived).toBeGreaterThan(0);
  });

  test("rejects tampered registrations and out-of-range options", () => {
    const registry = new GraduatedReadRegistry();
    const plan = qualifiedPlan();
    expect(() => registry.register({ ...plan, traceId: "other" })).toThrow(TypeError);
    registry.register(plan);
    const later = qualifyGraduatedRead(searchWorkflow(), {
      policy: { ...policy(), timeoutMs: 5000 },
      predicates: { [plan.steps[0]?.seq ?? 0]: PREDICATE },
      planId: plan.planId,
    });
    if (!later.ok) throw new Error(later.reason);
    expect(() => registry.register(later.plan)).toThrow(/requalify/);
    expect(() => new GraduatedReadRegistry({ concurrency: 5 })).toThrow(RangeError);
  });
});
