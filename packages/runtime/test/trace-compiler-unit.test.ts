import { describe, expect, test } from "bun:test";
import {
  type ActionEvidence,
  type ActionStep,
  attachSnapshotHelpers,
  type ObservedActionRequest,
  type SnapshotNode,
} from "@belljar/contracts";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { parseAndVerifyTrace, TraceRecorder } from "../src/trace.ts";
import {
  type CompiledStep,
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowSession,
  compileTrace,
  runCompiledWorkflow,
} from "../src/trace-compiler.ts";

const keys = generateReceiptSigningKeyPair();
const ORIGIN = "https://shop.test";
const BUTTON: SnapshotNode = { ref: "@e1", role: "button", tag: "button", name: "Load items" };

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function driftOf(error: unknown): CompiledWorkflowDrift | undefined {
  return error instanceof CompiledWorkflowDriftError ? error.drift : undefined;
}

function mockSession(evidence: ActionEvidence, urlAfter = `${ORIGIN}/`) {
  const acted: ActionStep[] = [];
  const session: CompiledWorkflowSession = {
    goto: async (url) => ({ finalUrl: url }),
    act: async (step) => {
      acted.push(step);
      return { ok: true, effect: "confirmed", url: urlAfter, evidence };
    },
    snapshot: async () =>
      attachSnapshotHelpers({
        snapshotId: 1,
        url: ORIGIN,
        title: "",
        tree: "",
        nodes: { [BUTTON.ref]: BUTTON },
        nodeCount: 1,
        interactiveCount: 1,
        diffMode: "full" as const,
        estimatedTokens: 0,
        savedTokens: 0,
        webMcpTools: [],
        snapshotMs: 0,
        capturedAtMs: 0,
      }),
  };
  return { session, acted };
}

function compileExpectedRequestWorkflow(
  requestMatched: ObservedActionRequest,
  options?: { params?: Readonly<Record<string, string>>; urlAfter?: string },
) {
  const urlAfter = options?.urlAfter ?? `${ORIGIN}/`;
  const recorder = new TraceRecorder({ principalId: "unit", startUrl: `${ORIGIN}/` });
  recorder.recordAction(
    { op: "click", target: "@e1" },
    { effect: "confirmed", url: urlAfter, evidence: { requestMatched } },
    { targetDescriptor: { role: "button", name: "Load items" } },
  );
  const trace = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
  return compileTrace(trace, options?.params ? { params: options.params } : {});
}

