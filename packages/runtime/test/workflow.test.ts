// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ActionStep, EgressRefusedError, type ObservedActionRequest } from "@belljar/contracts";
import { SecretVault } from "@belljar/engine";
import { parseAndVerifyTrace, TraceVerificationError } from "../src/trace.ts";
import {
  type CompiledStep,
  CompiledWorkflowDriftError,
  type CompileTraceOptions,
  compileTrace,
  type RunCompiledWorkflowOptions,
  runCompiledWorkflow,
  TraceCompileError,
} from "../src/workflow.ts";
import { fakeSession, handmade, node, SHOP } from "./trace-fixture.ts";

const RUNTIME = resolve(import.meta.dir, "../src/index.ts");

async function failure(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("this had to fail");
}
const driftOf = async (work: Promise<unknown>) => {
  const error = await failure(work);
  if (!(error instanceof CompiledWorkflowDriftError)) throw error;
  return error.drift;
};
const codeOf = (compile: () => unknown): string => {
  try {
    compile();
  } catch (error) {
    if (error instanceof TraceCompileError) return error.code;
    throw error;
  }
  return "compiled";
};

/** The workflow of a recording in which this happened. */
async function workflowOf(
  record: (trace: ReturnType<typeof handmade>) => void,
  options?: CompileTraceOptions,
  from?: Parameters<typeof handmade>[0],
) {
  const trace = handmade(from);
  record(trace);
  return compileTrace(await trace.sign(), options);
}

