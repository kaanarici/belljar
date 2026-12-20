// SPDX-License-Identifier: Apache-2.0
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { mapStrings } from "./executor/batch.ts";
import { canonicalJsonStringify } from "./receipts.ts";
import {
  type JsonValue,
  markInProcessSignedTrace,
  normalizeTraceStep,
  type SignedTrace,
  scrubEmbeddedUrls,
  stripSecretHeaders,
  TRACE_FORMAT,
  TRACE_HTTP_BODY_LIMIT,
  type TraceEntry,
  type TraceHeader,
  type TraceSignature,
  type TraceTargetDescriptor,
  toJsonValue,
} from "./trace-format.ts";

export { scrubTraceUrl, type TraceTargetDescriptor, TraceVerificationError } from "./trace-format.ts";
export { createHermeticReplayer, HermeticReplayMissError, parseAndVerifyTrace } from "./trace-reader.ts";

function boundBody(body: unknown): { responseBody?: JsonValue; responseBodyTruncated?: true } {
  const json = toJsonValue(body);
  if (json === undefined) return {};
  const text = typeof json === "string" ? json : canonicalJsonStringify(json);
  if (text.length <= TRACE_HTTP_BODY_LIMIT) return { responseBody: json };
  return { responseBody: text.slice(0, TRACE_HTTP_BODY_LIMIT), responseBodyTruncated: true };
}

export interface TraceHttpInput {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly contentType?: string;
  readonly requestHeaders?: Readonly<Record<string, string>>;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly responseBody?: unknown;
  readonly credentialed?: boolean;
}

export interface TraceRecorderOptions {
  readonly principalId: string;
  readonly startUrl: string;
  readonly traceId?: string;
  readonly now?: () => number;
  /**
   * Secret vault (or any string redactor) applied to every recorded string before signing. Pass the
   * session's vault so raw, URL-encoded, base64 and truncated variants are all redacted.
   */
  readonly redact?: Contracts.SecretResolver | ((text: string) => string);
}

export class TraceRecorder {
  readonly header: TraceHeader;
  private readonly lines: string[] = [];
  /** `@eN` → role/name from snapshots on the current page; refs are per page, so navigation clears it. */
  private readonly targets = new Map<string, TraceTargetDescriptor>();
  private readonly now: () => number;
  private readonly redact?: (text: string) => string;
  private seq = 0;
  private droppedExchanges = 0;
  private finalized = false;

  constructor(options: TraceRecorderOptions) {
    this.now = options.now ?? Date.now;
    const redact = options.redact;
    this.redact = typeof redact === "function" ? redact : redact ? (text) => redact.redact(text) : undefined;
    this.header = {
      kind: "header",
      format: TRACE_FORMAT,
      traceId: options.traceId ?? randomUUID(),
      principalId: options.principalId,
      createdAtMs: this.now(),
      startUrl: this.scrub(options.startUrl),
    };
    this.lines.push(canonicalJsonStringify(this.header));
  }

  recordNavigate(nav: { url: string; finalUrl: string; status?: number }): void {
    this.targets.clear();
    this.push({ kind: "navigate", url: nav.url, finalUrl: nav.finalUrl, status: nav.status });
  }

  /** Pass the whole `PageSnapshot` so later `@eN` actions record their target's role and name. */
  recordSnapshot(
    snapshot: Pick<Contracts.PageSnapshot, "url" | "snapshotId" | "tree" | "estimatedTokens"> & {
      readonly nodes?: Readonly<Record<string, Contracts.SnapshotNode>>;
    },
  ): void {
    const { url, snapshotId, tree, estimatedTokens } = snapshot;
    for (const node of Object.values(snapshot.nodes ?? {})) this.targets.set(node.ref, describeNode(node));
    this.push({ kind: "snapshot", url, snapshotId, tree, estimatedTokens });
  }

  recordAction(
    step: Contracts.ActionStep,
    receipt: Pick<Contracts.ActReceipt, "effect" | "url" | "evidence">,
    options: { readonly targetDescriptor?: TraceTargetDescriptor } = {},
  ): void {
    const target = "target" in step ? step.target : undefined;
    this.push({
      kind: "action",
      step: normalizeTraceStep(step),
      effect: receipt.effect,
      refusalReason: receipt.effect === "refused" ? receipt.evidence.reason : undefined,
      urlAfter: receipt.url,
      requestMatched: receipt.evidence.requestMatched,
      targetDescriptor:
        options.targetDescriptor ??
        (typeof target === "string"
          ? this.targets.get(target)
          : target && typeof target.ref === "string"
            ? describeNode(target as Contracts.SnapshotNode)
            : undefined),
    });
    if (step.op === "goto") this.targets.clear();
  }

  recordHttp(exchange: TraceHttpInput): void {
    this.push({
      kind: "http",
      method: exchange.method.toUpperCase(),
      url: redactUrl(exchange.url),
      status: exchange.status,
      contentType: exchange.contentType,
      requestHeaders: stripSecretHeaders(exchange.requestHeaders),
      responseHeaders: stripSecretHeaders(exchange.responseHeaders),
      ...boundBody(exchange.responseBody),
      ...(exchange.credentialed ? { credentialed: true } : {}),
    });
  }

  recordGap(gap: { readonly reason: "http_ring_overrun"; readonly dropped: number }): void {
    if (!Number.isSafeInteger(gap.dropped) || gap.dropped <= 0) return;
    this.droppedExchanges += gap.dropped;
    this.push({
      kind: "gap",
      reason: gap.reason,
      dropped: gap.dropped,
    });
  }

  /** Signs every preceding line; generates an ephemeral key when none is given. */
  finalize(privateKeyPem?: string): SignedTrace {
    if (this.finalized) throw new Error("Trace already finalized.");
    this.finalized = true;
    const keyPem =
      privateKeyPem ?? generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    const publicKeyPem = createPublicKey(keyPem).export({ type: "spki", format: "pem" }).toString();
    const body = `${this.lines.join("\n")}\n`;
    const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
    const footer: TraceSignature = {
      kind: "signature",
      entryCount: this.lines.length,
      sha256,
      algorithm: "ed25519",
      signatureBase64: sign(null, Buffer.from(body, "utf8"), keyPem).toString("base64"),
      publicKeyPem,
    };
    return markInProcessSignedTrace({
      ndjson: `${body}${canonicalJsonStringify(footer)}\n`,
      traceId: this.header.traceId,
      entryCount: this.lines.length,
      sha256,
      publicKeyPem,
      ...(this.droppedExchanges > 0 ? { droppedExchanges: this.droppedExchanges } : {}),
    });
  }

  private push(entry: Record<string, unknown> & { kind: TraceEntry["kind"] }): void {
    if (this.finalized) throw new Error("Trace already finalized.");
    this.seq++;
    const payload = { ...entry, seq: this.seq, timestampMs: this.now() };
    this.lines.push(canonicalJsonStringify(mapStrings(payload, (text) => this.scrub(text))));
  }

  /** Vault redaction, then credential URL params (`token`, `code`, `sig`, …) anywhere in the text. */
  private scrub(text: string): string {
    return scrubEmbeddedUrls(this.redact ? this.redact(text) : text);
  }
}

function describeNode(node: Pick<Contracts.SnapshotNode, "role" | "name">): TraceTargetDescriptor {
  return node.name ? { role: node.role, name: node.name } : { role: node.role };
}
