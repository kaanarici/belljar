// SPDX-License-Identifier: Apache-2.0
// Why a page did not load: what the proxy knows, and never what Chrome's own background traffic met with.
import { describe, expect, test } from "bun:test";
import type { EgressPolicy, NetworkReceipt } from "@belljar/contracts";
import { FakeChrome, fakeBroker } from "./fake-chrome.ts";

const SITE = "http://127.0.0.1:4321";
const SECURE = "https://127.0.0.1:8443";
const ABORTED = "net::ERR_ABORTED";
const NO_TUNNEL = "net::ERR_TUNNEL_CONNECTION_FAILED";

const seen = (url: string, blockedReason?: string, status = blockedReason ? 403 : 200): NetworkReceipt => ({
  ...{ requestId: "r", leaseId: "lease-1", generation: 1, method: "GET", url, resourceType: "document" },
  ...{
    origin: new URL(url).origin,
    host: new URL(url).hostname,
    allowed: !blockedReason,
    blockedReason,
    status,
  },
  ...{
    bytesSent: 0,
    bytesReceived: 0,
    startedAtMs: 0,
    durationMs: 0,
    requestHeaders: {},
    responseHeaders: {},
  },
});
const BACKGROUND = seen("https://accounts.google.com/x", "origin_not_allowed");

interface Meanwhile {
  readonly redirectsTo?: string;
  readonly hasProxy?: boolean;
  readonly status?: number;
}
/** Goes to `url`; meanwhile the proxy sees `receipts`, and Chrome gives up with `errorText`, or shows a page. */
async function fail(
  url: string,
  errorText: string,
  receipts: NetworkReceipt[],
  { redirectsTo, hasProxy, status, ...policy }: Meanwhile & EgressPolicy = {},
) {
  let tell: (receipt: NetworkReceipt) => void = () => {};
  const chrome: FakeChrome = new FakeChrome({
    "Page.navigate": () => {
      const page = chrome.request("doc", url, { type: "Document" });
      page.start();
      if (redirectsTo) chrome.request("doc", redirectsTo, { type: "Document" }).start();
      receipts.forEach(tell);
      if (status) chrome.request("doc", url, { type: "Document", status }).answer();
      return { frameId: "f-1", errorText };
    },
  });
  const broker = {
    ...fakeBroker([], hasProxy),
    onReceipt: (listener: typeof tell) => {
      tell = listener;
      return () => {};
    },
  };
  const egressPolicy = { allowLoopbackOrigins: [SITE, SECURE], ...policy };
  const control = await chrome.control({ broker: broker as never, egressPolicy });
  chrome.page = () => url;
  const { receipt } = await control.navigate(url, { waitUntil: "commit" });
  await control.close();
  return [receipt.outcome, receipt.refusalReason ?? receipt.detail];
}