describe("compiling", () => {
  test("takes what stop() returned, or a file with its signer's key, and nothing else", async () => {
    const trace = handmade();
    trace.went(`${SHOP}/`);
    trace.asked(`${SHOP}/api/items`);
    const signed = await trace.sign();
    const workflow = compileTrace(signed);
    expect(workflow).toMatchObject({
      traceId: signed.traceId,
      traceSha256: signed.sha256,
      requiresBrowser: true,
    });
    expect(workflow.steps.map(({ kind }) => kind)).toEqual(["navigate", "http_replay"]);

    // The same data read back from somewhere is not what stop() returned: its key may be anyone's.
    const copy = JSON.parse(JSON.stringify(signed));
    expect(codeOf(() => compileTrace(copy))).toBe("unpinned_trace_key");
    expect(codeOf(() => compileTrace(parseAndVerifyTrace(signed.ndjson)))).toBe("unpinned_trace_key");
    expect(codeOf(() => compileTrace(copy, { allowUnpinnedKey: true }))).toBe("compiled");
    expect(codeOf(() => compileTrace(parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem)))).toBe(
      "compiled",
    );
    const changed = { ...signed, ndjson: signed.ndjson.replace("/api/items", "/api/evil!") };
    expect(() => compileTrace(changed, { allowUnpinnedKey: true })).toThrow(TraceVerificationError);
  });

  test("leaves out what was refused, and refuses what cannot run again", async () => {
    const refused = { effect: "refused" as const, evidence: { reason: "target_not_found" } };
    const some = await workflowOf((trace) => {
      trace.went(`${SHOP}/`);
      trace.did({ op: "click", target: "@e9" }, refused);
    });
    expect(some.steps.map(({ kind }) => kind)).toEqual(["navigate"]);

    const vault = new SecretVault();
    vault.register("pw", "Tr0ub4dor&3>x", { allowedOrigins: [SHOP] });
    const codes: string[] = [];
    const only = async (step: ActionStep, name = "Password") => {
      const trace = handmade({ vault });
      trace.saw([node("@e1", "textbox", name)]);
      trace.did(step);
      const signed = await trace.sign();
      codes.push(codeOf(() => compileTrace(signed)));
    };
    await only({ op: "eval", fn: "() => 1" });
    await only({ op: "fill", target: "@e1", value: "user:Tr0ub4dor&3>x" });
    await only({ op: "click", target: "@e1" }, "Pay Tr0ub4dor&3>x");
    await only({ op: "click", target: "@e7" });
    await only({ op: "click", target: "@f1e7" });
    expect(codes).toEqual([
      ...["unsupported_step", "redacted_value", "redacted_value", "ungrounded_ref", "ungrounded_ref"],
    ]);
    const nothing = handmade();
    nothing.did({ op: "click", target: "@e9" }, refused);
    const signed = await nothing.sign();
    expect(codeOf(() => compileTrace(signed))).toBe("empty_workflow");
  });

  test("a typed secret becomes its name, and credentials leave the URLs", async () => {
    const vault = new SecretVault();
    vault.register("pw", "Tr0ub4dor&3>x", { allowedOrigins: [SHOP] });
    const { steps } = await workflowOf(
      (trace) => {
        trace.went(
          `${SHOP}/cb?code=C1&page=2#access_token=F1`,
          "https://user:p@shop.test/home?sig=S1&page=2",
        );
        trace.saw([node("@e1", "textbox", "Password")]);
        trace.did({ op: "type", target: "@e1", text: "Tr0ub4dor&3>x", snapshotId: 1 });
        trace.did({ op: "goto", url: `${SHOP}/x?api_key=K1&q=ok` }, { url: `${SHOP}/x?password=P1&q=ok` });
      },
      {},
      { vault },
    );
    expect(JSON.stringify(steps)).not.toMatch(/REDACTED/i);
    expect(steps).toEqual([
      { kind: "navigate", seq: 1, url: `${SHOP}/cb?page=2`, expectedFinalUrl: `${SHOP}/home?page=2` },
      {
        ...{ kind: "browser_action", seq: 3, expectedUrlAfter: `${SHOP}/` },
        step: { op: "type", target: "@e1", secret: "pw" },
        targetDescriptor: { role: "textbox", name: "Password" },
      },
      {
        ...{ kind: "browser_action", seq: 4, expectedUrlAfter: `${SHOP}/x?q=ok` },
        step: { op: "goto", url: `${SHOP}/x?q=ok` },
      },
    ]);
  });

  test("the module it writes holds what was recorded only as data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-workflow-"));
    try {
      const hostile = [
        "x\nglobalThis.pwned = 1;\n//",
        "x\u2028globalThis.pwned = 2;\u2028//",
        "*/ globalThis.pwned = 3; /*",
      ];
      for (const [index, traceId] of hostile.entries()) {
        const code = (await workflowOf((trace) => trace.went(`${SHOP}/`), {}, { traceId })).toTypeScript();
        expect(code).not.toMatch(/[\u2028\u2029]/);
        const file = join(dir, `workflow-${index}.ts`);
        writeFileSync(file, code.replace('"@belljar/sdk"', JSON.stringify(RUNTIME)));
        const module = await import(file);
        expect(module.TRACE_ID).toBe(traceId);
        expect(Reflect.get(globalThis, "pwned")).toBeUndefined();
        const { session, visited } = fakeSession();
        expect(await module.runCompiledTrace({ session, egressPolicy: {} })).toMatchObject({
          stepsExecuted: 1,
        });
        expect(visited).toEqual([`${SHOP}/`]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const workflow = await workflowOf((trace) => trace.went(`${SHOP}/`));
    for (const functionName of ["a\nb", "a b", "x".repeat(65), "1a", "a;b"])
      expect(codeOf(() => workflow.toTypeScript({ functionName }))).toBe("invalid_function_name");
    expect(workflow.toTypeScript({ functionName: "$buy_1" })).toContain("export function $buy_1(");
  });
});

