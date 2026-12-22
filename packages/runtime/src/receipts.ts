// SPDX-License-Identifier: Apache-2.0
// Signed evidence of where data came from. It only calls a page clean if the page's own API calls went well too.
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { BelljarError, canonicalWireJson, isPlainObject, sha256Hex } from "@belljar/contracts";
import { shownUrl, withoutCredentials } from "./redaction.ts";

export class ReceiptCleanCertificationError extends BelljarError {
  readonly code = "RECEIPT_NOT_CLEAN";

  constructor(
    readonly outcome: Contracts.TerminalOutcome,
    readonly backingFailures: readonly Contracts.ReceiptBackingFailure[],
  ) {
    super(
      `Refusing clean "ok" receipt certification: honest outcome is "${outcome}" (${backingFailures.length} backing API failure(s))`,
    );
    this.name = "ReceiptCleanCertificationError";
  }
}

export function generateReceiptSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

const hashOf = (value: unknown) => sha256Hex(canonicalWireJson(value));
const urlOf = (url: string) => shownUrl(url, new Set()).url;

interface Observed {
  readonly documentStatus?: number;
  readonly networkReceipts: readonly Contracts.ReceiptNetworkEntry[];
  readonly apiExchanges?: readonly Contracts.CapturedApiExchange[];
  /** API calls nobody had answered yet. */
  readonly pendingApiRequests?: readonly { readonly method: string; readonly url: string }[];
  readonly traceOutcome?: Contracts.TerminalOutcome;
}

const REASONS = new Map([
  [401, "backing_api_401_unauthorized"],
  [403, "backing_api_403_forbidden"],
  [429, "backing_api_429_rate_limited"],
]);

/** What a page is worth, going by the calls behind it. They outrank how the document and the session look. */
function judge({ documentStatus = 200, traceOutcome = "ok", ...observed }: Observed) {
  const { networkReceipts, apiExchanges = [], pendingApiRequests = [] } = observed;
  const seen = new Set<string>();
  const failures: Contracts.ReceiptBackingFailure[] = [];
  let answers = 0;
  const note = (method: string, url: string, status = 0, stopped?: string) => {
    const call = JSON.stringify([method, url, status, stopped === undefined]);
    if (seen.has(call)) return;
    seen.add(call);
    const wrong = status >= 400 && `backing_api_${status}_${status >= 500 ? "server" : "client"}_error`;
    const reason = REASONS.get(status) ?? stopped ?? wrong;
    if (reason) failures.push({ method, url, reason, ...(status && { status }) });
    else if (status >= 200 && status < 300) answers += 1;
  };
  for (const { method, url, status, resourceType, allowed, blockedReason: why } of networkReceipts) {
    if (resourceType !== "xhr" && resourceType !== "fetch") continue;
    const isCut = why === "response_incomplete";
    const stopped = isCut ? "backing_api_incomplete_response" : `backing_api_blocked:${why || "failed"}`;
    note(method, url, status, allowed ? undefined : stopped);
  }
  for (const { method, url, status } of apiExchanges) note(method, urlOf(url), status);
  for (const { method, url } of pendingApiRequests)
    failures.push({ method, url: urlOf(url), reason: "backing_api_incomplete_in_flight" });

  const isDenied = (status?: number) => status === 401 || status === 403;
  const denied = failures.filter(({ status }) => isDenied(status));
  const limited = failures.filter(({ status }) => status === 429);
  const others = failures.filter((failure) => !denied.includes(failure) && !limited.includes(failure));
  let outcome = traceOutcome;
  if (denied.length || limited.length)
    outcome = answers ? "source_partial" : denied.length ? "not_authorized" : "source_blocked";
  else if (others.length) outcome = "source_partial";
  else if (traceOutcome === "ok" && documentStatus >= 400)
    outcome = isDenied(documentStatus)
      ? "not_authorized"
      : documentStatus === 429
        ? "source_blocked"
        : "source_partial";
  return { outcome, certifiedClean: outcome === "ok", backingFailures: [...denied, ...limited, ...others] };
}

export interface ReceiptFacts extends Observed {
  readonly leaseId: string;
  readonly generation: number;
  readonly principalId: string;
  readonly engineVersion: string;
  readonly engineDigest: string;
  readonly sourceUrl: string;
  readonly redactedFields?: readonly string[];
  readonly recording?: Contracts.RecordingManifest;
}

