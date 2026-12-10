import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type {
  CapturedApiExchange,
  EvidenceReceiptPayload,
  NetworkReceipt,
  PreparedReceiptEvidence,
  ReceiptBackingFailure,
  ReceiptNetworkEntry,
  ReceiptVerificationResult,
  RecordingManifest,
  SignedEvidenceReceipt,
  SignedRecordEntry,
  TerminalOutcome,
} from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { sanitizeJsonValue } from "./network-capture.ts";

export class ReceiptCleanCertificationError extends BelljarError {
  readonly code = "RECEIPT_NOT_CLEAN";
  readonly outcome: TerminalOutcome;
  readonly backingFailures: readonly ReceiptBackingFailure[];

  constructor(outcome: TerminalOutcome, backingFailures: readonly ReceiptBackingFailure[]) {
    super(
      `Refusing clean "ok" receipt certification: honest outcome is "${outcome}" (${backingFailures.length} backing API failure(s))`,
    );
    this.name = "ReceiptCleanCertificationError";
    this.outcome = outcome;
    this.backingFailures = [...backingFailures];
  }
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(
        item === undefined || typeof item === "function" || typeof item === "symbol"
          ? "null"
          : canonicalJsonStringify(item),
      );
    }
    return `[${parts.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => {
      const v = obj[k];
      return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
    })
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(",")}}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function generateReceiptSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function sanitizeUrlForReceipt(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    const params = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (
        /(?:password|passwd|secret|token|api[-_]?key|auth|cookie|session|credential)|^(?:key|sig|signature|code|state|id_token|access_token|refresh_token|client_secret)$/i.test(
          k,
        )
      ) {
        params.append(k, "[REDACTED]");
      } else {
        params.append(k, v);
      }
    }
    const qs = params.toString();
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ""}`;
  } catch {
    return rawUrl;
  }
}

function evaluateHonestReceiptOutcome(params: {
  documentStatus?: number;
  networkReceipts: readonly ReceiptNetworkEntry[];
  apiExchanges?: readonly CapturedApiExchange[];
  pendingApiRequests?: ReadonlyArray<{ method: string; url: string }>;
  traceOutcome?: TerminalOutcome;
}): {
  outcome: TerminalOutcome;
  certifiedClean: boolean;
  backingFailures: ReceiptBackingFailure[];
} {
  const seen = new Set<string>();
  const backingCalls: Array<{
    method: string;
    url: string;
    status?: number;
    allowed: boolean;
    blockedReason?: string;
  }> = [];

  for (const r of params.networkReceipts) {
    if (r.resourceType !== "xhr" && r.resourceType !== "fetch") continue;
    const key = `${r.method}|${r.url}|${r.status ?? ""}|${r.allowed}`;
    if (seen.has(key)) continue;
    seen.add(key);
    backingCalls.push({
      method: r.method,
      url: r.url,
      ...(r.status !== undefined ? { status: r.status } : {}),
      allowed: r.allowed,
      ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}),
    });
  }

  for (const ex of params.apiExchanges ?? []) {
    const cleanUrl = sanitizeUrlForReceipt(ex.url);
    const key = `${ex.method}|${cleanUrl}|${ex.status}|true`;
    if (seen.has(key)) continue;
    seen.add(key);
    backingCalls.push({
      method: ex.method,
      url: cleanUrl,
      status: ex.status,
      allowed: true,
    });
  }

  const authFailures: ReceiptBackingFailure[] = [];
  const rateLimitFailures: ReceiptBackingFailure[] = [];
  const otherFailures: ReceiptBackingFailure[] = [];
  let okDataCalls = 0;

  for (const call of backingCalls) {
    if (call.status === 401 || call.status === 403) {
      authFailures.push({
        method: call.method,
        url: call.url,
        status: call.status,
        reason: call.status === 401 ? "backing_api_401_unauthorized" : "backing_api_403_forbidden",
      });
    } else if (call.status === 429) {
      rateLimitFailures.push({
        method: call.method,
        url: call.url,
        status: call.status,
        reason: "backing_api_429_rate_limited",
      });
    } else if (!call.allowed || (call.status !== undefined && call.status >= 400)) {
      otherFailures.push({
        method: call.method,
        url: call.url,
        ...(call.status !== undefined ? { status: call.status } : {}),
        reason: !call.allowed
          ? call.blockedReason === "response_incomplete"
            ? "backing_api_incomplete_response"
            : `backing_api_blocked:${call.blockedReason ?? "failed"}`
          : (call.status ?? 0) >= 500
            ? `backing_api_${call.status}_server_error`
            : `backing_api_${call.status}_client_error`,
      });
    } else if (call.status !== undefined && call.status >= 200 && call.status < 300) {
      okDataCalls += 1;
    }
  }

  for (const pending of params.pendingApiRequests ?? []) {
    otherFailures.push({
      method: pending.method,
      url: sanitizeUrlForReceipt(pending.url),
      reason: "backing_api_incomplete_in_flight",
    });
  }

  const backingFailures = [...authFailures, ...rateLimitFailures, ...otherFailures];

  if (authFailures.length > 0) {
    return {
      outcome: okDataCalls > 0 ? "source_partial" : "not_authorized",
      certifiedClean: false,
      backingFailures,
    };
  }

  if (rateLimitFailures.length > 0) {
    return {
      outcome: okDataCalls > 0 ? "source_partial" : "source_blocked",
      certifiedClean: false,
      backingFailures,
    };
  }

  if (otherFailures.length > 0) {
    return {
      outcome: "source_partial",
      certifiedClean: false,
      backingFailures,
    };
  }

  if (params.traceOutcome && params.traceOutcome !== "ok") {
    return {
      outcome: params.traceOutcome,
      certifiedClean: false,
      backingFailures: [],
    };
  }

  if (params.documentStatus === 401 || params.documentStatus === 403) {
    return {
      outcome: "not_authorized",
      certifiedClean: false,
      backingFailures: [],
    };
  }

  if (params.documentStatus === 429) {
    return {
      outcome: "source_blocked",
      certifiedClean: false,
      backingFailures: [],
    };
  }

  if (params.documentStatus !== undefined && params.documentStatus >= 400) {
    return {
      outcome: "source_partial",
      certifiedClean: false,
      backingFailures: [],
    };
  }

  return {
    outcome: "ok",
    certifiedClean: true,
    backingFailures: [],
  };
}

