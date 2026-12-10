import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type {
  ActionEffect,
  ActionStep,
  ActReceipt,
  ObservedActionRequest,
  PageSnapshot,
  SecretResolver,
  SnapshotNode,
} from "@belljar/contracts";
import { BelljarError } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { mapStrings } from "./executor/batch.ts";
import { canonicalJsonStringify } from "./receipts.ts";

export const TRACE_FORMAT = "belljar-trace/v1";
export const TRACE_FILE_EXTENSION = ".belljartrace";
export const TRACE_HTTP_BODY_LIMIT = 64 * 1024;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** `ActionStep` in JSON form: RegExps become `/source/flags`, node targets become their `@eN` ref. */
export type TraceActionStep = { readonly op: string } & { readonly [key: string]: JsonValue };

export interface TraceHeader {
  readonly kind: "header";
  readonly format: typeof TRACE_FORMAT;
  readonly traceId: string;
  readonly principalId: string;
  readonly createdAtMs: number;
  readonly startUrl: string;
}

/** Semantic identity of an action's target, so replay re-finds it by role and name instead of by `@eN` position. */
export interface TraceTargetDescriptor {
  readonly role: string;
  readonly name?: string;
}

interface Stamped {
  readonly seq: number;
  readonly timestampMs: number;
}

export type TraceEntry =
  | (Stamped & {
      readonly kind: "navigate";
      readonly url: string;
      readonly finalUrl: string;
      readonly status?: number;
    })
  | (Stamped & {
      readonly kind: "snapshot";
      readonly url: string;
      readonly snapshotId: number;
      readonly tree: string;
      readonly estimatedTokens: number;
    })
  | (Stamped & {
      readonly kind: "action";
      readonly step: TraceActionStep;
      readonly effect: ActionEffect;
      readonly refusalReason?: string;
      readonly urlAfter: string;
      readonly requestMatched?: ObservedActionRequest;
      readonly targetDescriptor?: TraceTargetDescriptor;
    })
  | (Stamped & {
      readonly kind: "http";
      readonly method: string;
      readonly url: string;
      readonly status: number;
      readonly contentType?: string;
      readonly requestHeaders?: Readonly<Record<string, string>>;
      readonly responseHeaders?: Readonly<Record<string, string>>;
      readonly responseBody?: JsonValue;
      readonly responseBodyTruncated?: boolean;
      /** The page sent credentials (cookies or auth) with this request. */
      readonly credentialed?: boolean;
    });

export type TraceSnapshotEntry = Extract<TraceEntry, { kind: "snapshot" }>;
export type TraceActionEntry = Extract<TraceEntry, { kind: "action" }>;
export type TraceHttpEntry = Extract<TraceEntry, { kind: "http" }>;

export interface TraceSignature {
  readonly kind: "signature";
  readonly entryCount: number;
  readonly sha256: string;
  readonly algorithm: "ed25519";
  readonly signatureBase64: string;
  readonly publicKeyPem?: string;
}

export interface SignedTrace {
  readonly ndjson: string;
  readonly traceId: string;
  readonly entryCount: number;
  readonly sha256: string;
  readonly publicKeyPem: string;
}

export interface VerifiedTrace {
  readonly header: TraceHeader;
  readonly entries: readonly TraceEntry[];
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** True when the caller supplied the key; false means integrity only (key came from the file). */
  readonly keyPinned: boolean;
}

export type TraceVerificationCode =
  | "invalid_format"
  | "hash_mismatch"
  | "signature_invalid"
  | "missing_signature";

export class TraceVerificationError extends BelljarError {
  readonly code: TraceVerificationCode;
  constructor(code: TraceVerificationCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "TraceVerificationError";
    this.code = code;
  }
}

export class HermeticReplayMissError extends BelljarError {
  readonly code = "hermetic_replay_miss";
  constructor(detail: string) {
    super(`Hermetic replay miss: ${detail}`);
    this.name = "HermeticReplayMissError";
  }
}

/** Same credential-header rule the egress broker redacts with (token/secret/key/session-like names). */
const CREDENTIAL_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:token|secret|api[-_]?key|key|session|password|passwd|credential)/i;

function stripSecretHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADER.test(key)) out[key.toLowerCase()] = value;
  }
  return out;
}

/** Credential-named query or fragment params (OAuth codes, tokens, signatures, session ids, keys). */
const SECRET_URL_PARAM =
  /token|secret|passw(?:or)?d|session|(?:api|access)[-_]?key|credential|signature|^(?:key|auth|authorization|code|sig)$|[-_]sig$/i;

function rewriteSecretParams(params: string, mode: "redact" | "strip"): string | undefined {
  const parsed = new URLSearchParams(params);
  if (!parsed.keys().some((key) => SECRET_URL_PARAM.test(key))) return undefined;
  const out = new URLSearchParams();
  for (const [key, value] of parsed) {
    if (!SECRET_URL_PARAM.test(key)) out.append(key, value);
    else if (mode === "redact") out.append(key, "[REDACTED]");
  }
  return out.toString();
}

/**
 * Redacts (or with `"strip"`, removes) credential-named query and fragment params and URL userinfo.
 * URLs without any are returned byte-for-byte, so ordinary navigations replay exactly as recorded.
 */
export function scrubTraceUrl(raw: string, mode: "redact" | "strip" = "redact"): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  let changed = false;
  const search = rewriteSecretParams(url.search.slice(1), mode);
  if (search !== undefined) {
    url.search = search;
    changed = true;
  }
  const hash = url.hash.includes("=") ? rewriteSecretParams(url.hash.slice(1), mode) : undefined;
  if (hash !== undefined) {
    url.hash = hash;
    changed = true;
  }
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
    changed = true;
  }
  return changed ? url.href : raw;
}

const EMBEDDED_URL = /https?:\/\/[^\s"'<>]*[^\s"'<>).,;]/g;

/** Scrubs every absolute URL inside a string: snapshot trees, link hrefs, selectors, step URLs. */
function scrubEmbeddedUrls(text: string): string {
  return text.includes("://") ? text.replace(EMBEDDED_URL, (url) => scrubTraceUrl(url)) : text;
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value, (_key, v: unknown) =>
    v instanceof RegExp ? `/${v.source}/${v.flags}` : v,
  );
  return text === undefined ? undefined : (JSON.parse(text) as JsonValue);
}

/** Canonical JSON form of a step, so recorded and replayed steps compare byte-for-byte. */
export function normalizeTraceStep(step: ActionStep): TraceActionStep {
  const target =
    "target" in step && step.target !== undefined && typeof step.target !== "string"
      ? step.target.ref
      : undefined;
  const json = toJsonValue(target === undefined ? step : { ...step, target });
  if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.op !== "string") {
    throw new TypeError("Action step must serialize to a JSON object with an op.");
  }
  return { ...json, op: json.op };
}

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
  readonly redact?: SecretResolver | ((text: string) => string);
}