describe("replaying in a browser", () => {
  const order: ObservedActionRequest = { method: "POST", url: `${SHOP}/api/order`, status: 201 };
  const ordering = () =>
    workflowOf((trace) => {
      trace.saw([node("@e1", "button", "Place order")]);
      trace.did(
        { op: "click", target: "@e1" },
        { url: `${SHOP}/thanks`, evidence: { requestMatched: order } },
      );
    });
  const thanked = (requestMatched?: ObservedActionRequest) => ({
    url: `${SHOP}/thanks`,
    evidence: { requestMatched },
  });
  const options = { egressPolicy: {} };

  test("an element is found by role and exact name; none or two of them stop the run before it acts", async () => {
    const workflow = await ordering();
    const moved = fakeSession(
      [node("@e1", "button", "Accept cookies"), node("@e8", "button", "Place order")],
      thanked(order),
    );
    expect(await workflow.run({ ...options, session: moved.session })).toMatchObject({
      ...{ ok: true, stepsExecuted: 1, browserStepCount: 1, httpReplayCount: 0 },
      results: [{ kind: "browser_action", effect: "confirmed", url: `${SHOP}/thanks` }],
    });
    expect(moved.acted).toEqual([{ op: "click", target: "@e8", snapshotId: 5 }]);

    const places = (...names: string[]) => names.map((name, i) => node(`@e${i + 1}`, "button", name));
    for (const [names, matches] of [
      [["Place order now"], 0],
      [["place order"], 0],
      [["Place order", "Place order"], 2],
    ] as const) {
      const { session, acted } = fakeSession(places(...names), thanked(order));
      const drift = await driftOf(workflow.run({ ...options, session }));
      expect(drift).toMatchObject({
        kind: "target_drift",
        matches,
        descriptor: { name: "Place order" },
        stepIndex: 0,
      });
      expect(acted).toEqual([]);
    }
  });

  test("a step that sent another request, landed elsewhere or was refused is not repeated", async () => {
    const workflow = await ordering();
    const wrong = (change: Partial<ObservedActionRequest>) => thanked({ ...order, ...change });
    const cases = [
      [thanked(), { kind: "missing_request_evidence" }],
      [wrong({ url: `${SHOP}/api/other` }), { kind: "request_drift" }],
      [wrong({ url: "https://other.test/api/order" }), { kind: "request_drift" }],
      [wrong({ url: "not a url" }), { kind: "request_drift" }],
      [wrong({ method: "DELETE" }), { kind: "request_drift" }],
      [wrong({ status: 500 }), { kind: "http_status_drift", expectedStatus: 201, actualStatus: 500 }],
      [
        { ...thanked(order), url: `${SHOP}/oops` },
        { kind: "url_mismatch", actual: `${SHOP}/oops` },
      ],
    ] as const;
    for (const [after, expected] of cases) {
      const { session, acted } = fakeSession([node("@e1", "button", "Place order")], after);
      expect(await driftOf(workflow.run({ ...options, session }))).toMatchObject(expected);
      expect(acted).toHaveLength(1);
    }
    // The query of a request is not part of what was recorded, and neither is how a method is written.
    const same = fakeSession(
      [node("@e1", "button", "Place order")],
      wrong({ url: `${SHOP}/api/order?v=2`, method: "post" }),
    );
    expect(await workflow.run({ ...options, session: same.session })).toMatchObject({ ok: true });

    const { session } = fakeSession([node("@e1", "button", "Place order")]);
    session.act = async () => {
      throw Object.assign(new Error("in use"), { reason: "controller_busy" });
    };
    expect(await driftOf(workflow.run({ ...options, session }))).toMatchObject({
      ...{ kind: "action_refused", reason: "controller_busy", detail: "in use" },
    });
    session.act = async () => {
      throw new Error("the browser died");
    };
    expect(String(await failure(workflow.run({ ...options, session })))).toContain("the browser died");
  });

  test("an element asked for by name is looked up in a new snapshot when none was recorded", async () => {
    const workflow = await workflowOf((trace) =>
      trace.did({ op: "click", target: { role: "button", name: "Buy" } }),
    );
    const { session, acted } = fakeSession();
    let snapshots = 0;
    const take = session.snapshot;
    session.snapshot = () => {
      snapshots += 1;
      return take();
    };
    await workflow.run({ ...options, session });
    expect(snapshots).toBe(1);
    expect(acted).toEqual([{ op: "click", target: { role: "button", name: "Buy" } }]);
  });

  test("a redirect that ends elsewhere, no session, and a secret nobody allowed stop it", async () => {
    const workflow = await workflowOf((trace) => trace.went(`${SHOP}/`));
    const { session } = fakeSession();
    session.goto = async () => ({ finalUrl: `${SHOP}/login?token=T1` });
    expect(await driftOf(workflow.run({ ...options, session }))).toMatchObject({
      ...{ kind: "url_mismatch", expected: `${SHOP}/`, actual: `${SHOP}/login?token=T1` },
    });
    expect(String(await failure(workflow.run(options)))).toContain("pass `session`");

    const steps = [
      { kind: "navigate", seq: 1, url: `${SHOP}/` },
      { kind: "browser_action", seq: 2, step: { op: "fill", target: "#pw", secret: "pw" } },
    ] as const satisfies readonly CompiledStep[];
    const guarded = fakeSession();
    const run = (forbidSecrets: boolean) =>
      runCompiledWorkflow({ traceId: "t", steps }, { ...options, session: guarded.session, forbidSecrets });
    expect(await driftOf(run(true))).toMatchObject({ reason: "secret_replay_forbidden", stepIndex: 1 });
    expect(guarded.visited).toEqual([]);
    expect(await run(false)).toMatchObject({ stepsExecuted: 2 });
  });

  test("a recording that starts on an open page says so when its first element is missing", async () => {
    const lost = async (names: string[], from: (trace: ReturnType<typeof handmade>) => void) => {
      const { session } = fakeSession(names.map((name, i) => node(`@e${i + 1}`, "button", name)));
      return String(await failure((await workflowOf(from)).run({ ...options, session })));
    };
    const click = (trace: ReturnType<typeof handmade>) => {
      trace.saw([node("@e1", "button", "Pay 4242")]);
      trace.did({ op: "click", target: "@e1" });
    };
    expect(await lost([], click)).toContain("no page load before this step");
    const other = [
      await lost(["Pay 4242", "Pay 4242"], click),
      await lost([], (trace) => {
        trace.went(`${SHOP}/`);
        click(trace);
      }),
    ];
    for (const message of other) {
      expect(message).toContain("target_drift");
      expect(message).not.toContain("no page load");
      expect(message).not.toContain("4242");
    }
  });
});