describe("a page that did not load", () => {
  test("a download is no refusal, whatever Chrome's background traffic was refused", async () => {
    const pdf = `${SITE}/report.pdf`;
    expect(await fail(pdf, ABORTED, [seen(pdf), BACKGROUND])).toEqual(["source_blocked", ABORTED]);
  });

  test("the proxy's reason counts when it is about this page", async () => {
    const refused = seen(`${SITE}/secret`, "read_only_method_blocked");
    expect(await fail(`${SITE}/secret`, ABORTED, [refused, BACKGROUND])).toEqual([
      "egress_refused",
      "read_only_method_blocked",
    ]);
    expect(await fail(`${SECURE}/app`, NO_TUNNEL, [seen(SECURE, "origin_not_allowed")])).toEqual([
      "egress_refused",
      "origin_not_allowed",
    ]);
  });

  test("after a redirect it is about where the page went", async () => {
    const elsewhere = "https://offsite.invalid/landing";
    const receipts = [seen(SECURE), seen("https://offsite.invalid", "origin_blocked"), BACKGROUND];
    const policy = { redirectsTo: elsewhere, followOffsiteRedirects: true };
    expect(await fail(`${SECURE}/jump`, NO_TUNNEL, receipts, policy)).toEqual([
      "egress_refused",
      "origin_blocked",
    ]);
  });

  test("a used up budget stops every page", async () => {
    const receipts = [seen("https://cdn.invalid/big.js", "max_bytes_exceeded", 413)];
    expect(await fail(`${SITE}/page`, ABORTED, receipts)).toEqual(["egress_refused", "max_bytes_exceeded"]);
  });

  test("a proxy that fails is a failure and no refusal", async () => {
    const down = seen(`${SITE}/page`, "upstream_proxy_connect_refused", 502);
    const [outcome, detail] = await fail(`${SITE}/page`, "net::ERR_PROXY_CONNECTION_FAILED", [down]);
    expect(outcome).toBe("action_failed");
    expect(detail).toContain("upstream_proxy_connect_refused");
    const [unseen, why] = await fail(`${SECURE}/page`, NO_TUNNEL, [], { hasProxy: true });
    expect(unseen).toBe("action_failed");
    expect(why).toContain("upstream_proxy_failed");
  });

  test("a site that hangs up or cannot be reached is no refusal", async () => {
    const RESET = "net::ERR_CONNECTION_RESET";
    for (const [reason, status] of [
      ["socket hang up", 502],
      ["upstream_timeout", 504],
    ] as const)
      expect(await fail(`${SITE}/page`, RESET, [seen(`${SITE}/page`, reason, status)])).toEqual([
        "source_blocked",
        `${RESET}: ${reason}`,
      ]);
    const refused = seen(SECURE, "connect ECONNREFUSED", 502);
    expect(await fail(`${SECURE}/page`, NO_TUNNEL, [refused])).toEqual([
      "source_blocked",
      `${NO_TUNNEL}: connect ECONNREFUSED`,
    ]);
  });

  test("a page that the proxy wrote itself is not the site's", async () => {
    const page = `${SITE}/page`;
    const wrote = (reason?: string, status = 502, origin = page) =>
      fail(page, "", [seen(origin, reason, status)], { status });
    expect(await wrote("connect ECONNREFUSED")).toEqual([
      "source_blocked",
      "upstream_error: connect ECONNREFUSED",
    ]);
    expect(await wrote("upstream_proxy_auth_failed")).toEqual([
      "action_failed",
      "upstream_proxy_failed: upstream_proxy_auth_failed (upstream_error)",
    ]);
    expect(await wrote("ssrf_private_ip_blocked", 403)).toEqual([
      "egress_refused",
      "ssrf_private_ip_blocked",
    ]);
    // A site may well answer so itself, while something else fails.
    expect(await wrote(undefined)).toEqual(["ok", undefined]);
    expect(await wrote("connect ECONNREFUSED", 502, "https://ads.test/x")).toEqual(["ok", undefined]);
  });

  test("a page that sends itself elsewhere while it loads is refused, unless that is allowed", async () => {
    const goTo = async (from: string, to: string, policy: EgressPolicy = {}) => {
      const chrome = new FakeChrome({ "Page.navigate": { frameId: "f-1" } });
      chrome.page = () => to;
      const egressPolicy = { allowLoopbackOrigins: [SITE, SECURE, "http://127.0.0.1"], ...policy };
      const control = await chrome.control({ egressPolicy });
      const { receipt } = await control.navigate(from, { waitUntil: "commit" });
      return receipt.refusalReason ?? receipt.outcome;
    };
    expect(await goTo(SITE, `${SECURE}/landing`)).toBe("offsite_redirect_blocked");
    expect(await goTo(SITE, `${SECURE}/landing`, { followOffsiteRedirects: true })).toBe("ok");
    // Chrome tries HTTPS first by itself. That is still the site that was asked for.
    expect(await goTo("http://127.0.0.1", "https://127.0.0.1/")).toBe("ok");
    expect(await goTo(SECURE, SECURE.replace("https", "http"))).toBe("offsite_redirect_blocked");
    // It also shows pages of its own, for example instead of a site without HTTPS.
    expect(await goTo(SITE, "chrome-error://chromewebdata/")).toBe("source_blocked");
  });
});
