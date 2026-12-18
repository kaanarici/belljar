// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { RecordingExportError, type RecordingExportErrorCode, type RuntimeSession } from "@belljar/runtime";
import type { DaemonLeaseManager } from "../src/leases.ts";
import { handleRecordingRoute } from "../src/live-recording.ts";
import { DaemonHttpError } from "../src/ops.ts";

const META = {
  recordingId: "r1",
  codec: "h264",
  startOffsetMs: 0,
  endOffsetMs: 40,
  durationMs: 40,
  frameCount: 1,
};

interface Deferred {
  resolve: () => void;
  path: string;
  signal: AbortSignal | undefined;
}

/** One fake lease: `read` tokens may only read; `revoked` makes every later authorization fail. */
function fakeLease(startRefusal?: RecordingExportErrorCode) {
  const pending: Deferred[] = [];
  const state = { revoked: false, needs: [] as string[] };
  const runtime = {
    startRecording: async (_o: Contracts.ScreencastRecordingOptions) => {
      if (startRefusal) throw new RecordingExportError(startRefusal, "refused");
      return { frames: [] };
    },
    stopRecording: async () => ({ frames: [] }),
    recordingManifest: () => ({ frames: [] }),
    exportRecordingVideo: (path: string, options: { signal?: AbortSignal }) =>
      new Promise((resolve) => {
        pending.push({
          path,
          signal: options.signal,
          resolve: () => {
            writeFileSync(path, "mp4-bytes");
            resolve({ ...META, path, bytes: 9 });
          },
        });
      }),
  };
  const manager = {
    access: {
      authorizeLeaseFiles: (_leaseId: string, token: string | undefined, need: string) => {
        state.needs.push(need);
        if (state.revoked) throw new DaemonHttpError(404, "not_found", "lease_not_found");
        if (need === "full" && token !== "full-token") {
          throw new DaemonHttpError(403, "forbidden", "capability_requires_full");
        }
        return { runtime: runtime as unknown as RuntimeSession };
      },
    },
  } as unknown as DaemonLeaseManager;
  return { manager, pending, state };
}

function call(
  manager: DaemonLeaseManager,
  method: string,
  sub: string,
  token: string,
  leaseId = "L1",
  body?: object,
) {
  const req = new Request(`http://127.0.0.1/v1/leases/${leaseId}${sub}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { req, res: handleRecordingRoute(req, sub, leaseId, manager, "req-1") };
}

const refusal = async (p: Promise<Response>) => {
  const err = (await p.catch((e: unknown) => e)) as DaemonHttpError;
  expect(err).toBeInstanceOf(DaemonHttpError);
  return [err.status, err.code, err.reason];
};

describe("daemon recording routes", () => {
  test("start and stop need a full grant; status and export accept read", async () => {
    const { manager, pending } = fakeLease();
    expect(await refusal(call(manager, "POST", "/live/recording/start", "read-token", "L1", {}).res)).toEqual(
      [403, "forbidden", "capability_requires_full"],
    );
    expect(await refusal(call(manager, "POST", "/live/recording/stop", "read-token", "L1", {}).res)).toEqual([
      403,
      "forbidden",
      "capability_requires_full",
    ]);
    expect((await call(manager, "GET", "/live/recording", "read-token").res).status).toBe(200);
    const exported = call(manager, "GET", "/live/recording/export", "read-token").res;
    await Bun.sleep(0);
    pending[0]?.resolve();
    expect((await exported).status).toBe(200);
  });

  test("ignored tuning options are refused instead of silently dropped", async () => {
    const { manager } = fakeLease();
    for (const key of ["quality", "maxWidth", "maxHeight", "everyNthFrame"]) {
      const res = call(manager, "POST", "/live/recording/start", "full-token", "L1", { [key]: 10 }).res;
      expect(await refusal(res)).toEqual([400, "bad_request", `unsupported_field:${key}`]);
    }
  });

  test("start refusals map to typed statuses, not 500", async () => {
    for (const [code, status, wire] of [
      ["recording_subscriber_limit", 429, "capacity_refused"],
      ["recording_closed", 409, "bad_request"],
      ["recording_export_in_progress", 409, "operation_busy"],
    ] as const) {
      const { manager } = fakeLease(code);
      const res = call(manager, "POST", "/live/recording/start", "full-token", "L1", {}).res;
      expect(await refusal(res)).toEqual([status, wire, code]);
    }
  });

  test("one export per lease and two per daemon; the rest get 429 until a slot frees", async () => {
    const { manager, pending } = fakeLease();
    const a = call(manager, "GET", "/live/recording/export", "read-token", "A").res;
    await Bun.sleep(0);
    expect(await refusal(call(manager, "GET", "/live/recording/export", "read-token", "A").res)).toEqual([
      429,
      "capacity_refused",
      "recording_export_busy",
    ]);
    const b = call(manager, "GET", "/live/recording/export", "read-token", "B").res;
    await Bun.sleep(0);
    expect(await refusal(call(manager, "GET", "/live/recording/export", "read-token", "C").res)).toEqual([
      429,
      "capacity_refused",
      "recording_export_busy",
    ]);
    expect(pending).toHaveLength(2);
    for (const p of pending) p.resolve();
    await Promise.all([(await a).text(), (await b).text()]);
    const again = call(manager, "GET", "/live/recording/export", "read-token", "C").res;
    await Bun.sleep(0);
    pending[2]?.resolve();
    expect((await again).status).toBe(200);
  });

  test("the encode gets the request's abort signal", async () => {
    const { manager, pending } = fakeLease();
    const { req, res } = call(manager, "GET", "/live/recording/export", "read-token");
    await Bun.sleep(0);
    expect(pending[0]?.signal).toBe(req.signal);
    pending[0]?.resolve();
    await (await res).text();
  });

  test("a grant revoked during the encode gets no video, and the temp dir is removed", async () => {
    const { manager, pending, state } = fakeLease();
    const res = call(manager, "GET", "/live/recording/export", "read-token").res;
    await Bun.sleep(0);
    state.revoked = true;
    pending[0]?.resolve();
    expect(await refusal(res)).toEqual([404, "not_found", "lease_not_found"]);
    expect(state.needs).toEqual(["read", "read"]);
    expect(existsSync(dirname(pending[0]?.path ?? "/nonexistent/x"))).toBe(false);
  });

  test("the MP4 streams from disk and its temp dir goes when the body ends or is cancelled", async () => {
    const { manager, pending } = fakeLease();
    const first = call(manager, "GET", "/live/recording/export", "read-token").res;
    await Bun.sleep(0);
    pending[0]?.resolve();
    const res = await first;
    const dir = dirname(pending[0]?.path ?? "");
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(JSON.parse(res.headers.get("x-belljar-recording") ?? "")).toMatchObject({ ...META, path: "" });
    expect(existsSync(dir)).toBe(true);
    expect(await res.text()).toBe("mp4-bytes");
    expect(existsSync(dir)).toBe(false);

    const second = call(manager, "GET", "/live/recording/export", "read-token").res;
    await Bun.sleep(0);
    pending[1]?.resolve();
    const cancelled = await second;
    const dir2 = dirname(pending[1]?.path ?? "");
    expect(existsSync(dir2)).toBe(true);
    await cancelled.body?.cancel();
    expect(existsSync(dir2)).toBe(false);
  });
});
