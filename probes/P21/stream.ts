// SPDX-License-Identifier: Apache-2.0
// P21 standalone HTTP/1.1 streaming server process.
// Run directly as an isolated OS process so macOS `footprint` measures exact private memory:
//   bun probes/P21/stream.ts --mode=bounded-stream --store=/tmp/... [--cap-bytes=104857600]

import type { Socket } from "bun";
import {
  BlobIntegrityError,
  BufferedBlobWriter,
  type CopyAccounting,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_TRANSFER_BYTES,
  emptyCopyAccounting,
  PayloadTooLargeError,
  type Q04BlobRef,
  Q04Store,
  readBufferedBlob,
  StreamingBlobReader,
  StreamingBlobWriter,
} from "./bytes.ts";

export type ServerMode =
  | "bounded-stream"
  | "bounded-stream-nogc"
  | "buffered-reply"
  | "whole-state-snapshot";

interface ParsedHeaders {
  method: string;
  target: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
}

interface OutboundStream {
  reader: StreamingBlobReader | null;
  pending: Buffer | null;
  pendingOffset: number;
  stalledSinceMs: number | null;
  bufferedRemainder: Buffer | null; // Alt B whole-payload buffer
  bufferedOffset: number;
  bytesSent: number;
  isUnbounded: boolean;
}

interface ConnState {
  phase: "headers" | "body_fixed" | "body_chunked" | "responding" | "closed";
  headerBuf: Buffer;
  req: ParsedHeaders | null;
  // Body state
  contentLength: number;
  bodyReceived: number;
  chunkState: "size" | "data" | "data_crlf" | "trailers";
  chunkLineBuf: string;
  chunkRemaining: number;
  bodyKind: "blob" | "json" | "ignore";
  jsonChunks: Buffer[];
  jsonBytes: number;
  streamWriter: StreamingBlobWriter | null;
  bufferedWriter: BufferedBlobWriter | null;
  // Outbound state
  out: OutboundStream | null;
}

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_JSON_OP_BODY_BYTES = 32 * 1024 * 1024; // allows Alt C full DOM/AX snapshot body in tests
const STALL_TIMEOUT_MS = 1_500; // <= 2s budget (budgets.md)
const STATE_VIEW_CAP_BYTES = 2 * 1024 * 1024; // mirrors packages/daemon/src/ops.ts 2 MiB state view

function parseArgs() {
  let mode: ServerMode = "bounded-stream";
  let storeDir = "";
  let capBytes = DEFAULT_MAX_TRANSFER_BYTES;
  let chunkSize = DEFAULT_CHUNK_SIZE;
  let stallTimeoutMs = STALL_TIMEOUT_MS;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--mode=")) mode = arg.slice(7) as ServerMode;
    else if (arg.startsWith("--store=")) storeDir = arg.slice(8);
    else if (arg.startsWith("--cap-bytes=")) capBytes = Number.parseInt(arg.slice(12), 10);
    else if (arg.startsWith("--chunk-size=")) chunkSize = Number.parseInt(arg.slice(13), 10);
    else if (arg.startsWith("--stall-ms=")) stallTimeoutMs = Number.parseInt(arg.slice(11), 10);
  }
  if (!storeDir) throw new Error("--store=<dir> is required");
  return { mode, storeDir, capBytes, chunkSize, stallTimeoutMs };
}

function parseHttpHeaders(raw: string): ParsedHeaders {
  const lines = raw.split("\r\n");
  const reqLine = lines[0] ?? "";
  const [method = "GET", target = "/"] = reqLine.split(" ");
  const qIdx = target.indexOf("?");
  const path = qIdx >= 0 ? target.slice(0, qIdx) : target;
  const query = new URLSearchParams(qIdx >= 0 ? target.slice(qIdx + 1) : "");
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { method, target, path, query, headers };
}