/** Everything a receipt says, apart from the records and the signature. */
export function prepareReceiptEvidence(facts: ReceiptFacts): Contracts.PreparedReceiptEvidence {
  const { leaseId, generation, principalId, engineVersion, engineDigest, sourceUrl, recording } = facts;
  const networkReceipts = facts.networkReceipts.map(
    ({ method, url, resourceType, status, allowed, blockedReason, bytesReceived }) => ({
      method,
      url: urlOf(url),
      resourceType,
      status,
      allowed,
      blockedReason,
      bytesReceived,
    }),
  );
  const isDocument = ({ resourceType, status }: Contracts.ReceiptNetworkEntry) =>
    resourceType === "document" && status !== undefined;
  const documentStatus = facts.documentStatus ?? networkReceipts.findLast(isDocument)?.status;
  const { recordingId = "", frameCount = 0, totalBytes = 0, manifestSha256 = "" } = recording ?? {};
  return {
    schemaVersion: "1.0",
    redactionVersion: "1.0",
    leaseId,
    generation,
    principalId,
    engineVersion,
    engineDigest,
    documentStatus,
    networkReceipts,
    ...judge({ ...facts, documentStatus, networkReceipts }),
    sourceUrl: urlOf(sourceUrl),
    finalOrigin: URL.parse(sourceUrl)?.origin ?? "",
    redactedFields: [...new Set(facts.redactedFields)].sort(),
    recording: recording && { recordingId, frameCount, totalBytes, manifestSha256 },
  };
}

export interface ReceiptSigning {
  readonly records: readonly unknown[];
  readonly privateKeyPem: string;
  readonly keyId?: string;
  readonly manifestDigest?: string;
  /** Refuse unless the page and everything behind it went well. */
  readonly requireClean?: boolean;
}

export function signPreparedReceiptEvidence(
  prepared: Contracts.PreparedReceiptEvidence,
  signing: ReceiptSigning,
): Contracts.SignedEvidenceReceipt {
  const { records: given, privateKeyPem, keyId = "belljar-receipt-key-1", manifestDigest } = signing;
  if (signing.requireClean && !(prepared.certifiedClean && prepared.outcome === "ok"))
    throw new ReceiptCleanCertificationError(prepared.outcome, prepared.backingFailures);
  const left = new Set(prepared.redactedFields);
  const records = given.map((record, i) => {
    const data = withoutCredentials(record, left);
    const recordId = isPlainObject(data) && "id" in data ? String(data.id) : `rec-${i + 1}`;
    return { recordId, sha256: hashOf(data), data };
  });
  const payload: Contracts.EvidenceReceiptPayload = {
    ...prepared,
    receiptId: randomUUID(),
    issuedAt: new Date().toISOString(),
    manifestDigest,
    records,
    redactedFields: [...left].sort(),
    recordsManifestSha256: hashOf(records),
  };
  const signature = sign(null, Buffer.from(canonicalWireJson(payload)), privateKeyPem).toString("base64");
  return { payload, payloadSha256: hashOf(payload), keyId, algorithm: "Ed25519", signature };
}

export function verifyReceipt(
  { payload, payloadSha256, algorithm, signature }: Contracts.SignedEvidenceReceipt,
  publicKeyPem: string,
): Contracts.ReceiptVerificationResult {
  const errors: string[] = [];
  const check = (isTrue: boolean, error: string) => void (isTrue || errors.push(error));
  const isSigned = () => {
    try {
      const signed = Buffer.from(canonicalWireJson(payload));
      return verify(null, signed, publicKeyPem, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  };
  check(algorithm === "Ed25519", `unsupported signature algorithm: ${algorithm}`);
  check(hashOf(payload) === payloadSha256, "payloadSha256 mismatch");
  for (const { recordId, sha256, data } of payload.records)
    check(hashOf(data) === sha256, `record ${recordId} sha256 mismatch`);
  check(hashOf(payload.records) === payload.recordsManifestSha256, "recordsManifestSha256 mismatch");
  check(isSigned(), "invalid Ed25519 signature");
  const { outcome, certifiedClean } = judge({ ...payload });
  check(
    certifiedClean || !(payload.certifiedClean || payload.outcome === "ok"),
    `dishonest clean certification: backing API failures require "${outcome}", not "${payload.outcome}"`,
  );
  return { valid: errors.length === 0, errors };
}
