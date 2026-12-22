// SPDX-License-Identifier: Apache-2.0
import { createHash, createPublicKey, verify } from "node:crypto";
import type { ActionStep } from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { canonicalJsonStringify } from "./receipts.ts";
import * as Trace from "./trace-format.ts";

export class HermeticReplayMissError extends BelljarError {
  readonly code = "hermetic_replay_miss";
  constructor(detail: string) {
    super(`Hermetic replay miss: ${detail}`);
    this.name = "HermeticReplayMissError";
  }
}

type FieldType = "string" | "number" | "boolean" | "object" | "headers" | "json";
type FieldSpec = Readonly<Record<string, FieldType>>;
const STAMP: FieldSpec = { seq: "number", timestampMs: "number" };
const SHAPES: Readonly<Record<string, { req: FieldSpec; opt?: FieldSpec }>> = {
  header: {
    req: {
      format: "string",
      traceId: "string",
      principalId: "string",
      createdAtMs: "number",
      startUrl: "string",
    },
  },
  navigate: { req: { ...STAMP, url: "string", finalUrl: "string" }, opt: { status: "number" } },
  snapshot: {
    req: { ...STAMP, url: "string", snapshotId: "number", tree: "string", estimatedTokens: "number" },
  },
  action: {
    req: { ...STAMP, step: "object", effect: "string", urlAfter: "string" },
    opt: { refusalReason: "string", requestMatched: "object", targetDescriptor: "object" },
  },
  http: {
    req: { ...STAMP, method: "string", url: "string", status: "number" },
    opt: {
      contentType: "string",
      requestHeaders: "headers",
      responseHeaders: "headers",
      responseBody: "json",
      responseBodyTruncated: "boolean",
      credentialed: "boolean",
    },
  },
  gap: {
    req: { ...STAMP, reason: "string", dropped: "number" },
  },
  signature: {
    req: { entryCount: "number", sha256: "string", algorithm: "string", signatureBase64: "string" },
    opt: { publicKeyPem: "string" },
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function fieldOk(value: unknown, type: FieldType): boolean {
  switch (type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return isRecord(value);
    case "headers":
      return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
    case "json":
      return true;
    default:
      return typeof value === type;
  }
}

function parseLine(line: string, index: number): Record<string, unknown> & { kind: string } {
  const fail = (detail: string) =>
    new Trace.TraceVerificationError("invalid_format", `line ${index + 1}: ${detail}`);
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw fail("not JSON");
  }
  if (!isRecord(value) || typeof value.kind !== "string") throw fail("missing kind");
  if (canonicalJsonStringify(value) !== line) throw fail("not canonical JSON");
  const shape = SHAPES[value.kind];
  if (!shape) throw fail(`unknown kind ${value.kind}`);
  for (const [key, type] of Object.entries(shape.req)) {
    if (!fieldOk(value[key], type)) throw fail(`bad ${key}`);
  }
  for (const key of Object.keys(value)) {
    if (key === "kind" || key in shape.req) continue;
    const type = shape.opt?.[key];
    if (!type || !fieldOk(value[key], type)) throw fail(`unexpected ${key}`);
  }
  return { ...value, kind: value.kind };
}

function isHeader(v: Record<string, unknown>): v is Record<string, unknown> & Trace.TraceHeader {
  return v.kind === "header" && v.format === Trace.TRACE_FORMAT;
}
const ACTION_EFFECTS = new Set<unknown>([
  "confirmed",
  "partial",
  "unverifiable",
  "suspected_noop",
  "refused",
]);
function isEntry(v: Record<string, unknown>): v is Record<string, unknown> & Trace.TraceEntry {
  if (v.kind === "action") {
    const req = v.requestMatched;
    const target = v.targetDescriptor;
    return (
      ACTION_EFFECTS.has(v.effect) &&
      (target === undefined ||
        (isRecord(target) &&
          typeof target.role === "string" &&
          Object.keys(target).every(
            (key) => key === "role" || (key === "name" && typeof target.name === "string"),
          ))) &&
      isRecord(v.step) &&
      typeof v.step.op === "string" &&
      (req === undefined ||
        (isRecord(req) &&
          typeof req.method === "string" &&
          typeof req.url === "string" &&
          typeof req.status === "number"))
    );
  }
  if (v.kind === "gap") {
    return (
      (v.reason === "http_ring_overrun" || v.reason === "size_limit") &&
      typeof v.dropped === "number" &&
      Number.isSafeInteger(v.dropped) &&
      v.dropped > 0
    );
  }
  return v.kind === "navigate" || v.kind === "snapshot" || v.kind === "http";
}
function isSignature(v: Record<string, unknown>): v is Record<string, unknown> & Trace.TraceSignature {
  return v.kind === "signature" && v.algorithm === "ed25519";
}

function canonicalPublicKey(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error(`expected an Ed25519 key, got ${key.asymmetricKeyType}`);
  return key.export({ type: "spki", format: "pem" }).toString();
}

/** Parses and fail-closed verifies a signed trace. Pass `publicKeyPem` to pin the signer. */
export function parseAndVerifyTrace(ndjson: string, publicKeyPem?: string): Trace.VerifiedTrace {
  if (!ndjson.endsWith("\n"))
    throw new Trace.TraceVerificationError("invalid_format", "trace must end with a newline");
  const lines = ndjson.slice(0, -1).split("\n");
  const parsed = lines.map(parseLine);
  const [first] = parsed;
  const footer = parsed.at(-1);
  if (!first || !isHeader(first))
    throw new Trace.TraceVerificationError("invalid_format", "first line must be a header");
  if (!footer || !isSignature(footer))
    throw new Trace.TraceVerificationError("missing_signature", "last line must be a signature");
  if (footer.entryCount !== lines.length - 1)
    throw new Trace.TraceVerificationError("invalid_format", "entryCount mismatch");

  const entries: Trace.TraceEntry[] = [];
  for (const [i, value] of parsed.slice(1, -1).entries()) {
    if (!isEntry(value) || value.seq !== i + 1) {
      throw new Trace.TraceVerificationError("invalid_format", `line ${i + 2}: expected event seq ${i + 1}`);
    }
    entries.push(value);
  }

  const body = `${lines.slice(0, -1).join("\n")}\n`;
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
  if (sha256 !== footer.sha256)
    throw new Trace.TraceVerificationError("hash_mismatch", "body sha256 differs from footer");

  const signature = Buffer.from(footer.signatureBase64, "base64");
  let key: string;
  try {
    const embedded = footer.publicKeyPem === undefined ? undefined : canonicalPublicKey(footer.publicKeyPem);
    if (embedded !== undefined && embedded !== footer.publicKeyPem)
      throw new Error("non-canonical embedded key");
    const pinned = publicKeyPem === undefined ? undefined : canonicalPublicKey(publicKeyPem);
    if (pinned !== undefined && embedded !== undefined && pinned !== embedded)
      throw new Error("embedded key differs");
    const chosen = pinned ?? embedded;
    if (chosen === undefined)
      throw new Trace.TraceVerificationError("missing_signature", "no public key to verify with");
    key = chosen;
  } catch (error) {
    if (error instanceof Trace.TraceVerificationError) throw error;
    throw new Trace.TraceVerificationError(
      "signature_invalid",
      error instanceof Error ? error.message : "bad public key",
    );
  }
  const valid =
    signature.length === 64 &&
    signature.toString("base64") === footer.signatureBase64 &&
    verify(null, Buffer.from(body, "utf8"), key, signature);
  if (!valid)
    throw new Trace.TraceVerificationError("signature_invalid", "Ed25519 signature does not verify");

  return { header: first, entries, sha256, publicKeyPem: key, keyPinned: publicKeyPem !== undefined };
}

export type ReplayActionResult =
  | { readonly ok: true; readonly entry: Trace.TraceActionEntry }
  | {
      readonly ok: false;
      readonly drift: {
        readonly expected: Trace.TraceActionStep | null;
        readonly actual: Trace.TraceActionStep;
      };
    };

export interface HermeticReplayer {
  nextSnapshot(url?: string): Trace.TraceSnapshotEntry;
  replayAction(step: ActionStep): ReplayActionResult;
  fetchRecorded(method: string, url: string): Trace.TraceHttpEntry;
}

/** Offline replayer over a verified trace: no network, no browser, fail-closed on anything unrecorded. */
export function createHermeticReplayer(trace: Trace.VerifiedTrace): HermeticReplayer {
  const snapshots = trace.entries.filter((e): e is Trace.TraceSnapshotEntry => e.kind === "snapshot");
  const actions = trace.entries.filter((e): e is Trace.TraceActionEntry => e.kind === "action");
  const http = trace.entries.filter((e): e is Trace.TraceHttpEntry => e.kind === "http");
  const servedHttp = new Set<Trace.TraceHttpEntry>();
  let snapshotCursor = 0;
  let actionCursor = 0;

  return {
    nextSnapshot(url) {
      const offset = snapshots.slice(snapshotCursor).findIndex((s) => url === undefined || s.url === url);
      const entry = offset < 0 ? undefined : snapshots[snapshotCursor + offset];
      if (!entry)
        throw new HermeticReplayMissError(`no recorded snapshot${url === undefined ? "" : ` for ${url}`}`);
      snapshotCursor += offset + 1;
      return entry;
    },
    replayAction(step) {
      const actual = Trace.normalizeTraceStep(step);
      const entry = actions[actionCursor];
      if (!entry || canonicalJsonStringify(entry.step) !== canonicalJsonStringify(actual)) {
        return { ok: false, drift: { expected: entry?.step ?? null, actual } };
      }
      actionCursor++;
      return { ok: true, entry };
    },
    fetchRecorded(method, url) {
      const recordedUrl = redactUrl(url);
      const matches = http.filter((e) => e.method === method.toUpperCase() && e.url === recordedUrl);
      const entry = matches.find((e) => !servedHttp.has(e)) ?? matches.at(-1);
      if (!entry) throw new HermeticReplayMissError(`${method.toUpperCase()} ${url} was not recorded`);
      servedHttp.add(entry);
      return entry;
    },
  };
}
