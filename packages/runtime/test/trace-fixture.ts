// SPDX-License-Identifier: Apache-2.0
// Recordings and sessions made by hand, for tests that need no browser.
import {
  type ActionEvidence,
  type ActionStep,
  type ActReceipt,
  attachSnapshotHelpers,
  type CapturedApiExchange,
  type PageSnapshot,
  type SecretResolver,
  type SnapshotNode,
} from "@belljar/contracts";
import { type SessionTraceOptions, SessionTracer, signedTrace } from "../src/trace.ts";
import type { CompiledWorkflowSession } from "../src/workflow.ts";

export const SHOP = "https://shop.test";

export const node = (ref: string, role: string, name?: string): SnapshotNode => ({
  ref,
  role,
  tag: role,
  name,
});

export const pageWith = (nodes: readonly SnapshotNode[], page: Partial<PageSnapshot> = {}): PageSnapshot =>
  attachSnapshotHelpers({
    ...{ snapshotId: 1, url: `${SHOP}/`, title: "", tree: "", diffMode: "full", webMcpTools: [] },
    ...{ nodes: Object.fromEntries(nodes.map((one) => [one.ref, one])), nodeCount: nodes.length },
    ...{ interactiveCount: nodes.length, estimatedTokens: 0, savedTokens: 0, snapshotMs: 0, capturedAtMs: 0 },
    ...page,
  });

/** A recording of whatever the test says happened. */
export function handmade({
  startUrl = `${SHOP}/`,
  vault,
  ...options
}: SessionTraceOptions & { startUrl?: string; vault?: SecretResolver } = {}) {
  const exchanges: CapturedApiExchange[] = [];
  let dropped = 0;
  const tracer = new SessionTracer({
    getExchangeCount: () => 0,
    waitForInFlightApiRequests: async () => {},
    getApiExchangesSince: (cursor: number) => {
      const since = { exchanges: exchanges.slice(cursor), nextCursor: exchanges.length, dropped };
      dropped = 0;
      return since;
    },
  } as never);
  tracer.start(options, { principalId: "p1", startUrl, vault });
  return {
    tracer,
    went: (url: string, finalUrl = url) => tracer.navigated(url, finalUrl, 200),
    saw: (nodes: readonly SnapshotNode[], page?: Partial<PageSnapshot>) => tracer.saw(pageWith(nodes, page)),
    did: (step: ActionStep, receipt: Partial<ActReceipt> = {}) =>
      tracer.acted(step, { effect: "confirmed", url: `${SHOP}/`, evidence: {}, ...receipt }),
    asked(url: string, answer: Partial<CapturedApiExchange> = {}) {
      const { origin, pathname } = new URL(url);
      exchanges.push({
        ...{ requestId: "r", method: "GET", url, origin, pathname, queryParams: {}, status: 200 },
        ...{ contentType: "application/json", requestHeaders: {}, responseHeaders: {}, responseBytes: 0 },
        ...{ durationMs: 1, authRequired: false, capturedAtMs: 0, responseBody: { ok: true }, ...answer },
      });
      tracer.flush();
    },
    lost(count: number) {
      dropped = count;
      tracer.flush();
    },
    async sign(privateKeyPem?: string) {
      const { file, summary } = await tracer.stop(privateKeyPem);
      return signedTrace(new TextDecoder().decode(file), summary);
    },
  };
}

/** A session on a page with these elements, which notes what it is told and answers `after`. */
export function fakeSession(
  nodes: readonly SnapshotNode[] = [],
  after: { url?: string; evidence?: ActionEvidence; cookie?: string } = {},
) {
  const acted: ActionStep[] = [];
  const visited: string[] = [];
  const { url = `${SHOP}/`, evidence = {}, cookie } = after;
  const session: CompiledWorkflowSession = {
    goto: async (to) => {
      visited.push(to);
      return { finalUrl: to };
    },
    act: async (step) => {
      acted.push(step);
      return { ok: true, effect: "confirmed", url: step.op === "goto" ? step.url : url, evidence };
    },
    snapshot: async () => pageWith(nodes, { snapshotId: 5 }),
    cookieHeader: async () => cookie,
  };
  return { session, acted, visited };
}
