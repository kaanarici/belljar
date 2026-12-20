// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { forwardLeaseRequest } from "../src/proxy.ts";

describe("fleet lease proxy", () => {
  test("recording export metadata survives the router", async () => {
    const meta = JSON.stringify({ recordingId: "r1", durationMs: 40, frameCount: 1 });
    const res = await forwardLeaseRequest({
      req: new Request("http://router.test/v1/leases/H1/live/recording/export", {
        headers: { authorization: "Bearer belljar_g1_x" },
      }),
      url: new URL("http://router.test/v1/leases/H1/live/recording/export"),
      requestId: "req-1",
      handle: "H1",
      subPath: "/live/recording/export",
      owner: { origin: new URL("http://node.test"), leaseId: "L1" },
      daemonAuth: null,
      bootEpochChanged: false,
      maxBodyBytes: 1024,
      fetch: (async () =>
        new Response("mp4-bytes", {
          headers: { "content-type": "video/mp4", "x-belljar-recording": meta },
        })) as unknown as typeof globalThis.fetch,
      publicOrigin: () => new URL("http://router.test"),
    });
    expect(res.headers.get("x-belljar-recording")).toBe(meta);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(await res.text()).toBe("mp4-bytes");
  });
});
