// SPDX-License-Identifier: Apache-2.0
// Remote `.belljartrace` recording, listing, download, and fail-closed SHA-256 + Ed25519 verification.
import { debuglog } from "node:util";
import {
  CatalogOpError,
  ControlAuthError,
  LeaseExpiredError,
  StaleGenerationError,
  saveAtomically,
  sha256Hex,
} from "@belljar/contracts";
import {
  decodeTracePubKeyHeader,
  isValidTraceId,
  type ListLeaseTracesReply,
  MAX_TRACE_BYTES,
  type StartLeaseTraceReply,
  type StartLeaseTraceRequest,
  type StopLeaseTraceReply,
  TRACE_PUBKEY_HEADER,
  TRACE_SHA256_HEADER,
} from "@belljar/contracts/traces";
import {
  parseAndVerifyTrace,
  type SessionTraceHandle,
  type SessionTraceOptions,
  type SignedTrace,
  TraceVerificationError,
  type VerifiedTrace,
} from "@belljar/runtime";
import { type RemoteBrowserControl, RemoteHttpError } from "./remote-control.ts";

const enc = encodeURIComponent;
const log = debuglog("belljar");

/** A verified `.belljartrace` downloaded from a live or archived remote lease. */
export interface DownloadedLeaseTrace {
  readonly traceId: string;
  readonly ndjson: string;
  readonly sha256: string;
  readonly publicKeyPem: string;
  readonly bytes: number;
  readonly path?: string;
}

function mapTraceError(control: RemoteBrowserControl, error: unknown): unknown {
  if (!(error instanceof RemoteHttpError)) return error;
  if (error.status === 403 || error.code === "forbidden")
    return new ControlAuthError("capability_exceeded", control.leaseId, error.reason ?? "forbidden");
  if (error.status === 409 && (error.code === "stale_generation" || error.reason === "stale_generation"))
    return new StaleGenerationError(control.leaseId, control.generation, -1);
  if (error.status === 410 || error.code === "lease_expired")
    return new LeaseExpiredError(control.leaseId, Date.now());
  return error;
}

async function readBoundedBytes(res: Response, limit: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new RemoteHttpError({ status: 413, code: "payload_too_large", reason: "trace_too_large" });
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (declared > limit) {
    await res.body
      ?.cancel()
      .catch((error: unknown) => log(`remote-trace: body cancel failed: ${String(error)}`));
    throw tooLarge();
  }
  let data = new Uint8Array(Number.isSafeInteger(declared) && declared >= 0 ? declared : 64 * 1024);
  let bytes = 0;
  for await (const chunk of res.body ?? []) {
    const end = bytes + chunk.byteLength;
    if (end > limit) {
      await res.body
        ?.cancel()
        .catch((error: unknown) => log(`remote-trace: body cancel failed: ${String(error)}`));
      throw tooLarge();
    }
    if (end > data.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, data.byteLength * 2)));
      grown.set(data.subarray(0, bytes));
      data = grown;
    }
    data.set(chunk, bytes);
    bytes = end;
  }
  return data.subarray(0, bytes);
}

/** Verifies a `.belljartrace` response against SHA-256 + Ed25519 headers, then optionally saves it at 0600. */
export async function verifyDownloadedTraceResponse(
  res: Response,
  expected: { traceId: string; expectedSha256?: string; expectedPublicKeyPem?: string },
  destPath?: string,
): Promise<{ downloaded: DownloadedLeaseTrace; verified: VerifiedTrace }> {
  const rawBytes = await readBoundedBytes(res, MAX_TRACE_BYTES);
  const headerSha256 = res.headers.get(TRACE_SHA256_HEADER)?.trim() || undefined;
  const headerPubKeyRaw = res.headers.get(TRACE_PUBKEY_HEADER);
  const headerPubKey = headerPubKeyRaw ? decodeTracePubKeyHeader(headerPubKeyRaw) : null;
  if (headerPubKeyRaw && !headerPubKey)
    throw new TraceVerificationError("missing_signature", "invalid trace public key header");
  const expectedSha256 = expected.expectedSha256 ?? headerSha256;
  if (!expectedSha256) throw new TraceVerificationError("hash_mismatch", "missing trace sha256 digest");
  if (expected.expectedSha256 && headerSha256 && headerSha256 !== expected.expectedSha256)
    throw new TraceVerificationError("hash_mismatch", "trace sha256 header differs from stop metadata");
  const actualSha256 = sha256Hex(rawBytes);
  if (actualSha256 !== expectedSha256)
    throw new TraceVerificationError("hash_mismatch", "downloaded trace bytes sha256 mismatch");
  const pinnedPubKey = expected.expectedPublicKeyPem ?? headerPubKey;
  if (!pinnedPubKey) throw new TraceVerificationError("missing_signature", "missing trace public key header");
  const ndjson = new TextDecoder().decode(rawBytes);
  const verified = parseAndVerifyTrace(ndjson, pinnedPubKey);
  if (expected.expectedPublicKeyPem && headerPubKey) parseAndVerifyTrace(ndjson, headerPubKey);
  if (verified.header.traceId !== expected.traceId)
    throw new TraceVerificationError(
      "invalid_format",
      `traceId mismatch: expected ${expected.traceId}, got ${verified.header.traceId}`,
    );
  if (destPath !== undefined) await saveAtomically(destPath, rawBytes, MAX_TRACE_BYTES);
  return {
    verified,
    downloaded: {
      traceId: verified.header.traceId,
      ndjson,
      sha256: actualSha256,
      publicKeyPem: verified.publicKeyPem,
      bytes: rawBytes.byteLength,
      ...(destPath !== undefined ? { path: destPath } : {}),
    },
  };
}

