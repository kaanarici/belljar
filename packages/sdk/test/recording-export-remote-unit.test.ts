// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { RecordingExportError } from "@belljar/runtime";
import { RemoteBrowserControl, RemoteHttpError } from "../src/remote-control.ts";
import { RemoteLeaseProvider } from "../src/remote-provider.ts";
import { createRemoteSessionOps } from "../src/session-ops.ts";

const META = {
  recordingId: "r1",
  codec: "h264",
  startOffsetMs: 0,
  endOffsetMs: 40,
  durationMs: 40,
  frameCount: 1,
};
const dir = mkdtempSync(join(tmpdir(), "belljar-sdk-rec-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A remote session whose recording routes answer from `reply`; `calls` records what the injected fetch saw. */
function remoteOps(reply: () => Response) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return reply();
  }) as typeof globalThis.fetch;
  const control = new RemoteBrowserControl({
    leaseId: "L1",
    generation: 1,
    capability: "full",
    role: "owner",
    handle: "H1",
    sessionGrant: { token: "belljar_g1_x" } as Contracts.GrantWire,
    initialMeta: { seq: 0 } as Contracts.SessionMetaDelta,
    provider: {
      baseOrigin: "http://daemon.invalid",
      fetchImpl,
      dispatchRemoteOp: () => Promise.reject(new Error("unused")),
      issueControlGrant: () => Promise.reject(new Error("unused")),
      revokeControlGrant: () => Promise.reject(new Error("unused")),
    },
  });
  return { ops: createRemoteSessionOps(control), calls };
}

const mp4 = (headers: Record<string, string>) => () => new Response("mp4-bytes", { status: 200, headers });

describe("remote recording export", () => {
  test("streams through the injected fetch to a private file, replacing an existing one atomically", async () => {
    const { ops, calls } = remoteOps(
      mp4({ "content-type": "video/mp4", "x-belljar-recording": JSON.stringify({ ...META, path: "" }) }),
    );
    const dest = join(dir, "ok", "video.mp4");
    await Bun.write(dest, "old");
    chmodSync(dest, 0o644);
    const video = await ops.exportRecordingVideo(dest, { tabId: "T 1" });
    expect(calls).toEqual(["http://daemon.invalid/v1/leases/H1/live/recording/export?tab=T%201"]);
    expect(video).toMatchObject({ ...META, path: dest, bytes: 9 });
    expect(readFileSync(dest, "utf8")).toBe("mp4-bytes");
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "ok"))).toEqual(["video.mp4"]);
  });

  test("a stripped or malformed metadata header, or a non-MP4 body, fails loudly and writes nothing", async () => {
    const cases: Record<string, string>[] = [
      { "content-type": "video/mp4" },
      { "content-type": "video/mp4", "x-belljar-recording": "{}" },
      { "content-type": "video/mp4", "x-belljar-recording": "not json" },
      { "content-type": "text/html", "x-belljar-recording": JSON.stringify(META) },
    ];
    for (const headers of cases) {
      const { ops } = remoteOps(mp4(headers));
      const dest = join(dir, "bad", "video.mp4");
      const err = await ops.exportRecordingVideo(dest).catch((e: unknown) => e);
      expect((err as RecordingExportError).code).toBe("recording_export_invalid");
      expect(existsSync(join(dir, "bad")) ? readdirSync(join(dir, "bad")) : []).toEqual([]);
    }
  });

  test("daemon refusals decode to typed errors with retry hints", async () => {
    const tooLong = remoteOps(() =>
      Response.json(
        { error: { code: "bad_request", reason: "recording_too_long", requestId: "q" } },
        { status: 422 },
      ),
    );
    const err = await tooLong.ops.exportRecordingVideo(join(dir, "x.mp4")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecordingExportError);
    expect((err as RecordingExportError).code).toBe("recording_too_long");

    const busy = remoteOps(
      () =>
        new Response(
          JSON.stringify({
            error: { code: "capacity_refused", reason: "recording_export_busy", retryable: true },
          }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } },
        ),
    );
    const busyErr = (await busy.ops
      .exportRecordingVideo(join(dir, "y.mp4"))
      .catch((e: unknown) => e)) as RemoteHttpError;
    expect(busyErr).toBeInstanceOf(RemoteHttpError);
    expect(busyErr).toMatchObject({
      status: 429,
      code: "capacity_refused",
      retryable: true,
      retryAfterMs: 1000,
    });

    const proxyPage = remoteOps(() => new Response("<html>bad gateway</html>", { status: 502 }));
    const pageErr = (await proxyPage.ops.recordingStatus().catch((e: unknown) => e)) as RemoteHttpError;
    expect(pageErr).toMatchObject({ status: 502, code: "internal_error" });
  });

  test("a body that fails mid-stream leaves no partial file behind", async () => {
    const { ops } = remoteOps(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("half"));
          controller.error(new Error("connection reset"));
        },
      });
      return new Response(body, {
        headers: { "content-type": "video/mp4", "x-belljar-recording": JSON.stringify(META) },
      });
    });
    const dest = join(dir, "reset", "video.mp4");
    expect(String(await ops.exportRecordingVideo(dest).catch((e: unknown) => e))).toContain(
      "connection reset",
    );
    expect(readdirSync(join(dir, "reset"))).toEqual([]);
  });

  test("RemoteLeaseProvider routes recording requests through its injected fetch", async () => {
    const seen: string[] = [];
    const customFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/live/recording/export")) {
        return new Response("mp4-via-provider", {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "x-belljar-recording": JSON.stringify({ ...META, path: "" }),
          },
        });
      }
      if (url.includes("/v1/leases?waitMs=")) {
        const now = Date.now();
        return Response.json({
          handle: "H_REAL",
          acquired: { ok: true, leaseId: "L_REAL", generation: 1, deadlineMs: now + 60_000 },
          status: {
            leaseId: "L_REAL",
            generation: 1,
            state: "ready",
            ready: {
              lease: {
                leaseId: "L_REAL",
                generation: 1,
                principalId: "p1",
                readyAtMs: now,
                deadlineMs: now + 60_000,
              },
              receipt: { leaseId: "L_REAL", generation: 1 },
            },
            owner: {
              grantId: "g1",
              token: "belljar_g1_owner",
              generation: 1,
              capability: "full",
              expiresAtMs: now + 60_000,
            },
          },
        });
      }
      if (url.endsWith("/control")) {
        return Response.json({
          grant: {
            grantId: "g2",
            token: "belljar_g1_sess",
            generation: 1,
            capability: "full",
            expiresAtMs: Date.now() + 60_000,
          },
          meta: { seq: 0 },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof globalThis.fetch;

    const provider = new RemoteLeaseProvider({
      endpoint: "http://127.0.0.1:1",
      apiKey: "test-key",
      fetch: customFetch,
    });
    const acquired = await provider.acquire(
      {
        principalId: "p1",
        engineDigest: "external",
        deadlineMs: Date.now() + 60_000,
        renderProfile: { mode: "headless-new" },
        egressPolicy: {},
      },
      "req-p",
      Date.now() + 60_000,
    );
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    const ready = await provider.ready(acquired);
    const control = await provider.openControl(ready.lease, "full");
    const dest = join(dir, "provider", "video.mp4");
    const video = await createRemoteSessionOps(control).exportRecordingVideo(dest);
    expect(seen.at(-1)).toBe("http://127.0.0.1:1/v1/leases/H_REAL/live/recording/export");
    expect(video.bytes).toBe(16);
    expect(readFileSync(dest, "utf8")).toBe("mp4-via-provider");
  });
});