export interface PrepareReceiptEvidenceInput {
  leaseId: string;
  generation: number;
  principalId: string;
  engineVersion: string;
  engineDigest: string;
  sourceUrl: string;
  documentStatus?: number;
  traceOutcome?: TerminalOutcome;
  networkReceipts: readonly NetworkReceipt[];
  apiExchanges?: readonly CapturedApiExchange[];
  pendingApiRequests?: ReadonlyArray<{ method: string; url: string }>;
  redactedFields?: readonly string[];
  recording?: RecordingManifest;
}

export interface SignPreparedReceiptOptions {
  records: readonly unknown[];
  privateKeyPem: string;
  keyId?: string;
  manifestDigest?: string;
  redactedFields?: readonly string[];
  requireClean?: boolean;
}

export interface SignEvidenceReceiptInput extends PrepareReceiptEvidenceInput {
  manifestDigest?: string;
  records: readonly unknown[];
  privateKeyPem: string;
  keyId?: string;
  requireClean?: boolean;
}

export function prepareReceiptEvidence(input: PrepareReceiptEvidenceInput): PreparedReceiptEvidence {
  const redactedSet = new Set<string>(input.redactedFields ?? []);
  const summarizedNetwork: ReceiptNetworkEntry[] = input.networkReceipts.map((r) => ({
    method: r.method,
    url: sanitizeUrlForReceipt(r.url),
    resourceType: r.resourceType,
    ...(r.status !== undefined ? { status: r.status } : {}),
    allowed: r.allowed,
    ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}),
    bytesReceived: r.bytesReceived,
  }));

  let finalOrigin = "";
  try {
    finalOrigin = new URL(input.sourceUrl).origin;
  } catch {
    finalOrigin = "";
  }

  const resolvedDocStatus =
    input.documentStatus ??
    [...input.networkReceipts].reverse().find((r) => r.resourceType === "document" && r.status !== undefined)
      ?.status;

  const honest = evaluateHonestReceiptOutcome({
    ...(resolvedDocStatus !== undefined ? { documentStatus: resolvedDocStatus } : {}),
    networkReceipts: summarizedNetwork,
    ...(input.apiExchanges ? { apiExchanges: input.apiExchanges } : {}),
    ...(input.pendingApiRequests ? { pendingApiRequests: input.pendingApiRequests } : {}),
    ...(input.traceOutcome ? { traceOutcome: input.traceOutcome } : {}),
  });

  return {
    schemaVersion: "1.0",
    leaseId: input.leaseId,
    generation: input.generation,
    principalId: input.principalId,
    engineVersion: input.engineVersion,
    engineDigest: input.engineDigest,
    sourceUrl: sanitizeUrlForReceipt(input.sourceUrl),
    finalOrigin,
    ...(resolvedDocStatus !== undefined ? { documentStatus: resolvedDocStatus } : {}),
    outcome: honest.outcome,
    certifiedClean: honest.certifiedClean,
    backingFailures: honest.backingFailures,
    redactionVersion: "1.0",
    redactedFields: [...redactedSet].sort(),
    networkReceipts: summarizedNetwork,
    ...(input.recording
      ? {
          recording: {
            recordingId: input.recording.recordingId,
            frameCount: input.recording.frameCount,
            totalBytes: input.recording.totalBytes,
            manifestSha256: input.recording.manifestSha256,
          },
        }
      : {}),
  };
}

