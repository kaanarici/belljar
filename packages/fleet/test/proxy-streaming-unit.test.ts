// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import { forwardLeaseRequest } from "../src/proxy.ts";

const HANDLE = "h_public";
const DAEMON_LEASE = "lease_daemon";
const GRANT = "Bearer belljar_g1_token";
const encoder = new TextEncoder();

interface Call {
  url: string;
  method: string;
}

function forward(
  method: string,
  subPath: string,
  upstream: (call: Call) => Response,
  options: { bootEpochChanged?: boolean; body?: string } = {},
) {
  const calls: Call[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET" };
    calls.push(call);
    return upstream(call);
  }) as typeof globalThis.fetch;
  const req = new Request(`http://router.test/v1/leases/${HANDLE}${subPath}`, {
    method,
    headers: { authorization: GRANT, "content-type": "application/json" },
    ...(options.body ? { body: options.body } : {}),
  });
  const response = forwardLeaseRequest({
    req,
    url: new URL(req.url),
    requestId: "req-1",
    handle: HANDLE,
    subPath,
    owner: { origin: new URL("http://node.test:9000"), leaseId: DAEMON_LEASE },
    daemonAuth: null,
    bootEpochChanged: options.bootEpochChanged ?? false,
    maxBodyBytes: 1024 * 1024,
    fetch: fakeFetch,
    publicOrigin: () => new URL("https://router.example"),
  });
  return { response, calls };
}

/** An upstream body that sends one chunk, then stays open until `release()`. */
function heldStream() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('{"value":'));
      await held;
      controller.enqueue(encoder.encode('"done"}'));
      controller.close();
    },
  });
  return { body, release };
}

const within = <T>(p: Promise<T>, ms = 1_000): Promise<T> =>
  Promise.race([p, Bun.sleep(ms).then(() => Promise.reject(new Error("timed out: response was buffered")))]);

