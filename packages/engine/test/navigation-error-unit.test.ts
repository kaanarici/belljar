// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type * as Contracts from "@belljar/contracts";
import { type NavigationState, navigate } from "../src/navigation.ts";

function makeNavigationState(params: {
  errorText: string;
  receiptsAfterDispatch: Contracts.NetworkReceipt[];
  egressPolicy?: Contracts.EgressPolicy;
  hasUpstreamProxy?: boolean;
  redirectedTo?: string[];
}): NavigationState {
  const receipts: Contracts.NetworkReceipt[] = [];
  const tab = { targetId: "t-1", sessionId: "s-1", epoch: 1, navSeq: 1 };
  return {
    cdp: {
      isClosed: false,
      waitForEvent: () => new Promise(() => {}),
      send: async (method: string) => {
        if (method === "Page.navigate") {
          receipts.push(...params.receiptsAfterDispatch);
          return { frameId: "f-1", errorText: params.errorText };
        }
        return {};
      },
    } as unknown as NavigationState["cdp"],
    closed: false,
    closing: false,
    ticket: () => tab,
    deadlineMs: Date.now() + 60_000,
    egressPolicy: params.egressPolicy ?? { allowLoopbackOrigins: ["http://127.0.0.1:4321"] },
    broker: {
      hasUpstreamProxy: params.hasUpstreamProxy ?? false,
      getReceipts: () => receipts,
    } as unknown as NavigationState["broker"],
    leaseId: "lease-nav-unit",
    generation: 1,
    lastMainDocumentHeaders: undefined,
    lastMainDocumentStatus: undefined,
    ensureOpen: () => {},
    assertMutationAllowed: () => {},
    beginNavigation: () => tab,
    setMainFrame: () => {},
    blockedRedirectFor: () => undefined,
    redirectedTo: () => new Set(params.redirectedTo),
    isCurrent: () => true,
    evalInternalReadOnly: (async () => "about:blank") as NavigationState["evalInternalReadOnly"],
    recordTerminalOutcome: () => {},
  };
}

function receipt(overrides: Partial<Contracts.NetworkReceipt>): Contracts.NetworkReceipt {
  const url = overrides.url ?? "http://127.0.0.1:4321/report.pdf";
  const parsed = new URL(url);
  return {
    requestId: "req-1",
    leaseId: "lease-nav-unit",
    generation: 1,
    method: "GET",
    url,
    origin: parsed.origin,
    host: parsed.hostname,
    resourceType: "document",
    allowed: true,
    status: 200,
    bytesSent: 0,
    bytesReceived: 128,
    startedAtMs: Date.now(),
    durationMs: 1,
    requestHeaders: {},
    responseHeaders: {},
    ...overrides,
  };
}