export function signPreparedReceiptEvidence(
  prepared: PreparedReceiptEvidence,
  options: SignPreparedReceiptOptions,
): SignedEvidenceReceipt {
  if (options.requireClean && (!prepared.certifiedClean || prepared.outcome !== "ok")) {
    throw new ReceiptCleanCertificationError(prepared.outcome, prepared.backingFailures);
  }

  const redactedSet = new Set<string>([...prepared.redactedFields, ...(options.redactedFields ?? [])]);
  const signedRecords: SignedRecordEntry[] = options.records.map((raw, idx) => {
    const sanitized = sanitizeJsonValue(raw, redactedSet);
    const idCandidate =
      sanitized && typeof sanitized === "object" && "id" in (sanitized as Record<string, unknown>)
        ? String((sanitized as Record<string, unknown>).id)
        : `rec-${idx + 1}`;
    return {
      recordId: idCandidate,
      sha256: sha256Hex(canonicalJsonStringify(sanitized)),
      data: sanitized,
    };
  });

  const recordsManifestSha256 = sha256Hex(canonicalJsonStringify(signedRecords));

  const payload: EvidenceReceiptPayload = {
    ...prepared,
    receiptId: randomUUID(),
    issuedAt: new Date().toISOString(),
    ...(options.manifestDigest ? { manifestDigest: options.manifestDigest } : {}),
    redactedFields: [...redactedSet].sort(),
    records: signedRecords,
    recordsManifestSha256,
  };

  const canonical = canonicalJsonStringify(payload);
  const payloadSha256 = sha256Hex(canonical);
  const signature = sign(null, Buffer.from(canonical, "utf8"), options.privateKeyPem).toString("base64");

  return {
    payload,
    payloadSha256,
    keyId: options.keyId ?? "belljar-receipt-key-1",
    algorithm: "Ed25519",
    signature,
  };
}

export function signEvidenceReceipt(input: SignEvidenceReceiptInput): SignedEvidenceReceipt {
  const prepared = prepareReceiptEvidence(input);
  return signPreparedReceiptEvidence(prepared, {
    records: input.records,
    privateKeyPem: input.privateKeyPem,
    ...(input.keyId ? { keyId: input.keyId } : {}),
    ...(input.manifestDigest ? { manifestDigest: input.manifestDigest } : {}),
    ...(input.redactedFields ? { redactedFields: input.redactedFields } : {}),
    ...(input.requireClean !== undefined ? { requireClean: input.requireClean } : {}),
  });
}

export function verifyReceipt(
  receipt: SignedEvidenceReceipt,
  publicKeyPem: string,
): ReceiptVerificationResult {
  const errors: string[] = [];

  if (receipt.algorithm !== "Ed25519") {
    errors.push(`unsupported signature algorithm: ${String(receipt.algorithm)}`);
  }

  const canonical = canonicalJsonStringify(receipt.payload);
  const computedPayloadSha = sha256Hex(canonical);
  if (computedPayloadSha !== receipt.payloadSha256) {
    errors.push(`payloadSha256 mismatch (expected ${receipt.payloadSha256}, computed ${computedPayloadSha})`);
  }

  for (const record of receipt.payload.records) {
    const computedRecordSha = sha256Hex(canonicalJsonStringify(record.data));
    if (computedRecordSha !== record.sha256) {
      errors.push(`record ${record.recordId} sha256 mismatch`);
    }
  }

  const computedRecordsManifest = sha256Hex(canonicalJsonStringify(receipt.payload.records));
  if (computedRecordsManifest !== receipt.payload.recordsManifestSha256) {
    errors.push("recordsManifestSha256 mismatch");
  }

  let sigValid = false;
  try {
    sigValid = verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKeyPem,
      Buffer.from(receipt.signature, "base64"),
    );
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    errors.push("invalid Ed25519 signature");
  }

  // Honest-outcome cross-check: a 200 HTML shell with 401/403/5xx backing XHR/fetch MUST NOT certify ok!
  const reEvaluated = evaluateHonestReceiptOutcome({
    ...(receipt.payload.documentStatus !== undefined
      ? { documentStatus: receipt.payload.documentStatus }
      : {}),
    networkReceipts: receipt.payload.networkReceipts,
  });
  if (!reEvaluated.certifiedClean && (receipt.payload.certifiedClean || receipt.payload.outcome === "ok")) {
    errors.push(
      `dishonest clean certification: backing API failures require "${reEvaluated.outcome}", not "${receipt.payload.outcome}"`,
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