describe("parameters", () => {
  const searching = (params: CompileTraceOptions["params"]) =>
    workflowOf(
      (trace) => {
        trace.went(`${SHOP}/search?q=red%20shoes&page=1`);
        trace.saw([node("@e1", "searchbox", "Search")]);
        trace.did({ op: "fill", target: "@e1", value: "red shoes" }, { url: `${SHOP}/search?q=red+shoes` });
        trace.did(
          {
            op: "goto",
            url: `${SHOP}/items/red%20shoes`,
            expect: { urlContains: "/items/red%20shoes" },
          } as never,
          {
            url: `${SHOP}/items/red%20shoes`,
            evidence: { requestMatched: { method: "GET", url: `${SHOP}/items/red%20shoes`, status: 200 } },
          },
        );
      },
      { params },
    );

  test("take the place of a recorded value in text, paths and queries, but never of a site", async () => {
    const workflow = await searching({ query: "red shoes", host: "shop.test" });
    expect(workflow.params).toEqual(["query"]);
    const at = `${SHOP}/items/{{query}}`;
    expect(workflow.steps).toMatchObject([
      { url: `${SHOP}/search?q={{query}}&page=1`, expectedFinalUrl: `${SHOP}/search?q={{query}}&page=1` },
      { step: { value: "{{query}}" }, expectedUrlAfter: `${SHOP}/search?q={{query}}` },
      {
        step: { url: at, expect: { urlContains: "/items/{{query}}" } },
        expectedUrlAfter: at,
        expectedRequest: { origin: SHOP, pathname: "/items/{{query}}" },
      },
    ]);
    for (const params of [{ "bad name": "x" }, { q: "" }] as Record<string, string>[])
      expect(String(await failure(searching(params)))).toContain("invalid_param");
  });

  test("a run fills them in, and does not start without one", async () => {
    const { steps, traceId } = await searching({ query: "red shoes" });
    const options: RunCompiledWorkflowOptions = { egressPolicy: {}, params: { query: "blue & green" } };
    const { session, acted, visited } = fakeSession([node("@e4", "searchbox", "Search")]);
    const act = session.act;
    session.act = async (step, given) => ({
      ...(await act(step, given)),
      ...(step.op === "fill"
        ? { url: `${SHOP}/search?q=blue%20%26%20green` }
        : {
            evidence: {
              requestMatched: { method: "GET", url: `${SHOP}/items/blue%20%26%20green`, status: 200 },
            },
          }),
    });
    await runCompiledWorkflow({ traceId, steps }, { ...options, session });
    expect(visited).toEqual([`${SHOP}/search?q=blue%20%26%20green&page=1`]);
    expect(acted).toMatchObject([
      { op: "fill", target: "@e4", value: "blue & green" },
      { op: "goto", url: `${SHOP}/items/blue%20%26%20green` },
    ]);

    const fresh = fakeSession();
    const unfilled = runCompiledWorkflow({ traceId, steps }, { egressPolicy: {}, session: fresh.session });
    expect(String(await failure(unfilled))).toContain('missing workflow param "query"');
    const hostile = [{ kind: "navigate", seq: 1, url: "https://{{query}}/x" }] as const;
    await runCompiledWorkflow(
      { traceId, steps: hostile },
      { ...options, params: { query: "evil.test" }, session: fresh.session },
    );
    expect(fresh.visited).toEqual(["https://{{query}}/x"]);
  });
});

