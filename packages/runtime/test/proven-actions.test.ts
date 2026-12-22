import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import * as dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import {
  decodeOpRequest,
  EgressRefusedError,
  type ExportedApiEndpoint,
  wireJsonReplacer,
} from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { replayApiEndpoint } from "../src/index.ts";
import { LiveViewerLimitError, MAX_LIVE_VIEWERS, renderLiveViewPage } from "../src/live-view.ts";
import { RuntimeSession } from "../src/session.ts";

// `pinned.belljar.test` only resolves through the egress validator's DNS; any client re-resolution fails.
const realLookup = dns.lookup;
const PINNED_HOST = "pinned.belljar.test";
mock.module("node:dns/promises", () => ({
  ...dns,
  lookup: (host: string, options: { all: true }) =>
    host === PINNED_HOST ? Promise.resolve([{ address: "127.0.0.1", family: 4 }]) : realLookup(host, options),
}));

async function listen(handler: http.RequestListener): Promise<{ srv: http.Server; origin: string }> {
  const srv = http.createServer(handler);
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  return { srv, origin: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

function page(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><body>${body}</body></html>`);
}

function endpoint(sampleUrl: string): ExportedApiEndpoint {
  const url = new URL(sampleUrl);
  return {
    id: "ep_1",
    method: "GET",
    urlTemplate: `${url.origin}${url.pathname}`,
    origin: url.origin,
    sampleUrl,
    pathParams: [],
    queryParams: {},
    responseSchema: { type: "object" },
    contentType: "application/json",
    authRequired: false,
    statusCodes: [200],
    sampleCount: 1,
    replayHeaders: { accept: "application/json" },
  };
}

describe("network-proven actions", () => {
  let tracker: { srv: http.Server; origin: string };
  let app: { srv: http.Server; origin: string };
  let provider: LocalLeaseProvider;
  let session: RuntimeSession;
  let end: () => Promise<void>;

  beforeAll(async () => {
    tracker = await listen((_req, res) => json(res, 200, { ok: true }));
    app = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/beacon") {
        page(
          res,
          `<button id="b" onclick="navigator.sendBeacon('${tracker.origin}/collect', 'e=click');
            fetch('${tracker.origin}/g/collect?v=2', { method: 'POST', mode: 'no-cors', keepalive: true })">Track</button>`,
        );
      } else if (url.pathname === "/optimistic") {
        page(
          res,
          `<ul id="list"></ul><button id="save" onclick="
            const li = document.createElement('li'); li.textContent = 'Saved!';
            document.getElementById('list').append(li);
            fetch('/api/save', { method: 'POST', body: '{}' }).then((r) => { if (!r.ok) li.remove(); });">Save</button>`,
        );
      } else if (url.pathname === "/order") {
        const target = url.searchParams.get("to") ?? "/api/order";
        page(
          res,
          `<p id="s"></p><button id="order" onclick="
            document.getElementById('s').textContent = 'Placing...';
            fetch('${target}', { method: 'POST', body: '{}' }).then(() => {});">Order</button>`,
        );
      } else if (url.pathname === "/events") {
        page(
          res,
          `<p id="s"></p><button id="send" onclick="
            document.getElementById('s').textContent = 'Sending...';
            fetch('${tracker.origin}/events', { method: 'POST', mode: 'no-cors', body: 'x' });">Send</button>`,
        );
      } else if (url.pathname === "/api/save") {
        json(res, 422, { error: "invalid" });
      } else if (url.pathname === "/api/order") {
        const status = url.searchParams.get("mode") === "conflict" ? 409 : 201;
        json(res, status, { id: 7 });
      } else if (url.pathname === "/api/cart") {
        json(res, 200, { items: [] });
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const deadline = Date.now() + 60_000;
    const pending = await provider.acquire(
      {
        principalId: "proven-actions",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [app.origin, tracker.origin] },
        deadlineMs: deadline,
      },
      "req-proven-actions",
      deadline,
    );
    if (!pending.ok) throw new Error("lease acquisition failed");
    const { lease, controlToken } = await provider.ready(pending);
    session = new RuntimeSession(await provider.openControl(lease, "full", { token: controlToken.token }));
    end = async () => {
      await session.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    };
  });

  afterAll(async () => {
    await end?.();
    await provider?.close();
    for (const s of [app, tracker]) await new Promise<void>((r) => s?.srv.close(() => r()));
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("third-party beacon/analytics-only click is not confirmed", async () => {
    await session.goto(`${app.origin}/beacon`, { waitUntil: "load" });
    const r = await session.act({ op: "click", target: "#b" }, { settleMaxMs: 800 });
    expect(r.effect).toBe("unverifiable");
    expect(r.outcome).toBe("action_unknown_after_dispatch");
    expect(r.evidence.domMutated).toBe(false);
  });

  test("optimistic DOM update whose backing POST returns 422 is downgraded with serverRejected", async () => {
    await session.goto(`${app.origin}/optimistic`, { waitUntil: "load" });
    const r = await session.act({ op: "click", target: "#save" });
    expect(r.evidence.domMutated).toBe(true);
    expect(r.effect).toBe("partial");
    expect(r.evidence.reason).toBe("server_rejected");
    expect(r.evidence.serverRejected).toMatchObject({ method: "POST", status: 422 });
    expect(r.evidence.serverRejected?.url).toContain("/api/save");
  });

  const orderExpect = { request: { method: "POST", path: "/api/order", status: "2xx" as const } };

  test("expect: matching 201 confirms with requestMatched", async () => {
    await session.goto(`${app.origin}/order`, { waitUntil: "load" });
    const r = await session.act({ op: "click", target: "#order", expect: orderExpect });
    expect(r.ok).toBe(true);
    expect(r.effect).toBe("confirmed");
    expect(r.evidence.requestMatched).toMatchObject({ method: "POST", status: 201 });
  });

  test("expect: matching path returning 409 fails with server_rejected", async () => {
    await session.goto(`${app.origin}/order?to=${encodeURIComponent("/api/order?mode=conflict")}`, {
      waitUntil: "load",
    });
    const r = await session.act({ op: "click", target: "#order" }, { expect: orderExpect });
    expect(r.ok).toBe(false);
    expect(r.outcome).toBe("action_failed");
    expect(r.effect).not.toBe("confirmed");
    expect(r.evidence.reason).toBe("server_rejected");
    expect(r.evidence.serverRejected).toMatchObject({ method: "POST", status: 409 });
  });

  test("expect: wrong endpoint fails with expect_unmet and reports the closest request", async () => {
    await session.goto(`${app.origin}/order?to=/api/cart`, { waitUntil: "load" });
    const r = await session.act({ op: "click", target: "#order", expect: orderExpect }, { settleMaxMs: 600 });
    expect(r.ok).toBe(false);
    expect(r.effect).not.toBe("confirmed");
    expect(r.evidence.reason).toBe("expect_unmet");
    expect(r.evidence.expectMiss?.expected).toContain("POST /api/order 2xx");
    expect(r.evidence.expectMiss?.closestRequest).toMatchObject({ method: "POST", status: 200 });
    expect(r.evidence.expectMiss?.closestRequest?.url).toContain("/api/cart");
  });

  test("explicit expect matches a cross-origin /events write the telemetry heuristic ignores", async () => {
    await session.goto(`${app.origin}/events`, { waitUntil: "load" });
    const r = await session.act({
      op: "click",
      target: "#send",
      expect: { request: { method: "POST", origin: tracker.origin, path: "/events" } },
    });
    expect(r.evidence.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.effect).toBe("confirmed");
    expect(r.evidence.requestMatched?.url).toBe(`${tracker.origin}/events`);
  });

  test("RegExp expect.request.path matches locally and in its wire form", async () => {
    const wire = JSON.parse(
      JSON.stringify({ expect: { request: { method: "POST", path: /^\/API\/ORDER$/i } } }, wireJsonReplacer),
    );
    expect(wire.expect.request).toEqual({ method: "POST", pathPattern: "^\\/API\\/ORDER$", pathFlags: "i" });
    for (const request of [{ method: "POST", path: /^\/API\/ORDER$/i }, wire.expect.request]) {
      await session.goto(`${app.origin}/order`, { waitUntil: "load" });
      const r = await session.act({ op: "click", target: "#order", expect: { request } });
      expect(r.effect).toBe("confirmed");
      expect(r.evidence.requestMatched).toMatchObject({ method: "POST", status: 201 });
    }
  });

  test("live view caps viewers, stops the screencast with the last viewer, and restarts cleanly", async () => {
    await session.goto(`${app.origin}/order`, { waitUntil: "load" });
    const frames: string[] = [];
    const sink = { write: (chunk: string) => void frames.push(chunk), end: () => {} };
    const viewers = [];
    for (let i = 0; i < MAX_LIVE_VIEWERS; i++) {
      viewers.push(await session.addLiveViewer(sink, { ttlMs: 30_000, tokenId: `t${i}` }));
    }
    expect(session.liveViewStatus).toEqual({ viewers: MAX_LIVE_VIEWERS, streaming: true });
    await expect(session.addLiveViewer(sink, { ttlMs: 30_000, tokenId: "over" })).rejects.toBeInstanceOf(
      LiveViewerLimitError,
    );
    for (const v of viewers) v.remove();
    expect(session.liveViewStatus).toEqual({ viewers: 0, streaming: false });

    frames.length = 0;
    const again = await session.addLiveViewer(sink, { ttlMs: 30_000, tokenId: "again" });
    expect(session.liveViewStatus).toEqual({ viewers: 1, streaming: true });
    const deadline = Date.now() + 5_000;
    while (!frames.some((f) => f.startsWith("event: frame")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(frames.some((f) => f.startsWith("event: frame"))).toBe(true);
    again.remove();
    expect(session.liveViewStatus.streaming).toBe(false);
  });
});

describe("live view page", () => {
  test("the emitted viewer script parses and strips a trailing slash", () => {
    const html = renderLiveViewPage("n0nce");
    const body = /<script nonce="n0nce">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(body.length).toBeGreaterThan(100);
    expect(() => new Function(body)).not.toThrow();
    expect(body).toContain('location.pathname.replace(/\\/$/, "")');
  });
});

describe("expectation wire decoding", () => {
  const act = (request: unknown) =>
    decodeOpRequest({ op: "act", args: { step: { op: "click", target: "#x", expect: { request } } } });

  test("rejects a RegExp that JSON flattened to {} and oversized or invalid patterns", () => {
    expect(act({ path: {} })).toEqual({ ok: false, reason: "invalid_expect_path" });
    expect(act({ pathPattern: "a".repeat(501) })).toEqual({
      ok: false,
      reason: "invalid_expect_path_pattern",
    });
    expect(act({ pathPattern: "(" })).toEqual({ ok: false, reason: "invalid_expect_path_pattern" });
    expect(act({ pathPattern: "^/api", pathFlags: "i" }).ok).toBe(true);
    expect(act({ path: "/api" }).ok).toBe(true);
    const run = decodeOpRequest({
      op: "run",
      args: { steps: [{ op: "click", target: "#x" }], options: { expect: { request: { path: {} } } } },
    });
    expect(run).toEqual({ ok: false, reason: "invalid_expect_path" });
  });
});

describe("replayApiEndpoint egress", () => {
  test("refuses cloud metadata, private, and loopback targets by default", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/api",
      "http://192.168.1.1/api",
      "http://127.0.0.1:9/api",
      "http://[::1]:9/api",
    ]) {
      const err = await replayApiEndpoint(endpoint(url)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EgressRefusedError);
      expect((err as EgressRefusedError).reason).toBe("ssrf_private_ip_blocked");
    }
  });

  test("re-validates every redirect hop and refuses a hop to cloud metadata", async () => {
    const other = await listen((_req, res) => json(res, 200, { other: true }));
    const { srv, origin } = await listen((req, res) => {
      const to = { "/meta": "http://169.254.169.254/latest/meta-data/", "/off": `${other.origin}/x` }[
        req.url ?? ""
      ];
      if (to) {
        res.writeHead(302, { location: to });
        res.end();
      } else if (req.url === "/hop") {
        res.writeHead(302, { location: "/final" });
        res.end();
      } else {
        json(res, 200, { final: true });
      }
    });
    try {
      const egressPolicy = { allowPublicInternet: true, allowLoopbackOrigins: [origin] };
      const ok = await replayApiEndpoint<{ final: boolean }>(endpoint(`${origin}/hop`), { egressPolicy });
      expect(ok.body.final).toBe(true);
      expect(ok.url).toBe(`${origin}/final`);

      for (const [path, reason] of [
        ["/meta", "ssrf_private_ip_blocked"],
        ["/off", "ssrf_private_ip_blocked"],
      ] as const) {
        const err = await replayApiEndpoint(endpoint(`${origin}${path}`), { egressPolicy }).catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EgressRefusedError);
        expect((err as EgressRefusedError).reason).toBe(reason);
      }
    } finally {
      for (const s of [srv, other.srv]) await new Promise<void>((r) => s.close(() => r()));
    }
  });

  test("strips every caller header that may hold a credential on a cross-origin redirect only", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const other = await listen((req, res) => {
      seen.push(req.headers);
      json(res, 200, { other: true });
    });
    const { srv, origin } = await listen((req, res) => {
      if (req.url === "/cross") {
        res.writeHead(302, { location: `${other.origin}/x` });
        res.end();
      } else if (req.url === "/same") {
        res.writeHead(302, { location: "/final" });
        res.end();
      } else {
        seen.push(req.headers);
        json(res, 200, { final: true });
      }
    });
    try {
      const egressPolicy = { allowLoopbackOrigins: [origin, other.origin] };
      const headers = {
        Authorization: "Bearer secret",
        Cookie: "sid=abc",
        "Proxy-Authorization": "Basic x",
        "X-Api-Key": "key",
      };
      await replayApiEndpoint(endpoint(`${origin}/same`), { egressPolicy, headers });
      expect(seen.at(-1)).toMatchObject({
        authorization: "Bearer secret",
        cookie: "sid=abc",
        "x-api-key": "key",
      });
      const crossed = await replayApiEndpoint<{ other: boolean }>(endpoint(`${origin}/cross`), {
        egressPolicy,
        headers,
      });
      expect(crossed.body.other).toBe(true);
      const last = seen.at(-1) ?? {};
      expect(last.authorization).toBeUndefined();
      expect(last.cookie).toBeUndefined();
      expect(last["proxy-authorization"]).toBeUndefined();
      expect(last["x-api-key"]).toBeUndefined();
      expect(last.accept).toBe("application/json");

      const hits = seen.length;
      const strict = { ...egressPolicy, followOffsiteRedirects: false };
      const refused = await replayApiEndpoint(endpoint(`${origin}/cross`), { egressPolicy: strict }).catch(
        (e: unknown) => e,
      );
      expect((refused as EgressRefusedError).reason).toBe("offsite_redirect_blocked");
      expect(seen).toHaveLength(hits);
    } finally {
      for (const s of [srv, other.srv]) await new Promise<void>((r) => s.close(() => r()));
    }
  });

  test("connects to the validated IP without re-resolving DNS", async () => {
    let host: string | undefined;
    const { srv, origin } = await listen((req, res) => {
      host = req.headers.host;
      json(res, 200, { pinned: true });
    });
    const port = new URL(origin).port;
    const url = `http://${PINNED_HOST}:${port}/api`;
    try {
      const refused = await replayApiEndpoint(endpoint(url)).catch((e: unknown) => e);
      expect((refused as EgressRefusedError).reason).toBe("ssrf_private_ip_blocked");
      const ok = await replayApiEndpoint<{ pinned: boolean }>(endpoint(url), {
        egressPolicy: { allowPublicInternet: true, allowPrivateIps: true },
      });
      expect(ok.body.pinned).toBe(true);
      expect(host).toBe(`${PINNED_HOST}:${port}`);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