describe("navigate() error attribution", () => {
  test("ignores unrelated Chrome background 403s when an allowed PDF navigation aborts (even after same-origin 301)", async () => {
    const direct = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      receiptsAfterDispatch: [
        receipt({ url: "http://127.0.0.1:4321/report.pdf", allowed: true, status: 200 }),
        receipt({
          method: "CONNECT",
          url: "https://accounts.google.com",
          allowed: false,
          status: 403,
          blockedReason: "origin_not_allowed",
        }),
      ],
    });
    expect((await navigate(direct, "http://127.0.0.1:4321/report.pdf")).receipt).toMatchObject({
      outcome: "source_blocked",
      detail: "net::ERR_ABORTED",
    });

    const redirectedDownload = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      receiptsAfterDispatch: [
        receipt({
          url: "http://127.0.0.1:4321/download",
          allowed: true,
          status: 301,
          responseHeaders: { location: "/report.pdf" },
        }),
        receipt({ url: "http://127.0.0.1:4321/report.pdf", allowed: true, status: 200 }),
        receipt({
          method: "CONNECT",
          url: "https://accounts.google.com",
          allowed: false,
          status: 403,
          blockedReason: "origin_not_allowed",
        }),
      ],
    });
    expect((await navigate(redirectedDownload, "http://127.0.0.1:4321/download")).receipt).toMatchObject({
      outcome: "source_blocked",
      detail: "net::ERR_ABORTED",
    });
  });

  test("reports egress_refused for same-origin 403, HTTPS CONNECT 403, offsite_redirect_blocked, allowed-Location redirect 403, and 413 budget", async () => {
    const sameOrigin403 = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      receiptsAfterDispatch: [
        receipt({
          url: "http://127.0.0.1:4321/secret",
          allowed: false,
          status: 403,
          blockedReason: "read_only_method_blocked",
        }),
      ],
    });
    expect((await navigate(sameOrigin403, "http://127.0.0.1:4321/secret")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "read_only_method_blocked",
    });

    const httpsConnect403 = makeNavigationState({
      errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
      egressPolicy: { allowLoopbackOrigins: ["https://127.0.0.1:8443"] },
      receiptsAfterDispatch: [
        receipt({
          method: "CONNECT",
          url: "https://127.0.0.1:8443",
          allowed: false,
          status: 403,
          blockedReason: "origin_not_allowed",
        }),
      ],
    });
    expect((await navigate(httpsConnect403, "https://127.0.0.1:8443/app")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "origin_not_allowed",
    });

    const offsiteBlocked = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      receiptsAfterDispatch: [
        receipt({
          url: "http://127.0.0.1:4321/jump",
          allowed: false,
          status: 403,
          blockedReason: "offsite_redirect_blocked",
        }),
      ],
    });
    expect((await navigate(offsiteBlocked, "http://127.0.0.1:4321/jump")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "offsite_redirect_blocked",
    });

    const locationTargetRefused = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      egressPolicy: {
        allowLoopbackOrigins: ["http://127.0.0.1:4321"],
        followOffsiteRedirects: true,
      },
      receiptsAfterDispatch: [
        receipt({
          url: "http://127.0.0.1:4321/jump",
          allowed: true,
          status: 302,
          responseHeaders: { Location: "http://disallowed.invalid/landing" },
        }),
        receipt({
          url: "http://disallowed.invalid/landing",
          allowed: false,
          status: 403,
          blockedReason: "origin_not_allowed",
        }),
      ],
    });
    expect((await navigate(locationTargetRefused, "http://127.0.0.1:4321/jump")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "redirect_origin_not_allowed",
    });

    const budget413 = makeNavigationState({
      errorText: "net::ERR_ABORTED",
      receiptsAfterDispatch: [
        receipt({
          url: "https://cdn.other.invalid/big.js",
          allowed: false,
          status: 413,
          blockedReason: "max_bytes_exceeded",
        }),
      ],
    });
    expect((await navigate(budget413, "http://127.0.0.1:4321/report.pdf")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "max_bytes_exceeded",
    });
  });

  test("prefers attempt-origin refusal over background 403 on followOffsiteRedirects tunnel errors, and reports upstream_proxy failures", async () => {
    const tunnelWithAttempt403 = makeNavigationState({
      errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
      egressPolicy: { allowLoopbackOrigins: ["https://127.0.0.1:8443"], followOffsiteRedirects: true },
      receiptsAfterDispatch: [
        receipt({
          method: "CONNECT",
          url: "https://127.0.0.1:8443",
          allowed: false,
          status: 403,
          blockedReason: "read_only_method_blocked",
        }),
        receipt({
          method: "CONNECT",
          url: "https://accounts.google.com",
          allowed: false,
          status: 403,
          blockedReason: "origin_not_allowed",
        }),
      ],
    });
    expect((await navigate(tunnelWithAttempt403, "https://127.0.0.1:8443/app")).receipt).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "read_only_method_blocked",
    });

    const redirectedAway = (redirectedTo: string[]) =>
      makeNavigationState({
        redirectedTo,
        errorText: "net::ERR_TUNNEL_CONNECTION_FAILED",
        egressPolicy: { allowLoopbackOrigins: ["https://127.0.0.1:8443"] },
        receiptsAfterDispatch: [
          receipt({ method: "CONNECT", url: "https://127.0.0.1:8443", allowed: true, status: 200 }),
          receipt({
            method: "CONNECT",
            url: "https://offsite.invalid",
            allowed: false,
            status: 403,
            blockedReason: "origin_not_allowed",
          }),
        ],
      });
    expect(
      (await navigate(redirectedAway(["https://offsite.invalid"]), "https://127.0.0.1:8443/redirect"))
        .receipt,
    ).toMatchObject({
      outcome: "egress_refused",
      refusalReason: "redirect_origin_not_allowed",
    });
    // With no redirect there, that refusal was Chrome's own traffic: the site itself failed.
    expect((await navigate(redirectedAway([]), "https://127.0.0.1:8443/redirect")).receipt).toMatchObject({
      outcome: "source_blocked",
      detail: "net::ERR_TUNNEL_CONNECTION_FAILED",
    });

    const upstreamFail = makeNavigationState({
      errorText: "net::ERR_PROXY_CONNECTION_FAILED",
      hasUpstreamProxy: true,
      receiptsAfterDispatch: [
        receipt({
          url: "http://127.0.0.1:4321/page",
          allowed: false,
          status: 502,
          blockedReason: "upstream_proxy_connect_refused",
        }),
      ],
    });
    const upstreamRes = await navigate(upstreamFail, "http://127.0.0.1:4321/page");
    expect(upstreamRes.receipt.outcome).toBe("action_failed");
    expect(upstreamRes.receipt.detail).toContain("upstream_proxy_connect_refused");
  });
});