function main() {
  const { mode, storeDir, capBytes, chunkSize, stallTimeoutMs } = parseArgs();
  const isStreaming = mode === "bounded-stream" || mode === "bounded-stream-nogc";
  const gcEveryChunks = mode === "bounded-stream" ? 16 : 0; // 16 * 64 KiB = 1 MiB reclaim cadence

  const store = new Q04Store(storeDir, "dep/proj/p21", `p21-${mode}`);
  const copy: CopyAccounting = emptyCopyAccounting();

  // Metrics
  let activeQueueBytes = 0;
  let maxQueueBytes = 0;
  let unboundedQueues = 0;
  let stalledShedCount = 0;
  let lastShedMs = 0;
  let refusedOversizeCount = 0;
  let abortedUploadCount = 0;
  let completedUploads = 0;
  let completedDownloads = 0;
  let integrityErrors = 0;

  // Alt C whole-state-snapshot accumulated history (mirrors daemon/src/state-view.ts)
  interface StateReceipt {
    seq: number;
    opId: string;
    op: string;
    url: string;
    status: string;
    tsMs: number;
    summary: string;
  }
  const stateReceipts: StateReceipt[] = [];
  const stateNetwork: Array<{ seq: number; url: string; status: number; bytes: number; method: string }> = [];
  let stateViewApproxBytes = 0;

  const activeSockets = new Set<Socket<ConnState>>();

  function trackQueueDelta(delta: number) {
    activeQueueBytes = Math.max(0, activeQueueBytes + delta);
    if (activeQueueBytes > maxQueueBytes) maxQueueBytes = activeQueueBytes;
  }

  function sendJsonResponse(sock: Socket<ConnState>, status: number, statusText: string, obj: unknown, keepAlive = false) {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    const hdr = Buffer.from(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${body.length}\r\n` +
        `Connection: ${keepAlive ? "keep-alive" : "close"}\r\n\r\n`,
      "ascii",
    );
    copy.wireTxBytes += hdr.length + body.length;
    const combined = Buffer.concat([hdr, body]);
    const written = sock.write(combined);
    if (written < combined.length) {
      const rem = combined.subarray(written);
      sock.data.phase = "responding";
      sock.data.out = {
        reader: null,
        pending: rem,
        pendingOffset: 0,
        stalledSinceMs: performance.now(),
        bufferedRemainder: null,
        bufferedOffset: 0,
        bytesSent: written,
        isUnbounded: !isStreaming && rem.length > chunkSize * 8,
      };
      if (sock.data.out.isUnbounded) unboundedQueues += 1;
      trackQueueDelta(rem.length);
      return;
    }
    if (!keepAlive) {
      sock.data.phase = "closed";
      sock.end();
    } else {
      resetForNextRequest(sock);
    }
  }

  function resetForNextRequest(sock: Socket<ConnState>) {
    sock.data.phase = "headers";
    sock.data.headerBuf = Buffer.alloc(0);
    sock.data.req = null;
    sock.data.contentLength = 0;
    sock.data.bodyReceived = 0;
    sock.data.chunkState = "size";
    sock.data.chunkLineBuf = "";
    sock.data.chunkRemaining = 0;
    sock.data.bodyKind = "ignore";
    sock.data.jsonChunks = [];
    sock.data.jsonBytes = 0;
    sock.data.streamWriter = null;
    sock.data.bufferedWriter = null;
    sock.data.out = null;
  }

  function cleanupConn(sock: Socket<ConnState>) {
    const st = sock.data;
    if (!st) return;
    if (st.streamWriter) {
      st.streamWriter.abort();
      st.streamWriter = null;
      abortedUploadCount += 1;
    }
    if (st.bufferedWriter) {
      st.bufferedWriter.abort();
      st.bufferedWriter = null;
      abortedUploadCount += 1;
    }
    if (st.out) {
      if (st.out.pending) {
        trackQueueDelta(-(st.out.pending.length - st.out.pendingOffset));
        st.out.pending = null;
      }
      if (st.out.bufferedRemainder) {
        trackQueueDelta(-(st.out.bufferedRemainder.length - st.out.bufferedOffset));
        st.out.bufferedRemainder = null;
      }
      st.out.reader?.close();
      st.out.reader = null;
      st.out = null;
    }
    st.phase = "closed";
    activeSockets.delete(sock);
  }

  function pumpOutbound(sock: Socket<ConnState>) {
    const st = sock.data;
    const out = st.out;
    if (!out || st.phase === "closed") return;

    // 1. Flush any single pending chunk slice (Alt A bounded path or JSON tail)
    while (out.pending) {
      const slice = out.pending.subarray(out.pendingOffset);
      const n = sock.write(slice);
      if (n > 0) {
        out.pendingOffset += n;
        out.bytesSent += n;
        copy.wireTxBytes += n;
        trackQueueDelta(-n);
        out.stalledSinceMs = null;
      }
      if (out.pendingOffset >= out.pending.length) {
        out.pending = null;
        out.pendingOffset = 0;
      } else {
        // Socket send buffer full -> pause reading (zero unbounded queue growth!)
        if (out.stalledSinceMs === null) out.stalledSinceMs = performance.now();
        return;
      }
    }

    // 2. Alt B buffered whole-payload remainder (writes directly from giant whole buffer in RAM)
    if (out.bufferedRemainder) {
      while (out.bufferedOffset < out.bufferedRemainder.length) {
        const slice = out.bufferedRemainder.subarray(out.bufferedOffset);
        const n = sock.write(slice);
        if (n > 0) {
          out.bufferedOffset += n;
          out.bytesSent += n;
          copy.wireTxBytes += n;
          trackQueueDelta(-n);
        }
        if (n < slice.length) {
          // Alt B does NOT shed stalled readers; holds whole buffer in memory
          return;
        }
      }
      out.bufferedRemainder = null;
      out.bufferedOffset = 0;
      completedDownloads += 1;
      st.phase = "closed";
      sock.end();
      return;
    }

    // 3. Alt A streaming reader: pull one chunk at a time only while socket accepts bytes
    if (out.reader) {
      try {
        while (true) {
          const chunk = out.reader.nextChunk();
          if (chunk === null) {
            out.reader.close();
            out.reader = null;
            completedDownloads += 1;
            if (gcEveryChunks > 0) Bun.gc(true);
            st.phase = "closed";
            sock.end();
            return;
          }
          if (chunk.length === 0) continue;
          const n = sock.write(chunk);
          if (n > 0) {
            out.bytesSent += n;
            copy.wireTxBytes += n;
            out.stalledSinceMs = null;
          }
          if (n < chunk.length) {
            // Backpressure! Hold ONLY the unwritten remainder of this single 64 KiB chunk.
            const rem = Buffer.from(chunk.subarray(n));
            out.pending = rem;
            out.pendingOffset = 0;
            out.stalledSinceMs = performance.now();
            trackQueueDelta(rem.length);
            return;
          }
        }
      } catch (err) {
        integrityErrors += 1;
        out.reader?.close();
        out.reader = null;
        // Abort connection mid-stream (TCP RST/close before Content-Length reached) so client
        // immediately detects incomplete/corrupt download and never accepts partial bytes.
        st.phase = "closed";
        sock.terminate();
        return;
      }
    }

    // No reader and no pending bytes -> done
    st.phase = "closed";
    sock.end();
  }

  function handleArtifactDownload(sock: Socket<ConnState>, seqNum: number, req: ParsedHeaders) {
    const rec = store.readRecord(seqNum);
    if (!rec || !rec.record.ref) {
      sendJsonResponse(sock, 404, "Not Found", { error: "artifact_not_found", seq: seqNum });
      return;
    }
    const ref: Q04BlobRef = rec.record.ref;
    const blobPath = store.blobPathForRef(ref);

    if (isStreaming) {
      let reader: StreamingBlobReader;
      try {
        reader = new StreamingBlobReader(blobPath, ref, gcEveryChunks, copy);
      } catch (err) {
        integrityErrors += 1;
        sendJsonResponse(sock, 500, "Internal Server Error", {
          error: "blob_integrity_error",
          message: String(err),
        });
        return;
      }
      // Pre-read chunk 0 before sending 200 headers so header/chunk-0 corruption returns 500 JSON cleanly
      let firstChunk: Buffer | null = null;
      try {
        firstChunk = reader.nextChunk();
      } catch (err) {
        integrityErrors += 1;
        reader.close();
        sendJsonResponse(sock, 500, "Internal Server Error", {
          error: "blob_integrity_error",
          message: String(err),
        });
        return;
      }

      const hdr = Buffer.from(
        `HTTP/1.1 200 OK\r\n` +
          `Content-Type: ${ref.contentType}\r\n` +
          `Content-Length: ${ref.size}\r\n` +
          `X-Belljar-Sha256: ${ref.sha256}\r\n` +
          `X-Belljar-Record-Seq: ${seqNum}\r\n` +
          `Connection: close\r\n\r\n`,
        "ascii",
      );
      sock.data.phase = "responding";
      const initial = firstChunk && firstChunk.length > 0 ? Buffer.concat([hdr, firstChunk]) : hdr;
      const n = sock.write(initial);
      copy.wireTxBytes += n;
      sock.data.out = {
        reader: firstChunk === null ? null : reader,
        pending: n < initial.length ? Buffer.from(initial.subarray(n)) : null,
        pendingOffset: 0,
        stalledSinceMs: n < initial.length ? performance.now() : null,
        bufferedRemainder: null,
        bufferedOffset: 0,
        bytesSent: n,
        isUnbounded: false,
      };
      if (sock.data.out.pending) {
        trackQueueDelta(sock.data.out.pending.length);
      } else {
        pumpOutbound(sock);
      }
      return;
    }

    // Alt B / Alt C: buffered whole-object download (reads + decrypts entire blob into RAM)
    let plain: Buffer;
    try {
      plain = readBufferedBlob(blobPath, ref, copy);
    } catch (err) {
      integrityErrors += 1;
      sendJsonResponse(sock, 500, "Internal Server Error", {
        error: "blob_integrity_error",
        message: String(err),
      });
      return;
    }

    const wantBase64Json = req.query.get("encoding") === "json-base64";
    let bodyBuf: Buffer;
    let contentType = ref.contentType;
    if (wantBase64Json) {
      const b64 = plain.toString("base64");
      copy.base64Bytes += b64.length;
      copy.wholeObjectBuffers += 1;
      bodyBuf = Buffer.from(
        JSON.stringify({
          ok: true,
          seq: seqNum,
          sha256: ref.sha256,
          size: ref.size,
          encoding: "base64",
          data: b64,
        }),
        "utf8",
      );
      copy.wholeObjectBuffers += 1;
      contentType = "application/json";
    } else {
      bodyBuf = plain;
    }

    const hdr = Buffer.from(
      `HTTP/1.1 200 OK\r\n` +
        `Content-Type: ${contentType}\r\n` +
        `Content-Length: ${bodyBuf.length}\r\n` +
        `X-Belljar-Sha256: ${ref.sha256}\r\n` +
        `X-Belljar-Record-Seq: ${seqNum}\r\n` +
        `Connection: close\r\n\r\n`,
      "ascii",
    );
    const fullReply = Buffer.concat([hdr, bodyBuf]);
    copy.userBufferCopiesBytes += fullReply.length;
    copy.wholeObjectBuffers += 1;
    unboundedQueues += 1; // holds whole response in memory regardless of client drain rate

    sock.data.phase = "responding";
    sock.data.out = {
      reader: null,
      pending: null,
      pendingOffset: 0,
      stalledSinceMs: null,
      bufferedRemainder: fullReply,
      bufferedOffset: 0,
      bytesSent: 0,
      isUnbounded: true,
    };
    trackQueueDelta(fullReply.length);
    pumpOutbound(sock);
  }

  function finishBody(sock: Socket<ConnState>) {
    const st = sock.data;
    const req = st.req!;
    const keepAlive = (req.headers["connection"] ?? "").toLowerCase() === "keep-alive";

    if (st.bodyKind === "blob") {
      const ct = req.headers["content-type"] ?? "application/octet-stream";
      const label = req.query.get("name") ?? "artifact.bin";
      try {
        let ref: Q04BlobRef;
        if (st.streamWriter) {
          ref = st.streamWriter.finish(ct);
          st.streamWriter = null;
        } else if (st.bufferedWriter) {
          ref = st.bufferedWriter.finish(ct);
          st.bufferedWriter = null;
        } else {
          sendJsonResponse(sock, 500, "Internal Server Error", { error: "missing_writer" });
          return;
        }
        const committed = store.appendRecord(
          {
            kind: "confirm",
            confirm: { key: `artifact:${ref.uploadId}`, outcome: ref.sha256 },
            ref,
          },
          { eventType: "artifact.committed", name: label, size: ref.size, sha256: ref.sha256 },
        );
        completedUploads += 1;
        sendJsonResponse(sock, 200, "OK", {
          ok: true,
          seq: committed.seq,
          recordDigest: committed.digest,
          recordBytes: committed.bytesLen,
          ref,
        });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          refusedOversizeCount += 1;
          sendJsonResponse(sock, 413, "Payload Too Large", {
            ok: false,
            error: "payload_too_large",
            maxBytes: err.maxBytes,
            receivedBytes: err.receivedBytes,
          });
          return;
        }
        sendJsonResponse(sock, 500, "Internal Server Error", { ok: false, error: String(err) });
      }
      return;
    }

    if (st.bodyKind === "json") {
      const bodyRaw = Buffer.concat(st.jsonChunks);
      st.jsonChunks = [];
      st.jsonBytes = 0;
      const parsed = bodyRaw.length > 0 ? (JSON.parse(bodyRaw.toString("utf8")) as Record<string, unknown>) : {};

      if (req.path === "/ops") {
        const opId = String(parsed.opId ?? `op-${store.seq + 1}`);
        const op = String(parsed.op ?? "click");
        const url = String(parsed.url ?? "http://127.0.0.1/flow");
        const fixedValue = String(parsed.value ?? "ok:fixed-result-payload");
        const committed = store.appendRecord(
          {
            kind: "confirm",
            confirm: { key: opId, outcome: fixedValue },
          },
          { opId, op, url, fixedValue },
        );

        if (mode === "whole-state-snapshot") {
          const entry: StateReceipt = {
            seq: committed.seq,
            opId,
            op,
            url,
            status: "ok",
            tsMs: Date.now(),
            summary: `executed ${op} on ${url} -> ${fixedValue}`,
          };
          const netEntry = {
            seq: committed.seq,
            url: `${url}?op=${opId}`,
            status: 200,
            bytes: 1840,
            method: "POST",
          };
          stateReceipts.push(entry);
          stateNetwork.push(netEntry);
          stateViewApproxBytes += JSON.stringify(entry).length + JSON.stringify(netEntry).length + 4;
          // Bound at 2 MiB just like packages/daemon/src/ops.ts buildBoundedStateView
          while (stateViewApproxBytes > STATE_VIEW_CAP_BYTES && stateReceipts.length > 1) {
            const r = stateReceipts.shift()!;
            const n = stateNetwork.shift()!;
            stateViewApproxBytes -= JSON.stringify(r).length + JSON.stringify(n).length + 4;
          }
          sendJsonResponse(
            sock,
            200,
            "OK",
            {
              ok: true,
              opId,
              seq: committed.seq,
              recordDigest: committed.digest,
              result: { value: fixedValue },
              stateView: {
                truncated: stateViewApproxBytes >= STATE_VIEW_CAP_BYTES,
                receiptCount: stateReceipts.length,
                receipts: stateReceipts,
                network: stateNetwork,
              },
            },
            keepAlive,
          );
          return;
        }

        // Alt A / Alt B compact fixed-result op reply + Q04 cursor
        sendJsonResponse(
          sock,
          200,
          "OK",
          {
            ok: true,
            opId,
            seq: committed.seq,
            recordDigest: committed.digest,
            cursor: committed.seq,
            result: { value: fixedValue },
          },
          keepAlive,
        );
        return;
      }

      if (req.path === "/extract/snapshot") {
        // Alt C whole-state-snapshot extraction reply: returns entire DOMSnapshot + AXTree + stateView
        const domSnapshot = parsed.domSnapshot ?? "";
        const axTree = parsed.axTree ?? "";
        const rows = parsed.rows ?? [];
        const rawBytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
        copy.payloadBytes += rawBytes;
        copy.userBufferCopiesBytes += rawBytes * 2;
        copy.wholeObjectBuffers += 2;
        const committed = store.appendRecord(
          {
            kind: "confirm",
            confirm: { key: `extract-snap-${store.seq + 1}`, outcome: `bytes:${rawBytes}` },
          },
          { eventType: "extract.snapshot", rawBytes },
        );
        sendJsonResponse(
          sock,
          200,
          "OK",
          {
            ok: true,
            seq: committed.seq,
            recordDigest: committed.digest,
            rows,
            domSnapshot,
            axTree,
            stateView: {
              receipts: stateReceipts,
              network: stateNetwork,
            },
          },
          false,
        );
        return;
      }

      sendJsonResponse(sock, 404, "Not Found", { error: "unknown_json_route" });
      return;
    }

    sendJsonResponse(sock, 404, "Not Found", { error: "not_found" });
  }

  function feedBodyBytes(sock: Socket<ConnState>, slice: Buffer): boolean {
    const st = sock.data;
    if (slice.length === 0) return true;
    copy.wireRxBytes += slice.length;

    if (st.bodyKind === "blob") {
      try {
        if (st.streamWriter) {
          st.streamWriter.write(slice);
        } else if (st.bufferedWriter) {
          st.bufferedWriter.write(slice);
          trackQueueDelta(slice.length);
          if (st.bufferedWriter.bytesWritten > capBytes) {
            // Even when Alt B detects overflow on chunked stream, it already buffered >100 MiB in RAM
            const got = st.bufferedWriter.bytesWritten;
            trackQueueDelta(-got);
            st.bufferedWriter.abort();
            st.bufferedWriter = null;
            refusedOversizeCount += 1;
            sendJsonResponse(sock, 413, "Payload Too Large", {
              ok: false,
              error: "payload_too_large",
              maxBytes: capBytes,
              receivedBytes: got,
              bufferedBeforeReject: true,
            });
            return false;
          }
        }
        return true;
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          st.streamWriter = null;
          refusedOversizeCount += 1;
          sendJsonResponse(sock, 413, "Payload Too Large", {
            ok: false,
            error: "payload_too_large",
            maxBytes: err.maxBytes,
            receivedBytes: err.receivedBytes,
            bufferedBeforeReject: false,
          });
          return false;
        }
        throw err;
      }
    }

    if (st.bodyKind === "json") {
      if (st.jsonBytes + slice.length > MAX_JSON_OP_BODY_BYTES) {
        sendJsonResponse(sock, 413, "Payload Too Large", { error: "json_body_too_large" });
        return false;
      }
      st.jsonChunks.push(Buffer.from(slice));
      st.jsonBytes += slice.length;
      return true;
    }

    return true;
  }

  function processChunked(sock: Socket<ConnState>, data: Buffer): void {
    const st = sock.data;
    let off = 0;
    while (off < data.length && st.phase === "body_chunked") {
      if (st.chunkState === "size") {
        const nl = data.indexOf(0x0a, off);
        if (nl < 0) {
          st.chunkLineBuf += data.subarray(off).toString("ascii");
          return;
        }
        st.chunkLineBuf += data.subarray(off, nl + 1).toString("ascii");
        off = nl + 1;
        const sizeStr = st.chunkLineBuf.trim().split(";")[0] ?? "0";
        st.chunkLineBuf = "";
        const chunkLen = Number.parseInt(sizeStr, 16);
        if (!Number.isFinite(chunkLen) || chunkLen < 0) {
          sendJsonResponse(sock, 400, "Bad Request", { error: "bad_chunk_size" });
          return;
        }
        if (chunkLen === 0) {
          st.chunkState = "trailers";
        } else {
          st.chunkRemaining = chunkLen;
          st.chunkState = "data";
        }
      } else if (st.chunkState === "data") {
        const take = Math.min(st.chunkRemaining, data.length - off);
        const ok = feedBodyBytes(sock, data.subarray(off, off + take));
        if (!ok) return;
        off += take;
        st.chunkRemaining -= take;
        if (st.chunkRemaining === 0) {
          st.chunkState = "data_crlf";
        }
      } else if (st.chunkState === "data_crlf") {
        const b = data[off++];
        if (b === 0x0a) {
          st.chunkState = "size";
        }
      } else if (st.chunkState === "trailers") {
        const nl = data.indexOf(0x0a, off);
        if (nl < 0) {
          st.chunkLineBuf += data.subarray(off).toString("ascii");
          return;
        }
        st.chunkLineBuf += data.subarray(off, nl + 1).toString("ascii");
        off = nl + 1;
        if (st.chunkLineBuf === "\r\n" || st.chunkLineBuf === "\n") {
          st.chunkLineBuf = "";
          if (st.bufferedWriter) {
            trackQueueDelta(-st.bufferedWriter.bytesWritten);
          }
          finishBody(sock);
          return;
        }
        st.chunkLineBuf = "";
      }
    }
  }

  function startRequest(sock: Socket<ConnState>, req: ParsedHeaders, leftover: Buffer) {
    const st = sock.data;
    st.req = req;
    const keepAlive = (req.headers["connection"] ?? "").toLowerCase() === "keep-alive";

    // Immediate GET routes (no body)
    if (req.method === "GET") {
      if (req.path === "/canary") {
        sendJsonResponse(sock, 200, "OK", { ok: true, mode, tsMs: Date.now() }, keepAlive);
        return;
      }
      if (req.path === "/metrics") {
        sendJsonResponse(
          sock,
          200,
          "OK",
          {
            mode,
            pid: process.pid,
            capBytes,
            chunkSize,
            stallTimeoutMs,
            activeQueueBytes,
            maxQueueBytes,
            unboundedQueues,
            stalledShedCount,
            lastShedMs,
            refusedOversizeCount,
            abortedUploadCount,
            completedUploads,
            completedDownloads,
            integrityErrors,
            committedRecords: store.committedRecords,
            maxInlineRecordBytes: store.maxInlineRecordBytes,
            stagingFiles: store.stagingFileCount(),
            copy,
          },
          keepAlive,
        );
        return;
      }
      const artMatch = /^\/artifacts\/(\d+)\/bytes$/.exec(req.path);
      if (artMatch) {
        const seqNum = Number.parseInt(artMatch[1] ?? "0", 10);
        handleArtifactDownload(sock, seqNum, req);
        return;
      }
      sendJsonResponse(sock, 404, "Not Found", { error: "not_found", path: req.path }, keepAlive);
      return;
    }

    if (req.method === "POST") {
      const te = (req.headers["transfer-encoding"] ?? "").toLowerCase();
      const isChunked = te.includes("chunked");
      const clHeader = req.headers["content-length"];
      const contentLength = clHeader !== undefined ? Number.parseInt(clHeader, 10) : 0;

      if (req.path === "/blobs") {
        // Declared Content-Length refusal before reading/storing any bytes
        if (!isChunked && Number.isFinite(contentLength) && contentLength > capBytes) {
          refusedOversizeCount += 1;
          sendJsonResponse(sock, 413, "Payload Too Large", {
            ok: false,
            error: "payload_too_large",
            maxBytes: capBytes,
            declaredBytes: contentLength,
            bufferedBeforeReject: false,
          });
          return;
        }
        st.bodyKind = "blob";
        if (isStreaming) {
          st.streamWriter = new StreamingBlobWriter(store, capBytes, chunkSize, gcEveryChunks, copy);
        } else {
          st.bufferedWriter = new BufferedBlobWriter(store, capBytes, copy);
          unboundedQueues += 1;
        }
      } else if (req.path === "/ops" || req.path === "/extract/snapshot") {
        st.bodyKind = "json";
      } else {
        sendJsonResponse(sock, 404, "Not Found", { error: "not_found", path: req.path });
        return;
      }

      if (isChunked) {
        st.phase = "body_chunked";
        st.chunkState = "size";
        st.chunkLineBuf = "";
        st.chunkRemaining = 0;
        if (leftover.length > 0) processChunked(sock, leftover);
        return;
      }

      st.phase = "body_fixed";
      st.contentLength = Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : 0;
      st.bodyReceived = 0;
      if (st.contentLength === 0) {
        finishBody(sock);
        return;
      }
      if (leftover.length > 0) {
        const take = Math.min(leftover.length, st.contentLength);
        const ok = feedBodyBytes(sock, leftover.subarray(0, take));
        if (!ok) return;
        st.bodyReceived += take;
        if (st.bodyReceived >= st.contentLength) {
          if (st.bufferedWriter) trackQueueDelta(-st.bufferedWriter.bytesWritten);
          finishBody(sock);
        }
      }
      return;
    }

    sendJsonResponse(sock, 405, "Method Not Allowed", { error: "method_not_allowed" });
  }

  // Periodic stall watcher for Alt A bounded streaming (sheds readers stalled > stallTimeoutMs)
  const stallTimer = setInterval(() => {
    if (!isStreaming) return;
    const now = performance.now();
    for (const sock of activeSockets) {
      const out = sock.data?.out;
      if (out && out.stalledSinceMs !== null && now - out.stalledSinceMs >= stallTimeoutMs) {
        stalledShedCount += 1;
        lastShedMs = Math.round(now - out.stalledSinceMs);
        cleanupConn(sock);
        sock.terminate();
      }
    }
  }, 100);

  const server = Bun.listen<ConnState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        sock.data = {
          phase: "headers",
          headerBuf: Buffer.alloc(0),
          req: null,
          contentLength: 0,
          bodyReceived: 0,
          chunkState: "size",
          chunkLineBuf: "",
          chunkRemaining: 0,
          bodyKind: "ignore",
          jsonChunks: [],
          jsonBytes: 0,
          streamWriter: null,
          bufferedWriter: null,
          out: null,
        };
        activeSockets.add(sock);
      },
      data(sock, raw) {
        const st = sock.data;
        if (st.phase === "closed" || st.phase === "responding") return;
        const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);

        if (st.phase === "headers") {
          st.headerBuf = st.headerBuf.length > 0 ? Buffer.concat([st.headerBuf, data]) : Buffer.from(data);
          const sep = st.headerBuf.indexOf("\r\n\r\n");
          if (sep < 0) {
            if (st.headerBuf.length > MAX_HEADER_BYTES) {
              sendJsonResponse(sock, 431, "Request Header Fields Too Large", { error: "headers_too_large" });
            }
            return;
          }
          const hdrStr = st.headerBuf.subarray(0, sep).toString("ascii");
          const leftover = st.headerBuf.subarray(sep + 4);
          st.headerBuf = Buffer.alloc(0);
          const req = parseHttpHeaders(hdrStr);
          startRequest(sock, req, leftover);
          return;
        }

        if (st.phase === "body_fixed") {
          const rem = st.contentLength - st.bodyReceived;
          const take = Math.min(data.length, rem);
          const ok = feedBodyBytes(sock, data.subarray(0, take));
          if (!ok) return;
          st.bodyReceived += take;
          if (st.bodyReceived >= st.contentLength) {
            if (st.bufferedWriter) trackQueueDelta(-st.bufferedWriter.bytesWritten);
            finishBody(sock);
          }
          return;
        }

        if (st.phase === "body_chunked") {
          processChunked(sock, data);
        }
      },
      drain(sock) {
        pumpOutbound(sock);
      },
      end(sock) {
        // Client closed write half before finishing body -> cleanupConn aborts uncommitted staging file!
        if (sock.data.phase === "body_fixed" || sock.data.phase === "body_chunked") {
          cleanupConn(sock);
          sock.end();
        }
      },
      close(sock) {
        cleanupConn(sock);
      },
      error(sock) {
        cleanupConn(sock);
      },
    },
  });

  process.on("SIGTERM", () => {
    clearInterval(stallTimer);
    server.stop(true);
    process.exit(0);
  });

  process.stdout.write(`READY ${server.port} ${process.pid}\n`);
}

if (import.meta.main) {
  main();
}
