// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for Phase 4A remote trace recording, verification, ordering, and post-close artifacts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { ControlAuthError, LeaseExpiredError, StaleGenerationError, sha256Hex } from "@belljar/contracts";
import {
  encodeTracePubKeyHeader,
  TRACE_CONTENT_TYPE,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
  traceFileResponse,
} from "@belljar/contracts/traces";
import {
  compileTrace,
  parseAndVerifyTrace,
  TraceCompileError,
  TraceRecorder,
  TraceVerificationError,
} from "@belljar/runtime";
import { LocalSession } from "../src/local-session.ts";
import { RemoteArtifactsClient } from "../src/remote-artifacts.ts";
import { RemoteBrowserControl, RemoteHttpError } from "../src/remote-control.ts";
import {
  downloadRemoteLeaseTrace,
  listRemoteLeaseTraces,
  startRemoteTraceRecording,
} from "../src/remote-trace.ts";
import { createRemoteSessionOps } from "../src/session-ops.ts";
import type { DownloadedLeaseTrace, ListLeaseTracesReply } from "../src/traces-public.ts";

function buildRealTrace(traceId: string, dropped = 0) {
  const recorder = new TraceRecorder({
    principalId: "principal-test",
    startUrl: "https://example.test/start",
    traceId,
    now: () => 1_700_000_000_000,
  });
  recorder.recordNavigate({
    url: "https://example.test/start",
    finalUrl: "https://example.test/start",
    status: 200,
  });
  recorder.recordHttp({
    method: "GET",
    url: "https://example.test/api/items",
    status: 200,
    contentType: "application/json",
    responseBody: { items: ["a", "b"] },
  });
  if (dropped > 0) recorder.recordGap({ reason: "http_ring_overrun", dropped });
  const signed = recorder.finalize();
  const rawBytes = new TextEncoder().encode(signed.ndjson);
  const fileSha256 = sha256Hex(rawBytes);
  return { signed, rawBytes, fileSha256 };
}

function makeControl(
  origin: string,
  handle: string,
  onDispatch?: (op: string) => void,
): RemoteBrowserControl {
  return new RemoteBrowserControl({
    leaseId: "lease-1",
    generation: 3,
    capability: "full",
    role: "owner",
    handle,
    sessionGrant: {
      grantId: "g-1",
      generation: 3,
      scope: "session",
      capability: "full",
      token: "tok-owner",
      expiresAtMs: Date.now() + 60_000,
    },
    initialMeta: {
      seq: 1,
      latestSnapshotId: 1,
      humanInteractionSeq: 0,
      networkEnabled: true,
      handoffState: "active",
    },
    provider: {
      baseOrigin: origin,
      fetchImpl: fetch,
      async dispatchRemoteOp(params) {
        onDispatch?.(params.op);
        return {
          meta: {
            seq: 2,
            latestSnapshotId: 1,
            humanInteractionSeq: 0,
            networkEnabled: true,
            handoffState: "active",
          },
          value: {
            ok: true,
            url: "https://example.test/start",
            finalUrl: "https://example.test/start",
            status: 200,
            receipt: {
              op: "goto",
              startedAtMs: 1,
              finishedAtMs: 2,
              outcome: "ok",
            },
          } as unknown as Contracts.OpReply<typeof params.op>["value"],
        };
      },
      async issueControlGrant() {
        throw new Error("unused");
      },
      async revokeControlGrant() {},
    },
  });
}

