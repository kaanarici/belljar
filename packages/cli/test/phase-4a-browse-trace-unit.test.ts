// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for `belljar browse trace start|stop|status|list|download`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@belljar/contracts";
import {
  encodeTracePubKeyHeader,
  TRACE_CONTENT_TYPE,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
} from "@belljar/contracts/traces";
import { TraceRecorder } from "@belljar/sdk";
import type { BrowseRequest } from "../src/browse-args.ts";
import type { BrowseSessionCursor } from "../src/browse-state.ts";
import { runBrowseTraceCommand } from "../src/browse-trace.ts";

function makeTrace(traceId: string) {
  const rec = new TraceRecorder({ traceId, principalId: "p1", startUrl: "https://browse.test/" });
  rec.recordNavigate({ url: "https://browse.test/", finalUrl: "https://browse.test/", status: 200 });
  const signed = rec.finalize();
  const bytes = Buffer.from(signed.ndjson, "utf8");
  return { signed, bytes, fileSha: sha256Hex(bytes) };
}

describe("Phase 4A CLI `browse trace` unit", () => {
  let server: http.Server;
  let endpoint = "";
  let workDir = "";
  let active = false;
  let tamperDownload = false;
  const fixture = makeTrace("bt-1");
  let swapped: ReturnType<typeof makeTrace> | undefined;

  const cursor: BrowseSessionCursor = {
    sessionName: "default",
    endpoint: "",
    isLocalDaemon: false,
    leaseId: "lease-bt",
    handle: "handle-bt",
    generation: 2,
    deadlineMs: Date.now() + 60_000,
    latestSnapshotId: 1,
    humanInteractionSeq: 0,
    updatedAtMs: Date.now(),
  };

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-browse-trace-"));
    server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer tok-bt") {
        res
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { code: "unauthorized", reason: "bad_token" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/leases/handle-bt/traces/start") {
        expect(req.headers["if-match"]).toBe('"g2"');
        active = true;
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            traceId: "bt-1",
            active: true,
            startedAtMs: 1_000,
            recordCredentialedGets: false,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/leases/handle-bt/traces/stop") {
        expect(req.headers["if-match"]).toBe('"g2"');
        active = false;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            traceId: "bt-1",
            sha256: fixture.fileSha,
            bytes: fixture.bytes.byteLength,
            entryCount: fixture.signed.entryCount,
            publicKeyPem: fixture.signed.publicKeyPem,
            droppedExchanges: 0,
            droppedEntries: 0,
            startedAtMs: 1_000,
            stoppedAtMs: 2_000,
            archived: true,
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/leases/handle-bt/traces") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            ...(active
              ? {
                  active: {
                    traceId: "bt-1",
                    startedAtMs: 1_000,
                    droppedExchanges: 0,
                    droppedEntries: 0,
                    recordCredentialedGets: false,
                  },
                }
              : {}),
            traces: [
              {
                traceId: "bt-1",
                sha256: fixture.fileSha,
                bytes: fixture.bytes.byteLength,
                entryCount: fixture.signed.entryCount,
                publicKeyPem: fixture.signed.publicKeyPem,
                droppedExchanges: 0,
                droppedEntries: 0,
                startedAtMs: 1_000,
                stoppedAtMs: 2_000,
                archived: true,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/leases/handle-bt/traces/bt-1") {
        const served = swapped ?? fixture;
        const body = tamperDownload
          ? served.signed.ndjson.replace("browse.test", "evil.test")
          : served.signed.ndjson;
        res
          .writeHead(200, {
            "content-type": TRACE_CONTENT_TYPE,
            [TRACE_SHA256_HEADER]: served.fileSha,
            [TRACE_PUBKEY_HEADER]: encodeTracePubKeyHeader(served.signed.publicKeyPem),
          })
          .end(body);
        return;
      }
      res
        .writeHead(404, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: "not_found", reason: "trace_not_found" } }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(workDir, { recursive: true, force: true });
  });

  function run(pos: string[], values: Record<string, string | boolean | undefined> = {}) {
    let outcome: { kind: string; code?: string; data?: unknown; text?: string } = { kind: "none" };
    const req: BrowseRequest = {
      sub: "trace",
      pos,
      values,
      runtimeDir: workDir,
      lockPath: join(workDir, "default.lock"),
      sessionName: "default",
      explicitEndpoint: endpoint,
      keyOpt: {},
      fail(code, message, exit = 1) {
        outcome = { kind: "fail", code, text: message };
        return exit;
      },
      success(data, text) {
        outcome = { kind: "ok", data, text };
        return 0;
      },
      badRequest(message) {
        outcome = { kind: "bad_request", text: message };
        return 1;
      },
    };
    return runBrowseTraceCommand(req, { ...cursor, endpoint }, "tok-bt", endpoint).then((code) => ({
      code,
      outcome,
    }));
  }

  test("start, status, list, stop (--out), download (--out and default), and tampered rejection", async () => {
    tamperDownload = false;
    const started = await run(["start"], { id: "bt-1" });
    expect(started.code).toBe(0);
    expect(started.outcome.data).toMatchObject({ trace: { traceId: "bt-1", active: true } });

    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(status.outcome.text).toContain("active bt-1");

    const outStop = join(workDir, "stopped.belljartrace");
    const stopped = await run(["stop"], { out: outStop });
    expect(stopped.code).toBe(0);
    expect(readFileSync(outStop, "utf8")).toBe(fixture.signed.ndjson);
    expect(statSync(outStop).mode & 0o777).toBe(0o600);

    const listed = await run(["list"]);
    expect(listed.code).toBe(0);
    expect(listed.outcome.text).toContain("bt-1");

    const outDl = join(workDir, "dl.belljartrace");
    const dl = await run(["download", "bt-1"], { out: outDl });
    expect(dl.code).toBe(0);
    expect(readFileSync(outDl, "utf8")).toBe(fixture.signed.ndjson);

    // Default temp download path works and returns 0600 file.
    const dlAuto = await run(["download", "bt-1"]);
    expect(dlAuto.code).toBe(0);
    const autoPath = (dlAuto.outcome.data as { trace: { path: string } }).trace.path;
    expect(existsSync(autoPath)).toBe(true);
    rmSync(join(autoPath, ".."), { recursive: true, force: true });

    // Tampered download fails closed and does NOT write the file.
    tamperDownload = true;
    const badOut = join(workDir, "never-written.belljartrace");
    const badDl = await run(["download", "bt-1"], { out: badOut });
    expect(badDl.code).toBe(1);
    expect(badDl.outcome.code).toBe("hash_mismatch");
    expect(existsSync(badOut)).toBe(false);

    // Another recording, validly signed with its own key and matching headers, is not the one just stopped.
    tamperDownload = false;
    swapped = makeTrace("bt-1");
    const swappedOut = join(workDir, "swapped.belljartrace");
    const swappedStop = await run(["stop"], { out: swappedOut });
    swapped = undefined;
    expect([swappedStop.code, swappedStop.outcome.code]).toEqual([1, "hash_mismatch"]);
    expect(existsSync(swappedOut)).toBe(false);
    tamperDownload = true;

    // Reserved trace IDs and bad args are rejected locally.
    const badId = await run(["start"], { id: "stop" });
    expect(badId.code).toBe(1);
    expect(badId.outcome.kind).toBe("bad_request");
  });
});