export class TraceRecorder {
  readonly header: TraceHeader;
  private readonly lines: string[] = [];
  /** `@eN` → role/name from snapshots on the current page; refs are per page, so navigation clears it. */
  private readonly targets = new Map<string, TraceTargetDescriptor>();
  private readonly now: () => number;
  private readonly redact?: (text: string) => string;
  private seq = 0;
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
    snapshot: Pick<PageSnapshot, "url" | "snapshotId" | "tree" | "estimatedTokens"> & {
      readonly nodes?: Readonly<Record<string, SnapshotNode>>;
    },
  ): void {
    const { url, snapshotId, tree, estimatedTokens } = snapshot;
    for (const node of Object.values(snapshot.nodes ?? {})) this.targets.set(node.ref, describeNode(node));
    this.push({ kind: "snapshot", url, snapshotId, tree, estimatedTokens });
  }

  recordAction(
    step: ActionStep,
    receipt: Pick<ActReceipt, "effect" | "url" | "evidence">,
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
            ? describeNode(target as SnapshotNode)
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
    return {
      ndjson: `${body}${canonicalJsonStringify(footer)}\n`,
      traceId: this.header.traceId,
      entryCount: this.lines.length,
      sha256,
      publicKeyPem,
    };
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

function describeNode(node: Pick<SnapshotNode, "role" | "name">): TraceTargetDescriptor {
  return node.name ? { role: node.role, name: node.name } : { role: node.role };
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
    new TraceVerificationError("invalid_format", `line ${index + 1}: ${detail}`);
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

function isHeader(v: Record<string, unknown>): v is Record<string, unknown> & TraceHeader {
  return v.kind === "header" && v.format === TRACE_FORMAT;
}
const ACTION_EFFECTS = new Set<unknown>([
  "confirmed",
  "partial",
  "unverifiable",
  "suspected_noop",
  "refused",
]);
function isEntry(v: Record<string, unknown>): v is Record<string, unknown> & TraceEntry {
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
  return v.kind === "navigate" || v.kind === "snapshot" || v.kind === "http";
}
function isSignature(v: Record<string, unknown>): v is Record<string, unknown> & TraceSignature {
  return v.kind === "signature" && v.algorithm === "ed25519";
}

function canonicalPublicKey(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error(`expected an Ed25519 key, got ${key.asymmetricKeyType}`);
  return key.export({ type: "spki", format: "pem" }).toString();
}

/** Parses and fail-closed verifies a signed trace. Pass `publicKeyPem` to pin the signer. */
export function parseAndVerifyTrace(ndjson: string, publicKeyPem?: string): VerifiedTrace {
  if (!ndjson.endsWith("\n"))
    throw new TraceVerificationError("invalid_format", "trace must end with a newline");
  const lines = ndjson.slice(0, -1).split("\n");
  const parsed = lines.map(parseLine);
  const [first] = parsed;
  const footer = parsed.at(-1);
  if (!first || !isHeader(first))
    throw new TraceVerificationError("invalid_format", "first line must be a header");
  if (!footer || !isSignature(footer))
    throw new TraceVerificationError("missing_signature", "last line must be a signature");
  if (footer.entryCount !== lines.length - 1)
    throw new TraceVerificationError("invalid_format", "entryCount mismatch");

  const entries: TraceEntry[] = [];
  for (const [i, value] of parsed.slice(1, -1).entries()) {
    if (!isEntry(value) || value.seq !== i + 1) {
      throw new TraceVerificationError("invalid_format", `line ${i + 2}: expected event seq ${i + 1}`);
    }
    entries.push(value);
  }

  const body = `${lines.slice(0, -1).join("\n")}\n`;
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
  if (sha256 !== footer.sha256)
    throw new TraceVerificationError("hash_mismatch", "body sha256 differs from footer");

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
      throw new TraceVerificationError("missing_signature", "no public key to verify with");
    key = chosen;
  } catch (error) {
    if (error instanceof TraceVerificationError) throw error;
    throw new TraceVerificationError(
      "signature_invalid",
      error instanceof Error ? error.message : "bad public key",
    );
  }
  const valid =
    signature.length === 64 &&
    signature.toString("base64") === footer.signatureBase64 &&
    verify(null, Buffer.from(body, "utf8"), key, signature);
  if (!valid) throw new TraceVerificationError("signature_invalid", "Ed25519 signature does not verify");

  return { header: first, entries, sha256, publicKeyPem: key, keyPinned: publicKeyPem !== undefined };
}

export type ReplayActionResult =
  | { readonly ok: true; readonly entry: TraceActionEntry }
  | {
      readonly ok: false;
      readonly drift: { readonly expected: TraceActionStep | null; readonly actual: TraceActionStep };
    };

export interface HermeticReplayer {
  nextSnapshot(url?: string): TraceSnapshotEntry;
  replayAction(step: ActionStep): ReplayActionResult;
  fetchRecorded(method: string, url: string): TraceHttpEntry;
}

/** Offline replayer over a verified trace: no network, no browser, fail-closed on anything unrecorded. */
export function createHermeticReplayer(trace: VerifiedTrace): HermeticReplayer {
  const snapshots = trace.entries.filter((e): e is TraceSnapshotEntry => e.kind === "snapshot");
  const actions = trace.entries.filter((e): e is TraceActionEntry => e.kind === "action");
  const http = trace.entries.filter((e): e is TraceHttpEntry => e.kind === "http");
  const servedHttp = new Set<TraceHttpEntry>();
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
      const actual = normalizeTraceStep(step);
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