/** Starts a daemon-side trace recording immediately and queues `pendingTraceStart` ahead of later ops. */
export function startRemoteTraceRecording(
  control: RemoteBrowserControl,
  options: SessionTraceOptions = {},
): SessionTraceHandle {
  if (options.redact !== undefined)
    throw new Error(
      "Custom redact callback is only supported on local trace recordings; remote traces redact automatically with the lease secret vault",
    );
  if (options.traceId !== undefined && !isValidTraceId(options.traceId)) throw new Error("Invalid traceId");
  const body: StartLeaseTraceRequest = {
    ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
    ...(options.recordCredentialedGets !== undefined
      ? { recordCredentialedGets: options.recordCredentialedGets }
      : {}),
  };
  let traceId = options.traceId ?? "";
  let startedAtMs = Date.now();
  let droppedExchanges = 0;
  let stopped = false;
  const startPromise = control
    .traceRequest("/start", { method: "POST", body, ifMatch: true })
    .then(async (res) => {
      const reply = (await res.json()) as StartLeaseTraceReply;
      traceId = reply.traceId;
      startedAtMs = reply.startedAtMs;
      return reply;
    })
    .catch((error: unknown) => {
      throw mapTraceError(control, error);
    });
  // Keep delayed stop() callers from tripping unhandledRejection; stop() and callOp() still rethrow.
  startPromise.catch((error: unknown) => log(`remote-trace: start deferred error: ${String(error)}`));
  control.setPendingTraceStart(startPromise);
  return {
    get traceId() {
      return traceId;
    },
    get startedAtMs() {
      return startedAtMs;
    },
    get droppedExchanges() {
      return droppedExchanges;
    },
    get recorder(): never {
      throw new Error("Remote TraceRecorder lives on the daemon; call stop() to fetch the SignedTrace");
    },
    async stop(privateKeyPem?: string): Promise<SignedTrace> {
      if (privateKeyPem !== undefined)
        throw new Error(
          "Remote trace recordings are signed server-side; do not pass privateKeyPem over the network",
        );
      if (stopped) throw new Error("Trace recording already stopped");
      await startPromise;
      stopped = true;
      let stopReply: StopLeaseTraceReply;
      let fileRes: Response;
      try {
        stopReply = (await (
          await control.traceRequest("/stop", { method: "POST", ifMatch: true })
        ).json()) as StopLeaseTraceReply;
        if (!isValidTraceId(stopReply.traceId))
          throw new TraceVerificationError("invalid_format", "daemon returned invalid traceId");
        traceId = stopReply.traceId;
        droppedExchanges = stopReply.droppedExchanges;
        fileRes = await control.traceRequest(`/${enc(stopReply.traceId)}`, { method: "GET" });
      } catch (error) {
        throw mapTraceError(control, error);
      }
      const { downloaded, verified } = await verifyDownloadedTraceResponse(fileRes, {
        traceId: stopReply.traceId,
        expectedSha256: stopReply.sha256,
        expectedPublicKeyPem: stopReply.publicKeyPem,
      });
      return {
        ndjson: downloaded.ndjson,
        traceId: verified.header.traceId,
        entryCount: verified.entries.length + 1,
        sha256: verified.sha256,
        publicKeyPem: verified.publicKeyPem,
        ...(stopReply.droppedExchanges > 0 ? { droppedExchanges: stopReply.droppedExchanges } : {}),
      };
    },
  };
}

export async function listRemoteLeaseTraces(control: RemoteBrowserControl): Promise<ListLeaseTracesReply> {
  try {
    return (await (await control.traceRequest("", { method: "GET" })).json()) as ListLeaseTracesReply;
  } catch (error) {
    throw mapTraceError(control, error);
  }
}

export async function downloadRemoteLeaseTrace(
  control: RemoteBrowserControl,
  traceId: string,
  destPath?: string,
): Promise<DownloadedLeaseTrace> {
  if (!isValidTraceId(traceId)) throw new CatalogOpError("invalid_argument", "invalid_trace_id");
  try {
    const res = await control.traceRequest(`/${enc(traceId)}`, { method: "GET" });
    return (await verifyDownloadedTraceResponse(res, { traceId }, destPath)).downloaded;
  } catch (error) {
    throw mapTraceError(control, error);
  }
}