for (const [method, subPath] of [
  ["POST", "/ops"],
  ["GET", "/status"],
] as const) {
  test(`${method} ${subPath} streams the upstream body before it closes`, async () => {
    const upstream = heldStream();
    const { response, calls } = forward(
      method,
      subPath,
      () =>
        new Response(upstream.body, {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "x-request-id": "up-1" },
        }),
      method === "POST" ? { body: '{"op":"tabList","args":{}}' } : {},
    );
    const res = await within(response);
    expect(calls[0]?.url).toBe(`http://node.test:9000/v1/leases/${DAEMON_LEASE}${subPath}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("up-1");
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("content-length")).toBeNull();
    const reader = res.body?.getReader();
    if (!reader) throw new Error("expected a streamed body");
    const first = await within(reader.read());
    expect(new TextDecoder().decode(first.value)).toBe('{"value":');
    upstream.release();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe('"done"}');
    expect((await reader.read()).done).toBe(true);
  });
}

test("DELETE and error statuses pass through with their bodies; 204 stays empty", async () => {
  const del = await forward("DELETE", "", () => Response.json({ ended: true })).response;
  expect(await del.json()).toEqual({ ended: true });
  const err = await forward("GET", "/status", () =>
    Response.json({ error: { code: "forbidden" } }, { status: 403 }),
  ).response;
  expect(err.status).toBe(403);
  expect(await err.json()).toEqual({ error: { code: "forbidden" } });
  const empty = await forward("POST", "/ops", () => new Response(null, { status: 204 }), { body: "{}" })
    .response;
  expect(empty.status).toBe(204);
  expect(await empty.text()).toBe("");
});

test("/control and /cdp/json rewrites still map onto the signed handle", async () => {
  const control = await forward(
    "POST",
    "/control",
    () =>
      Response.json({
        leaseId: DAEMON_LEASE,
        endpoint: { scope: "cdp_owner", leaseId: DAEMON_LEASE },
      }),
    { body: "{}" },
  ).response;
  expect(await control.json()).toEqual({
    leaseId: HANDLE,
    endpoint: {
      scope: "cdp_owner",
      leaseId: HANDLE,
      cdpBasePath: HTTP_V1_ROUTES.leaseCdpBase(HANDLE),
      discoveryPath: HTTP_V1_ROUTES.leaseCdpVersion(HANDLE),
      wsPath: HTTP_V1_ROUTES.leaseCdpWs(HANDLE),
    },
  });

  const publicWs = `wss://router.example${HTTP_V1_ROUTES.leaseCdpWs(HANDLE)}`;
  const version = await forward("GET", "/cdp/json/version", () =>
    Response.json({ Browser: "x", webSocketDebuggerUrl: "ws://node/devtools" }),
  ).response;
  expect(await version.json()).toEqual({ Browser: "x", webSocketDebuggerUrl: publicWs });
  const list = await forward("GET", "/cdp/json/list/", () =>
    Response.json([{ id: "t", webSocketDebuggerUrl: "ws://node/page" }]),
  ).response;
  expect(await list.json()).toEqual([{ id: "t", webSocketDebuggerUrl: publicWs }]);

  // Loopback /control ticket URLs rewrite onto the signed handle, and loopback discovery preserves ?ticket=
  const loopControl = await forwardLeaseRequest({
    req: new Request(`http://127.0.0.1:9000/v1/leases/${HANDLE}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    url: new URL(`http://127.0.0.1:9000/v1/leases/${HANDLE}/control`),
    requestId: "req-loop-ctl",
    handle: HANDLE,
    subPath: "/control",
    owner: { origin: new URL("http://127.0.0.1:9999"), leaseId: DAEMON_LEASE },
    daemonAuth: null,
    bootEpochChanged: false,
    maxBodyBytes: 64 * 1024,
    fetch: (async () =>
      Response.json({
        leaseId: DAEMON_LEASE,
        endpoint: { scope: "cdp_owner", leaseId: DAEMON_LEASE },
        ticket: {
          token: "belljar_t1_tk1_sig",
          expiresAtMs: 12345,
          discoveryUrl: `http://127.0.0.1:9999/v1/leases/${DAEMON_LEASE}/cdp?ticket=belljar_t1_tk1_sig`,
          wsUrl: `ws://127.0.0.1:9999/v1/leases/${DAEMON_LEASE}/cdp/ws?ticket=belljar_t1_tk1_sig`,
        },
      })) as unknown as typeof fetch,
    publicOrigin: () => new URL("http://127.0.0.1:9000"),
  });
  const loopJson = (await loopControl.json()) as { ticket: { discoveryUrl: string; wsUrl: string } };
  expect(loopJson.ticket.discoveryUrl).toBe(
    `http://127.0.0.1:9000${HTTP_V1_ROUTES.leaseCdpBase(HANDLE)}?ticket=belljar_t1_tk1_sig`,
  );
  expect(loopJson.ticket.wsUrl).toBe(
    `ws://127.0.0.1:9000${HTTP_V1_ROUTES.leaseCdpWs(HANDLE)}?ticket=belljar_t1_tk1_sig`,
  );

  const loopVer = await forwardLeaseRequest({
    req: new Request(`http://127.0.0.1:9000/v1/leases/${HANDLE}/cdp/json/version/?ticket=belljar_t1_tk1_sig`),
    url: new URL(`http://127.0.0.1:9000/v1/leases/${HANDLE}/cdp/json/version/?ticket=belljar_t1_tk1_sig`),
    requestId: "req-loop-ver",
    handle: HANDLE,
    subPath: "/cdp/json/version/",
    owner: { origin: new URL("http://127.0.0.1:9999"), leaseId: DAEMON_LEASE },
    daemonAuth: null,
    bootEpochChanged: false,
    maxBodyBytes: 64 * 1024,
    fetch: (async () =>
      Response.json({
        Browser: "Chrome/159",
        webSocketDebuggerUrl: `ws://127.0.0.1:9999/v1/leases/${DAEMON_LEASE}/cdp/ws?ticket=belljar_t1_tk1_sig`,
      })) as unknown as typeof fetch,
    publicOrigin: () => new URL("http://127.0.0.1:9000"),
  });
  expect(await loopVer.json()).toEqual({
    Browser: "Chrome/159",
    webSocketDebuggerUrl: `ws://127.0.0.1:9000${HTTP_V1_ROUTES.leaseCdpWs(HANDLE)}?ticket=belljar_t1_tk1_sig`,
  });
});

test("bootEpochChanged maps dead-boot replies to 410 and streams the rest untouched", async () => {
  for (const status of [404, 410]) {
    const res = await forward("GET", "/status", () => Response.json({ error: {} }, { status }), {
      bootEpochChanged: true,
    }).response;
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("lease_lost");
  }
  const unknownGrant = await forward(
    "GET",
    "/status",
    () => Response.json({ error: { code: "unauthorized", reason: "unknown_grant" } }, { status: 401 }),
    { bootEpochChanged: true },
  ).response;
  expect(unknownGrant.status).toBe(410);

  // A 401 for another reason is read through a clone, so the original body must still stream intact.
  const otherAuth = { error: { code: "unauthorized", reason: "grant_expired" } };
  const passthrough = await forward("GET", "/status", () => Response.json(otherAuth, { status: 401 }), {
    bootEpochChanged: true,
  }).response;
  expect(passthrough.status).toBe(401);
  expect(await passthrough.json()).toEqual(otherAuth);

  const upstream = heldStream();
  const live = await within(
    forward("GET", "/status", () => new Response(upstream.body, { status: 200 }), { bootEpochChanged: true })
      .response,
  );
  upstream.release();
  expect(await live.text()).toBe('{"value":"done"}');
});
