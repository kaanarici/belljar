import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  type GraduatedReadPlan,
  type GraduatedReadPolicy,
  verifyGraduatedReadPlanDigest,
} from "@belljar/contracts";
import { executeGraduatedRead, qualifyGraduatedRead } from "../src/graduated-read.ts";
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

  test("refuses browser, credentialed and empty workflows", () => {
    const url = `${origin}/api/f1/search`;
    expect(refusal([])).toBe("invalid_steps");
    expect(refusal([{ kind: "navigate", seq: 1, url }])).toBe("browser_step");
    expect(refusal([replayStep(url, { credentialed: true })])).toBe("credentialed_step");
  });

  test("refuses wildcard, empty, malformed and non-matching origins", () => {
    const step = [replayStep(`${origin}/api/f1/search`)];
    expect(refusal(step, { allowedOrigins: [] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["*"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://*.f1.test"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://f1.test/api"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["not a url"] })).toBe("invalid_policy");
    expect(refusal(step, { allowedOrigins: ["https://f1.test"] })).toStartWith("invalid_step_");
    expect(refusal(step, { ...policy(), maxRedirects: 4 })).toBe("invalid_policy");
    expect(refusal(step, { ...policy(), maxResponseBytes: 9 * 1024 * 1024 })).toBe("invalid_policy");
    for (const url of ["http://{{host}}/api", `http://u@${origin.slice(7)}/api`])
      expect(refusal([replayStep(url)])).toStartWith("invalid_step_");
  });

  test("refuses a step whose check would prove nothing", () => {
    const step = [replayStep(`${origin}/api/f1/search`)];
    for (const predicate of [
      {},
      { requiredKeys: [] },
      { nonEmptyArrayPath: "rows", minArrayLength: 0 },
      { minArrayLength: 2 },
      { equals: { ok: { nested: 1 } } },
      { equals: { "a..b": 1 } },
    ])
      expect(refusal(step, policy(), predicate)).toStartWith("invalid_");
    expect(refusal([replayStep(`${origin}/api/f1/search`, { seq: 2 })])).toBe("missing_predicate");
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
      [{ q: ".." }, "param_rejected"],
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
    expect(run).toMatchObject({ ok: false, reason: "predicate_drift", detail: "rows has 1 items, not 2" });
  });

  test("a loopback origin has to be named as one", () => {
    const step = [replayStep(`${origin}/api/f1/search`)];
    expect(refusal(step, { allowedOrigins: [origin] })).toBe("invalid_policy");
  });
});

describe("plans that need a login", () => {
  const cookie = (name: string, more: object = {}) => ({
    ...{ name, value: `${name}-secret`, domain: "127.0.0.1", path: "/" },
    ...more,
  });
  const cookies = [
    cookie("sid", { expires: Date.now() / 1000 + 3600 }),
    cookie("scoped", { path: "/api/private" }),
    cookie("secure", { secure: true }),
    cookie("expired", { expires: 1 }),
    cookie("elsewhere", { domain: "example.com" }),
    cookie("other_path", { path: "/api/private2" }),
  ];
  let site: http.Server;
  let other: http.Server;
  let [at, elsewhere] = ["", ""];
  let sent: (string | undefined)[] = [];
  beforeAll(async () => {
    const serve = (label: string) =>
      http.createServer((req, res) => {
        sent.push(req.headers.cookie && `${label}: ${req.headers.cookie}`);
        const to = { "/public": "/api/private/orders", "/out": `${elsewhere}/orders` }[req.url ?? ""];
        if (to) return void res.writeHead(302, { location: to }).end();
        const isKnown = req.url !== "/ended";
        res
          .writeHead(isKnown ? 200 : 401, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: isKnown }));
      });
    [site, other] = [serve("site"), serve("other")];
    for (const server of [site, other]) await once(server.listen(0, "127.0.0.1"), "listening");
    [at = "", elsewhere = ""] = [site, other].map(
      (server) => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    );
  });
  afterAll(() => {
    site.close();
    other.close();
  });
  beforeEach(() => {
    sent = [];
  });
  const auth = () => ({ profileId: "main", cookieOrigins: [at] });
  const qualify = (path: string, change: Partial<GraduatedReadPolicy> = {}) =>
    qualifyGraduatedRead(
      { traceId: "t", steps: [replayStep(`${at}${path}`, { credentialed: true })] },
      {
        policy: { allowedOrigins: [], allowLoopbackOrigins: [at, elsewhere], auth: auth(), ...change },
        predicates: { 1: { equals: { ok: true } } },
      },
    );
  const run = (path: string, options = { cookies }, change?: Partial<GraduatedReadPolicy>) => {
    const qualified = qualify(path, change);
    if (!qualified.ok) throw new Error(qualified.reason);
    return executeGraduatedRead(qualified.plan, options);
  };

  test("name their profile and where its cookies may go", () => {
    const elsewhereOnly = { profileId: "main", cookieOrigins: [elsewhere] };
    expect(qualify("/orders", { auth: undefined })).toMatchObject({ reason: "credentialed_step" });
    expect(qualify("/orders", { auth: elsewhereOnly })).toMatchObject({ reason: "credentialed_step" });
    for (const wrong of [
      { profileId: "main", cookieOrigins: ["https://not-allowed.test"] },
      { profileId: "main", cookieOrigins: [] },
      { profileId: "../escape", cookieOrigins: [at] },
    ])
      expect(qualify("/orders", { auth: wrong })).toMatchObject({ reason: "invalid_policy" });
  });

  test("cannot be pointed at another profile, or run without one", async () => {
    const qualified = qualify("/orders");
    if (!qualified.ok) throw new Error(qualified.reason);
    const { plan } = qualified;
    const moved = { ...plan, policy: { ...plan.policy, auth: { ...auth(), profileId: "other" } } };
    expect(await executeGraduatedRead(moved, { cookies })).toMatchObject({
      reason: "plan_digest_mismatch",
      quarantine: true,
    });
    expect(await executeGraduatedRead(plan)).toMatchObject({
      reason: "auth_cookies_required",
      quarantine: false,
    });
    expect(sent).toEqual([]);
  });

  test("send only the cookies that fit each hop, and never show them", async () => {
    const results = [
      await run("/api/private/orders"),
      await run("/public", { cookies }, { maxRedirects: 1 }),
      await run("/out", { cookies }, { maxRedirects: 1 }),
      await run("/ended"),
    ];
    expect(results.map(({ ok }) => ok)).toEqual([true, true, true, false]);
    expect(results.at(-1)).toMatchObject({ reason: "status_drift", status: 401, quarantine: true });
    const both = "site: scoped=scoped-secret; sid=sid-secret";
    const one = "site: sid=sid-secret";
    expect(sent).toEqual([both, one, both, one, undefined, one]);
    expect(JSON.stringify(results)).not.toContain("-secret");
  });
});