describe("runCompiledWorkflow expectedRequest verification", () => {
  const expected: ObservedActionRequest = { method: "GET", url: `${ORIGIN}/items`, status: 200 };

  test("fails with missing_request_evidence when zero request receipts are captured", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    const { session } = mockSession({});
    const error = await rejection(workflow.run({ session, egressPolicy: {} }));
    expect(driftOf(error)).toMatchObject({
      kind: "missing_request_evidence",
      stepIndex: 0,
      retryable: true,
      expected: { method: "GET", origin: ORIGIN, pathname: "/items", status: 200 },
    });
  });

  test("fails with request_drift when observed path does not match expected path", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    const actual: ObservedActionRequest = { method: "GET", url: `${ORIGIN}/other`, status: 200 };
    const { session } = mockSession({ requestMatched: actual });
    const error = await rejection(workflow.run({ session, egressPolicy: {} }));
    expect(driftOf(error)).toMatchObject({
      kind: "request_drift",
      stepIndex: 0,
      retryable: true,
      expected: { method: "GET", origin: ORIGIN, pathname: "/items", status: 200 },
      actual,
    });
  });

  test("fails with request_drift when observed method does not match expected method", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    const actual: ObservedActionRequest = { method: "POST", url: `${ORIGIN}/items`, status: 200 };
    const { session } = mockSession({ requestMatched: actual });
    const error = await rejection(workflow.run({ session, egressPolicy: {} }));
    expect(driftOf(error)).toMatchObject({
      kind: "request_drift",
      stepIndex: 0,
      retryable: true,
      expected: { method: "GET", origin: ORIGIN, pathname: "/items", status: 200 },
      actual,
    });
  });

  test("fails with request_drift when observed origin does not match or URL is malformed", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    for (const badUrl of ["https://other.test/items", "http://shop.test/items", "not-a-valid-url"]) {
      const actual: ObservedActionRequest = { method: "GET", url: badUrl, status: 200 };
      const { session } = mockSession({ requestMatched: actual });
      const error = await rejection(workflow.run({ session, egressPolicy: {} }));
      expect(driftOf(error)).toMatchObject({
        kind: "request_drift",
        expected: { method: "GET", origin: ORIGIN, pathname: "/items", status: 200 },
        actual,
      });
    }
  });

  test("fails with http_status_drift when method, origin, and path match but status differs", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    const actual: ObservedActionRequest = { method: "GET", url: `${ORIGIN}/items`, status: 500 };
    const { session } = mockSession({ requestMatched: actual });
    const error = await rejection(workflow.run({ session, egressPolicy: {} }));
    expect(driftOf(error)).toMatchObject({
      kind: "http_status_drift",
      stepIndex: 0,
      retryable: true,
      expectedStatus: 200,
      actualStatus: 500,
    });
  });

  test("passes when method, origin, path, and status match exactly (and ignores query/case)", async () => {
    const workflow = compileExpectedRequestWorkflow(expected);
    for (const observed of [
      { method: "GET", url: `${ORIGIN}/items`, status: 200 },
      { method: "get", url: "https://SHOP.TEST/items?page=2", status: 200 },
    ]) {
      const { session } = mockSession({ requestMatched: observed });
      const result = await workflow.run({ session, egressPolicy: {} });
      expect(result).toMatchObject({ ok: true, stepsExecuted: 1, browserStepCount: 1 });
    }
  });

  test("verifies bound parameterized paths in expectedRequest and rejects origin placeholders", async () => {
    const workflow = compileExpectedRequestWorkflow(
      { method: "GET", url: `${ORIGIN}/items/red%20shoes`, status: 200 },
      { params: { item: "red shoes" }, urlAfter: `${ORIGIN}/catalog/red%20shoes` },
    );
    expect(workflow.params).toEqual(["item"]);
    expect(workflow.steps[0]).toMatchObject({
      kind: "browser_action",
      expectedRequest: { method: "GET", origin: ORIGIN, pathname: "/items/{{item}}", status: 200 },
    });

    const ok = mockSession(
      { requestMatched: { method: "GET", url: `${ORIGIN}/items/blue%20hat`, status: 200 } },
      `${ORIGIN}/catalog/blue%20hat`,
    );
    const result = await workflow.run({
      session: ok.session,
      egressPolicy: {},
      params: { item: "blue hat" },
    });
    expect(result.ok).toBe(true);

    const stale = mockSession(
      { requestMatched: { method: "GET", url: `${ORIGIN}/items/red%20shoes`, status: 200 } },
      `${ORIGIN}/catalog/blue%20hat`,
    );
    const drift = await rejection(
      workflow.run({ session: stale.session, egressPolicy: {}, params: { item: "blue hat" } }),
    );
    expect(driftOf(drift)).toMatchObject({
      kind: "request_drift",
      expected: { method: "GET", origin: ORIGIN, pathname: "/items/blue%20hat", status: 200 },
      actual: { method: "GET", url: `${ORIGIN}/items/red%20shoes`, status: 200 },
    });

    const missingParam = mockSession({});
    const missingErr = await rejection(workflow.run({ session: missingParam.session, egressPolicy: {} }));
    expect(String(missingErr)).toContain('missing workflow param "item"');
    expect(missingParam.acted).toEqual([]);

    const hostileSteps: readonly CompiledStep[] = [
      {
        kind: "browser_action",
        seq: 1,
        step: { op: "click", target: "button.load" },
        expectedRequest: { method: "GET", origin: "https://{{host}}", pathname: "/items", status: 200 },
      },
    ];
    const hostile = mockSession({});
    const hostileErr = await rejection(
      runCompiledWorkflow(
        { traceId: "hostile", steps: hostileSteps },
        { session: hostile.session, egressPolicy: {}, params: { host: "evil.test" } },
      ),
    );
    expect(String(hostileErr)).toContain("placeholder in its origin");
    expect(hostile.acted).toEqual([]);
  });

  test("marks mutating expectedRequest drift non-retryable and allows steps without expectedRequest", async () => {
    const postWorkflow = compileExpectedRequestWorkflow({
      method: "POST",
      url: `${ORIGIN}/orders`,
      status: 201,
    });
    const postMock = mockSession({});
    const postErr = await rejection(
      postWorkflow.run({ session: postMock.session, egressPolicy: {}, onDrift: () => ({ action: "retry" }) }),
    );
    expect(driftOf(postErr)).toMatchObject({ kind: "missing_request_evidence", retryable: false });
    expect(postMock.acted).toHaveLength(1);

    const noReqStep: readonly CompiledStep[] = [
      {
        kind: "browser_action",
        seq: 1,
        step: { op: "click", target: "button.plain" },
        expectedUrlAfter: `${ORIGIN}/`,
      },
    ];
    const plain = mockSession({});
    const res = await runCompiledWorkflow(
      { traceId: "plain", steps: noReqStep },
      { session: plain.session, egressPolicy: {} },
    );
    expect(res).toMatchObject({ ok: true, stepsExecuted: 1 });
  });
});