describe("Phase 4A SDK remote trace recording & post-close artifacts (unit)", () => {
  let server: http.Server;
  let origin = "";
  let workDir = "";
  let eventLog: string[] = [];
  let startDelayMs = 0;
  let startError: { status: number; code: string; reason: string } | null = null;
  let fileOverride: ((traceId: string) => Response | null) | null = null;
  let stopOverride: ((traceId: string) => Record<string, unknown> | null) | null = null;
  const traces = new Map<string, ReturnType<typeof buildRealTrace>>();

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-sdk-trace-"));
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const m = /^\/v1\/leases\/([^/]+)\/traces(\/.*)?$/.exec(url.pathname);
      if (!m) {
        sendJson(res, 404, { error: { code: "not_found", reason: "unknown_route", requestId: "r" } });
        return;
      }
      const sub = m[2] ?? "";
      if (req.method === "POST" && sub === "/start") {
        expect(req.headers["if-match"]).toBe('"g3"');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { traceId?: string })
          : {};
        if (startDelayMs > 0) await new Promise((r) => setTimeout(r, startDelayMs));
        if (startError) {
          eventLog.push(`trace_start_err:${startError.status}`);
          sendJson(res, startError.status, {
            error: { code: startError.code, reason: startError.reason, requestId: "req-err" },
          });
          return;
        }
        const traceId = body.traceId ?? "trace-auto-01";
        eventLog.push(`trace_start:${traceId}`);
        sendJson(res, 200, {
          traceId,
          active: true,
          startedAtMs: 1_700_000_000_000,
          recordCredentialedGets: false,
        });
        return;
      }
      if (req.method === "POST" && sub === "/stop") {
        expect(req.headers["if-match"]).toBe('"g3"');
        const activeId = [...traces.keys()].at(-1) ?? "trace-auto-01";
        const built = traces.get(activeId) ?? buildRealTrace(activeId, 2);
        traces.set(activeId, built);
        eventLog.push(`trace_stop:${activeId}`);
        const overridden = stopOverride?.(activeId);
        if (overridden) {
          sendJson(res, 200, overridden);
          return;
        }
        sendJson(res, 200, {
          traceId: activeId,
          sha256: built.fileSha256,
          bytes: built.rawBytes.byteLength,
          entryCount: built.signed.entryCount,
          publicKeyPem: built.signed.publicKeyPem,
          droppedExchanges: 2,
          droppedEntries: 0,
          startedAtMs: 1_700_000_000_000,
          stoppedAtMs: 1_700_000_001_000,
          archived: false,
        });
        return;
      }
      if (req.method === "GET" && sub === "") {
        const list: ListLeaseTracesReply = {
          traces: [...traces.entries()].map(([id, b]) => ({
            traceId: id,
            sha256: b.fileSha256,
            bytes: b.rawBytes.byteLength,
            entryCount: b.signed.entryCount,
            publicKeyPem: b.signed.publicKeyPem,
            droppedExchanges: 0,
            droppedEntries: 0,
            startedAtMs: 1_700_000_000_000,
            stoppedAtMs: 1_700_000_001_000,
            archived: true,
          })),
          archived: true,
        };
        sendJson(res, 200, list);
        return;
      }
      if (req.method === "GET" && sub.startsWith("/")) {
        const traceId = decodeURIComponent(sub.slice(1));
        const override = fileOverride?.(traceId);
        if (override) {
          res.writeHead(override.status, Object.fromEntries(override.headers.entries()));
          res.end(Buffer.from(await override.arrayBuffer()));
          return;
        }
        const built = traces.get(traceId);
        if (!built) {
          sendJson(res, 404, { error: { code: "not_found", reason: "trace_not_found", requestId: "r" } });
          return;
        }
        const reply = traceFileResponse(
          built.rawBytes as Uint8Array<ArrayBuffer>,
          {
            traceId,
            bytes: built.rawBytes.byteLength,
            sha256: built.fileSha256,
            publicKeyPem: built.signed.publicKeyPem,
          },
          "req-file",
        );
        res.writeHead(reply.status, Object.fromEntries(reply.headers.entries()));
        res.end(Buffer.from(await reply.arrayBuffer()));
        return;
      }
      sendJson(res, 404, { error: { code: "not_found", reason: "unknown_route", requestId: "r" } });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(workDir, { recursive: true, force: true });
  });

  const reset = () => {
    eventLog = [];
    startDelayMs = 0;
    startError = null;
    fileOverride = null;
    stopOverride = null;
    traces.clear();
  };

  test("orders POST /traces/start BEFORE concurrent callOp calls and returns a verified SignedTrace", async () => {
    reset();
    startDelayMs = 40;
    traces.set("trace-order-1", buildRealTrace("trace-order-1", 2));
    const control = makeControl(origin, "h-1", (op) => {
      eventLog.push(`op:${op}`);
    });
    const ops = createRemoteSessionOps(control);
    const rec = ops.startTraceRecording({ traceId: "trace-order-1" });
    expect(rec.recorder).toBeUndefined();
    expect(rec.ready).toBeDefined();

    await Promise.all([ops.goto("https://example.test/start"), control.callOp("snapshot", {})]);
    expect(eventLog[0]).toBe("trace_start:trace-order-1");
    expect(eventLog.slice(1).sort()).toEqual(["op:goto", "op:snapshot"]);

    const signed = await rec.stop();
    expect(signed.traceId).toBe("trace-order-1");
    expect(signed.droppedExchanges).toBe(2);
    expect(rec.droppedExchanges).toBe(2);
    expect(rec.traceId).toBe("trace-order-1");
    expect(signed.entryCount).toBe(4); // header + navigate + http + gap

    // Real verification: never marked in-process, so compileTrace without pinning fails closed.
    expect(() => compileTrace(signed)).toThrow(TraceCompileError);
    const verified = parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem);
    const workflow = compileTrace(verified);
    expect(workflow.traceId).toBe("trace-order-1");
    expect(workflow.steps.length).toBeGreaterThanOrEqual(2);

    await expect(rec.stop()).rejects.toThrow(/already stopped/);
  });

  test("refuses local-only options.redact, invalid traceId, and stop(privateKeyPem)", async () => {
    reset();
    const control = makeControl(origin, "h-2");
    expect(() => startRemoteTraceRecording(control, { redact: (s) => s })).toThrow(/redact/);
    expect(() => startRemoteTraceRecording(control, { traceId: "../escape" })).toThrow(/Invalid traceId/);
    expect(eventLog).toEqual([]);

    const rec = startRemoteTraceRecording(control, { traceId: "trace-key-refuse" });
    await expect(rec.stop("-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n")).rejects.toThrow(
      /privateKeyPem/,
    );
    expect(eventLog.filter((e) => e.startsWith("trace_stop"))).toEqual([]);
  });

  test("maps 403/409/410 errors cleanly and clears failed pending start", async () => {
    for (const [status, code, reason, expected] of [
      [403, "forbidden", "capability_exceeded", ControlAuthError],
      [409, "stale_generation", "stale_generation", StaleGenerationError],
      [410, "lease_expired", "lease_expired", LeaseExpiredError],
    ] as const) {
      reset();
      startError = { status, code, reason };
      const control = makeControl(origin, "h-err");
      const rec = startRemoteTraceRecording(control, { traceId: "trace-err" });
      await expect(control.callOp("snapshot", {})).rejects.toBeInstanceOf(expected);
      await expect(rec.stop()).rejects.toBeInstanceOf(expected);

      // Failed start must not poison later unrelated ops.
      startError = null;
      await expect(control.callOp("snapshot", {})).resolves.toBeDefined();
    }
  });

  test("stop() fails closed on tampered NDJSON or wrong SHA-256", async () => {
    reset();
    const good = buildRealTrace("trace-tamper");
    traces.set("trace-tamper", good);
    const control = makeControl(origin, "h-tamper");

    fileOverride = () => {
      const tampered = good.signed.ndjson.replace("/api/items", "/api/evil");
      return new Response(tampered, {
        status: 200,
        headers: {
          "content-type": TRACE_CONTENT_TYPE,
          [TRACE_SHA256_HEADER]: good.fileSha256,
          [TRACE_PUBKEY_HEADER]: encodeTracePubKeyHeader(good.signed.publicKeyPem),
        },
      });
    };
    const rec1 = startRemoteTraceRecording(control, { traceId: "trace-tamper" });
    await expect(rec1.stop()).rejects.toBeInstanceOf(TraceVerificationError);

    // Wrong sha256 in stop reply fails closed even when the file itself is valid.
    fileOverride = null;
    stopOverride = () => ({
      traceId: "trace-tamper",
      sha256: "0".repeat(64),
      bytes: good.rawBytes.byteLength,
      entryCount: good.signed.entryCount,
      publicKeyPem: good.signed.publicKeyPem,
      droppedExchanges: 0,
      droppedEntries: 0,
      startedAtMs: 1,
      stoppedAtMs: 2,
      archived: false,
    });
    const rec2 = startRemoteTraceRecording(control, { traceId: "trace-tamper" });
    await expect(rec2.stop()).rejects.toBeInstanceOf(TraceVerificationError);
  });

  test("listRemoteLeaseTraces, downloadRemoteLeaseTrace, and RemoteArtifactsClient (post-close, 0600, tamper refusal)", async () => {
    reset();
    const good = buildRealTrace("trace-art-1");
    traces.set("trace-art-1", good);

    const control = makeControl(origin, "h-art");
    const listedLive = await listRemoteLeaseTraces(control);
    expect(listedLive.traces.map((t) => t.traceId)).toEqual(["trace-art-1"]);

    const destLive = join(workDir, "live.belljartrace");
    const dlLive: DownloadedLeaseTrace = await downloadRemoteLeaseTrace(control, "trace-art-1", destLive);
    expect(dlLive.sha256).toBe(good.fileSha256);
    expect(dlLive.bodySha256).toBe(good.signed.sha256);
    expect(dlLive.keyPinned).toBe(false);
    expect(readFileSync(destLive, "utf8")).toBe(good.signed.ndjson);
    expect(statSync(destLive).mode & 0o777).toBe(0o600);

    const dlPinned = await downloadRemoteLeaseTrace(control, "trace-art-1", undefined, {
      publicKeyPem: good.signed.publicKeyPem,
    });
    expect(dlPinned.keyPinned).toBe(true);

    const artifacts = new RemoteArtifactsClient(origin, "belljar_sk_test", fetch, {
      getHandleForLease: () => undefined,
    });
    artifacts.remember("lease-ended", "h-art");
    const listedPost = await artifacts.listLeaseTraces("lease-ended");
    expect(listedPost.archived).toBe(true);
    expect(listedPost.traces[0]?.traceId).toBe("trace-art-1");

    const destPost = join(workDir, "post.belljartrace");
    const dlPost = await artifacts.downloadLeaseTrace("lease-ended", "trace-art-1", destPost);
    expect(dlPost.path).toBe(destPost);
    expect(dlPost.keyPinned).toBe(false);
    expect(statSync(destPost).mode & 0o777).toBe(0o600);
    await expect(artifacts.downloadLeaseTrace("lease-ended", "../bad")).rejects.toBeInstanceOf(
      RemoteHttpError,
    );

    // Forged trace signed by an attacker's key with matching attacker headers:
    // header-only download reports keyPinned: false (compileTrace fails closed), and pinned key rejects it!
    const forged = buildRealTrace("trace-art-1");
    fileOverride = () =>
      traceFileResponse(
        forged.rawBytes as Uint8Array<ArrayBuffer>,
        {
          traceId: "trace-art-1",
          bytes: forged.rawBytes.byteLength,
          sha256: forged.fileSha256,
          publicKeyPem: forged.signed.publicKeyPem,
        },
        "req-forged",
      );
    const dlUnpinned = await artifacts.downloadLeaseTrace("lease-ended", "trace-art-1");
    expect(dlUnpinned.keyPinned).toBe(false);
    expect(() => compileTrace(parseAndVerifyTrace(dlUnpinned.ndjson))).toThrow(TraceCompileError);
    await expect(
      artifacts.downloadLeaseTrace("lease-ended", "trace-art-1", undefined, {
        publicKeyPem: good.signed.publicKeyPem,
      }),
    ).rejects.toBeInstanceOf(TraceVerificationError);

    // Missing pubkey header fails closed and does NOT write destPath.
    const destBad = join(workDir, "bad.belljartrace");
    fileOverride = () =>
      new Response(good.rawBytes, {
        status: 200,
        headers: {
          "content-type": TRACE_CONTENT_TYPE,
          [TRACE_SHA256_HEADER]: good.fileSha256,
        },
      });
    await expect(artifacts.downloadLeaseTrace("lease-ended", "trace-art-1", destBad)).rejects.toBeInstanceOf(
      TraceVerificationError,
    );
    expect(existsSync(destBad)).toBe(false);
  });

  test("concurrent stop() calls and mismatched stop traceId fail closed", async () => {
    reset();
    startDelayMs = 30;
    const good = buildRealTrace("trace-conc-1");
    traces.set("trace-conc-1", good);
    const control = makeControl(origin, "h-conc");
    const rec = startRemoteTraceRecording(control, { traceId: "trace-conc-1" });
    const first = rec.stop();
    await expect(rec.stop()).rejects.toThrow(/stop already in progress/i);
    const signed = await first;
    expect(signed.traceId).toBe("trace-conc-1");

    // Another full grant stopped trace A and started trace B; A's handle must refuse B.
    reset();
    const other = buildRealTrace("trace-other-2");
    traces.set("trace-other-2", other);
    stopOverride = () => ({
      traceId: "trace-other-2",
      sha256: other.fileSha256,
      bytes: other.rawBytes.byteLength,
      entryCount: other.signed.entryCount,
      publicKeyPem: other.signed.publicKeyPem,
      droppedExchanges: 0,
      droppedEntries: 0,
      startedAtMs: 1,
      stoppedAtMs: 2,
      archived: false,
    });
    const recMismatch = startRemoteTraceRecording(control, { traceId: "trace-expected-1" });
    await expect(recMismatch.stop()).rejects.toBeInstanceOf(TraceVerificationError);
  });

  test("LocalSession supports listTraces() and downloadTrace() parity for stopped traces", async () => {
    const fakeCtrl = {
      leaseId: "local-l1",
      generation: 1,
      role: "owner",
      capability: "full",
      async navigate(url: string) {
        return { url, finalUrl: url, status: 200, navMs: 1, receipt: { ok: true, outcome: "ok" } };
      },
      getLastMainDocumentStatus: () => 200,
      networkReceipts: () => [],
      bytesByResourceType: () => ({}),
      flightTrace: () => ({
        leaseId: "local-l1",
        generation: 1,
        principalId: "local",
        startedAtMs: 0,
        actions: [],
      }),
      async close() {},
    } as unknown as Contracts.BrowserControl;
    const local = new LocalSession(fakeCtrl, { principalId: "local" });
    const rec = local.startTraceRecording({ traceId: "local-t1" });
    await local.goto("https://local.test/");
    expect((await local.listTraces()).active?.traceId).toBe("local-t1");
    const signed = await rec.stop();
    const listed = await local.listTraces();
    expect(listed.active).toBeUndefined();
    expect(listed.traces.map((t) => t.traceId)).toEqual(["local-t1"]);

    const dest = join(workDir, "local-t1.belljartrace");
    const dl = await local.downloadTrace("local-t1", dest);
    expect(dl.ndjson).toBe(signed.ndjson);
    expect(dl.bodySha256).toBe(signed.sha256);
    expect(dl.keyPinned).toBe(false);
    expect(statSync(dest).mode & 0o777).toBe(0o600);

    const dlPinned = await local.downloadTrace("local-t1", undefined, { publicKeyPem: signed.publicKeyPem });
    expect(dlPinned.keyPinned).toBe(true);
    await expect(local.downloadTrace("missing")).rejects.toThrow(/trace_not_found/);
    await local.close();
  });
});