describe("replaying over plain HTTP", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";
  let other = "";
  let answer: () => Response;
  const seen: Array<{ path: string; cookie: string | null }> = [];
  const items = {
    items: [
      { id: 1, name: "Kettle", note: null },
      { id: 2, name: "Lamp", note: "new" },
    ],
    total: 2,
  };

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        seen.push({ path: pathname, cookie: req.headers.get("cookie") });
        if (pathname === "/away") return Response.redirect("http://169.254.169.254/latest");
        return answer();
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    other = `http://localhost:${server.port}`;
  });
  afterAll(() => server.stop(true));

  const reading = (path = "/api/items", credentialed = false) =>
    workflowOf(
      (trace) => trace.asked(`${origin}${path}`, { responseBody: items, authRequired: credentialed }),
      {},
      {
        recordCredentialedGets: true,
      },
    );
  const allowed = () => ({ egressPolicy: { allowLoopbackOrigins: [origin, other] } });

  test("the same shape of answer passes, and another stops the run and says what changed", async () => {
    const workflow = await reading();
    expect(workflow.requiresBrowser).toBe(false);
    const same = { items: [{ id: 3, name: "Mug", note: "x", extra: 1 }], total: 1 };
    answer = () => Response.json(same);
    expect(await workflow.run(allowed())).toMatchObject({
      httpReplayCount: 1,
      results: [{ status: 200, body: same }],
    });

    answer = () => Response.json({ items: [{ id: "3", title: "Mug" }], total: null });
    expect(await driftOf(workflow.run(allowed()))).toMatchObject({
      kind: "schema_drift",
      diffs: [
        "$.items[0].name: missing",
        "$.items[0].id: expected number, got string",
        "$.total: expected number, got null",
      ],
    });
    answer = () => new Response("<h1>Moved</h1>");
    expect(await driftOf(workflow.run(allowed()))).toMatchObject({ kind: "schema_drift" });
    answer = () => Response.json({ error: "login" }, { status: 401 });
    expect(await driftOf(workflow.run(allowed()))).toMatchObject({
      kind: "http_status_drift",
      actualStatus: 401,
    });
  });

  test("it goes only where the policy allows, redirects included", async () => {
    answer = () => Response.json(items);
    seen.length = 0;
    expect(await failure((await reading()).run({ egressPolicy: {} }))).toBeInstanceOf(EgressRefusedError);
    expect(seen).toEqual([]);
    const away = await failure((await reading("/away")).run(allowed()));
    expect(away).toMatchObject({ name: "EgressRefusedError", reason: "redirect_ssrf_private_ip_blocked" });
  });

  test("the session's cookies go along only where that was asked for", async () => {
    answer = () => Response.json(items);
    const { session } = fakeSession([], { cookie: "sid=abc" });
    const workflow = await reading("/api/orders", true);
    seen.length = 0;
    await workflow.run({ ...allowed(), session, includeSessionCookies: true, cookieOrigins: [origin] });
    expect(seen).toEqual([{ path: "/api/orders", cookie: "sid=abc" }]);

    seen.length = 0;
    for (const given of [
      {},
      { includeSessionCookies: true, cookieOrigins: [other] },
      { cookieOrigins: [origin] },
    ])
      expect(await driftOf(workflow.run({ ...allowed(), session, ...given }))).toMatchObject({
        reason: "session_cookies_required",
      });
    expect(seen).toEqual([]);
    const anonymous = await reading();
    await anonymous.run({ ...allowed(), session, includeSessionCookies: true, cookieOrigins: [other] });
    expect(seen).toEqual([{ path: "/api/items", cookie: null }]);
  });
});
